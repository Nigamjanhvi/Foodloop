import express, { type ErrorRequestHandler } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import type { Pool } from 'pg';
import { z, ZodError } from 'zod';
import { createAuthenticate, requireRoles } from './auth/middleware.js';
import { loginSchema, organizationInputSchema, phoneEnrollmentSchema, registerSchema, verificationSchema } from './auth/schemas.js';
import { authenticateAccount, createAccount, createOrganization, enrollLegacyPhone } from './auth/service.js';
import { createDonationRouter } from './donations/routes.js';
import { createAssignmentRouter } from './assignments/routes.js';
import { ApiError } from './http/errors.js';
import { createPhase5Router, EventHub } from './notifications/routes.js';

const pageQuery = { page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(50).default(10) };
const organizationAdminQuerySchema = z.object({
  ...pageQuery,
  status: z.enum(['all', 'pending', 'verified', 'rejected']).default('pending'),
  type: z.enum(['all', 'donor', 'recipient']).default('all'),
  search: z.string().trim().max(160).optional(),
});
const adminUserQuerySchema = z.object({
  ...pageQuery,
  role: z.enum(['all', 'donor', 'ngo', 'volunteer', 'admin']).default('all'),
  active: z.enum(['all', 'active', 'inactive']).default('all'),
  search: z.string().trim().max(160).optional(),
});

export function createApp(pool: Pool, jwtSecret: string) {
  const app = express();
  const authenticate = createAuthenticate(pool, jwtSecret);
  app.disable('x-powered-by');
  // Production requests pass through Caddy and frontend Nginx before reaching the API.
  app.set('trust proxy', process.env.NODE_ENV === 'production' ? 2 : false);
  app.use(helmet());
  app.use(cors({ origin: process.env.CORS_ORIGIN?.split(',').map((origin) => origin.trim()).filter(Boolean) ?? 'http://localhost:5173' }));
  app.use(express.json({ limit: '1mb' }));

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: { code: 'RATE_LIMITED', message: 'Too many authentication attempts. Try again later.' } },
  });

  app.get('/api/health', async (_request, response) => {
    try {
      await pool.query('SELECT 1');
      response.json({ data: { status: 'ok', service: 'foodloop-api', database: 'connected', timestamp: new Date().toISOString() } });
    } catch {
      response.status(503).json({ error: { code: 'DATABASE_UNAVAILABLE', message: 'The API is running, but PostgreSQL is unavailable.' } });
    }
  });
  app.get('/api/v1', (_request, response) => response.json({ data: { name: 'FoodLoop API', version: 'v1' } }));

  app.post('/api/v1/auth/register', authLimiter, async (request, response, next) => {
    try {
      const input = registerSchema.parse(request.body);
      await createAccount(pool, input);
      const session = await authenticateAccount(pool, input.email, input.password, jwtSecret);
      response.status(201).json({ data: session });
    } catch (error) { next(error); }
  });

  app.post('/api/v1/auth/login', authLimiter, async (request, response, next) => {
    try {
      const input = loginSchema.parse(request.body);
      response.json({ data: await authenticateAccount(pool, input.email, input.password, jwtSecret) });
    } catch (error) { next(error); }
  });

  app.post('/api/v1/auth/enroll-phone', authLimiter, async (request, response, next) => {
    try {
      const input = phoneEnrollmentSchema.parse(request.body);
      response.json({ data: await enrollLegacyPhone(pool, input, jwtSecret) });
    } catch (error) { next(error); }
  });

  app.get('/api/v1/auth/me', authenticate, (request, response) => {
    response.json({ data: { user: request.auth } });
  });

  app.post('/api/v1/organizations', authenticate, requireRoles('donor', 'ngo'), async (request, response, next) => {
    const client = await pool.connect();
    try {
      const input = organizationInputSchema.parse(request.body);
      await client.query('BEGIN');
      const organization = await createOrganization(client, request.auth!, input);
      await client.query('COMMIT');
      response.status(201).json({ data: { organization } });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      next(error);
    } finally { client.release(); }
  });

  app.get('/api/v1/organizations/me', authenticate, requireRoles('donor', 'ngo'), async (request, response, next) => {
    try {
      const result = await pool.query(
        `SELECT o.id, o.name, o.organization_type, o.verification_status, o.verification_note,
                o.verified_at, o.address, o.city, o.locality, o.pincode, o.created_at,
                u.full_name AS contact_name, u.email AS contact_email, COALESCE(u.phone_e164, u.phone) AS contact_phone,
                COALESCE(json_agg(json_build_object('city', sa.city, 'locality', sa.locality, 'pincode', sa.pincode))
                  FILTER (WHERE sa.id IS NOT NULL), '[]') AS service_areas
         FROM organizations o JOIN users u ON u.id = o.owner_user_id LEFT JOIN service_areas sa ON sa.organization_id = o.id
         WHERE o.owner_user_id = $1 GROUP BY o.id, u.id ORDER BY o.created_at DESC LIMIT 1`,
        [request.auth!.id],
      );
      if (!result.rowCount) throw new ApiError(404, 'ORGANIZATION_NOT_FOUND', 'No organization is registered for this account.');
      response.json({ data: { organization: result.rows[0] } });
    } catch (error) { next(error); }
  });

  app.get('/api/v1/admin/overview', authenticate, requireRoles('admin'), async (_request, response, next) => {
    try {
      const [counts, recentUsers, recentReviews] = await Promise.all([
        pool.query(`SELECT
          (SELECT count(*) FROM users)::int AS total_users,
          (SELECT count(*) FROM users WHERE role = 'donor')::int AS donors,
          (SELECT count(*) FROM users WHERE role = 'ngo')::int AS ngos,
          (SELECT count(*) FROM users WHERE role = 'volunteer')::int AS volunteers,
          (SELECT count(*) FROM organizations WHERE verification_status = 'pending')::int AS pending_organizations,
          (SELECT count(*) FROM organizations WHERE verification_status = 'verified')::int AS verified_organizations,
          (SELECT count(*) FROM organizations WHERE verification_status = 'rejected')::int AS rejected_organizations`),
        pool.query(`SELECT id, full_name, email, role, is_active, created_at FROM users ORDER BY created_at DESC LIMIT 6`),
        pool.query(`SELECT o.id, o.name, o.organization_type, o.verification_status, o.verified_at,
                           u.full_name AS owner_name, reviewer.full_name AS reviewer_name
                    FROM organizations o JOIN users u ON u.id = o.owner_user_id
                    LEFT JOIN users reviewer ON reviewer.id = o.verified_by_user_id
                    WHERE o.verified_at IS NOT NULL ORDER BY o.verified_at DESC LIMIT 6`),
      ]);
      response.json({ data: { counts: counts.rows[0], recentUsers: recentUsers.rows, recentReviews: recentReviews.rows } });
    } catch (error) { next(error); }
  });

  app.get('/api/v1/admin/users', authenticate, requireRoles('admin'), async (request, response, next) => {
    try {
      const query = adminUserQuerySchema.parse(request.query);
      const search = query.search ? `%${query.search}%` : null;
      const role = query.role === 'all' ? null : query.role;
      const active = query.active === 'all' ? null : query.active === 'active';
      const values = [search, role, active, query.limit, (query.page - 1) * query.limit];
      const [rows, total] = await Promise.all([
        pool.query(`SELECT id, full_name, email, COALESCE(phone_e164, phone) AS phone, role, is_active, created_at
                    FROM users WHERE ($1::text IS NULL OR full_name ILIKE $1 OR email ILIKE $1)
                      AND ($2::text IS NULL OR role = $2) AND ($3::boolean IS NULL OR is_active = $3)
                    ORDER BY created_at DESC LIMIT $4 OFFSET $5`, values),
        pool.query(`SELECT count(*)::int AS total FROM users
                    WHERE ($1::text IS NULL OR full_name ILIKE $1 OR email ILIKE $1)
                      AND ($2::text IS NULL OR role = $2) AND ($3::boolean IS NULL OR is_active = $3)`, values.slice(0, 3)),
      ]);
      const totalCount = total.rows[0].total as number;
      response.json({ data: { users: rows.rows, pagination: { page: query.page, limit: query.limit, total: totalCount, pages: Math.ceil(totalCount / query.limit) } } });
    } catch (error) { next(error); }
  });

  app.get('/api/v1/admin/organizations', authenticate, requireRoles('admin'), async (request, response, next) => {
    try {
      const query = organizationAdminQuerySchema.parse(request.query);
      const status = query.status === 'all' ? null : query.status;
      const type = query.type === 'all' ? null : query.type;
      const search = query.search ? `%${query.search}%` : null;
      const values = [status, type, search, query.limit, (query.page - 1) * query.limit];
      const [result, count] = await Promise.all([pool.query(
        `SELECT o.id, o.name, o.organization_type, o.verification_status, o.address, o.city,
                o.locality, o.pincode, o.created_at, o.verification_note,
                o.verified_at, u.id AS owner_id, u.full_name AS owner_name, u.email AS owner_email,
                COALESCE(u.phone_e164, u.phone) AS owner_phone, reviewer.full_name AS reviewer_name
         FROM organizations o JOIN users u ON u.id = o.owner_user_id
         LEFT JOIN users reviewer ON reviewer.id = o.verified_by_user_id
         WHERE ($1::text IS NULL OR o.verification_status = $1)
           AND ($2::text IS NULL OR o.organization_type = $2)
           AND ($3::text IS NULL OR o.name ILIKE $3 OR u.email ILIKE $3 OR u.full_name ILIKE $3)
         ORDER BY o.created_at DESC LIMIT $4 OFFSET $5`, values),
        pool.query(`SELECT count(*)::int AS total FROM organizations o JOIN users u ON u.id = o.owner_user_id
          WHERE ($1::text IS NULL OR o.verification_status = $1) AND ($2::text IS NULL OR o.organization_type = $2)
            AND ($3::text IS NULL OR o.name ILIKE $3 OR u.email ILIKE $3 OR u.full_name ILIKE $3)`, values.slice(0, 3)),
      ]);
      const total = count.rows[0].total as number;
      response.json({ data: { organizations: result.rows, pagination: { page: query.page, limit: query.limit, total, pages: Math.ceil(total / query.limit) } } });
    } catch (error) { next(error); }
  });

  app.patch('/api/v1/admin/organizations/:id/verification', authenticate, requireRoles('admin'), async (request, response, next) => {
    try {
      const parameter = request.params.id;
      const id = Array.isArray(parameter) ? parameter[0] : parameter;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
        throw new ApiError(400, 'VALIDATION_ERROR', 'Organization id must be a valid UUID.');
      }
      const input = verificationSchema.parse(request.body);
      const updated = await pool.query(
        `UPDATE organizations SET verification_status = $1, verified_by_user_id = $2,
           verified_at = NOW(), verification_note = $3
         WHERE id = $4
         RETURNING id, name, organization_type, verification_status, verification_note, verified_at`,
        [input.status, request.auth!.id, input.note ?? null, id],
      );
      if (!updated.rowCount) throw new ApiError(404, 'ORGANIZATION_NOT_FOUND', 'Organization was not found.');
      response.json({ data: { organization: updated.rows[0] } });
    } catch (error) { next(error); }
  });

  app.use('/api/v1', createDonationRouter(pool, jwtSecret));
  app.use('/api/v1', createAssignmentRouter(pool, jwtSecret));
  const eventHub = new EventHub(pool,jwtSecret);
  app.use('/api/v1', createPhase5Router(pool, jwtSecret, eventHub));
  app.locals.eventHub = eventHub;

  const errors: ErrorRequestHandler = (error, _request, response, _next) => {
    if (error instanceof ZodError) {
      response.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Check the highlighted fields and try again.', details: validationDetails(error) } });
      return;
    }
    if (error instanceof ApiError) {
      response.status(error.status).json({ error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } });
      return;
    }
    if (isPgUniqueViolation(error)) {
      response.status(409).json({ error: { code: 'CONFLICT', message: 'That record already exists.' } });
      return;
    }
    if (isMalformedJson(error)) {
      response.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body must contain valid JSON.' } });
      return;
    }
    if (isDatabaseUnavailable(error)) {
      response.status(503).json({ error: { code: 'DATABASE_UNAVAILABLE', message: 'FoodLoop cannot reach PostgreSQL. Start the database and try again.' } });
      return;
    }
    console.error('Unhandled FoodLoop API error:', error);
    response.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' } });
  };
  app.use(errors);
  return app;
}

function validationDetails(error: ZodError) {
  return error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message }));
}

function isPgUniqueViolation(error: unknown): error is { code: string } {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}

function isMalformedJson(error: unknown): error is { type: string } {
  return typeof error === 'object' && error !== null && 'type' in error && error.type === 'entity.parse.failed';
}

function isDatabaseUnavailable(error: unknown): error is { code: string } {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  return ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', '57P03'].includes(String(error.code));
}
