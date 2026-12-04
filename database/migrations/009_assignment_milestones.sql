-- Replace code-based handoff checks with volunteer-recorded pickup and delivery milestones.
-- Remove queued code emails and obsolete code material while retaining assignment history.
DELETE FROM notification_queue WHERE event_type LIKE 'otp.%';

ALTER TABLE reservation_assignments
  DROP CONSTRAINT IF EXISTS reservation_assignments_attempts_check,
  DROP COLUMN IF EXISTS pickup_otp_hash,
  DROP COLUMN IF EXISTS delivery_otp_hash,
  DROP COLUMN IF EXISTS pickup_otp_expires_at,
  DROP COLUMN IF EXISTS pickup_attempt_count,
  DROP COLUMN IF EXISTS delivery_otp_expires_at,
  DROP COLUMN IF EXISTS delivery_attempt_count;

ALTER TABLE reservation_assignments
  RENAME COLUMN pickup_verified_at TO picked_up_at;

ALTER TABLE reservation_assignments
  RENAME COLUMN delivery_verified_at TO delivered_at;

ALTER TABLE notification_queue DROP COLUMN IF EXISTS delivery_payload;
