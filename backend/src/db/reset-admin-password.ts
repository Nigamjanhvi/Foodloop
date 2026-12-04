import '../config/env.js';
import bcrypt from 'bcrypt';
import { emitKeypressEvents } from 'node:readline';
import { stdin, stdout } from 'node:process';
import { z } from 'zod';
import { pool } from './pool.js';

const emailSchema = z.string().trim().email().max(254);
const passwordSchema = z.string().min(6).max(128);
try {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error('Run this command in an interactive PowerShell terminal.');
  emitKeypressEvents(stdin);

  const emailResult = emailSchema.safeParse(await ask('Existing admin email: '));
  if (!emailResult.success) throw new Error('Enter a valid admin email.');

  const account = await pool.query(
    'SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND role = \'admin\' LIMIT 1',
    [emailResult.data],
  );
  if (!account.rowCount) throw new Error('No admin account was found for that email. No data was changed.');

  const password = await ask('New admin password (6-128 characters): ', false);
  if (!passwordSchema.safeParse(password).success) throw new Error('Password must be 6-128 characters. No data was changed.');
  const confirmation = await ask('Confirm new admin password: ', false);
  if (password !== confirmation) throw new Error('Passwords did not match. No data was changed.');

  const approval = await ask(`Type RESET to update only this admin account's password hash (${emailResult.data}): `);
  if (approval !== 'RESET') throw new Error('Confirmation not received. No data was changed.');

  const passwordHash = await bcrypt.hash(password, 12);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      'UPDATE users SET password_hash = $1 WHERE id = $2 AND role = \'admin\' RETURNING id',
      [passwordHash, account.rows[0].id],
    );
    if (updated.rowCount !== 1) throw new Error('Admin account was not updated.');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  console.info('Admin password hash updated. No other account fields were changed.');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Admin password reset failed.');
  process.exitCode = 1;
} finally {
  if (stdin.isTTY && stdin.isRaw) stdin.setRawMode(false);
  stdin.pause();
  await pool.end();
}

function ask(message: string, visible = true): Promise<string> {
  return new Promise((resolve, reject) => {
    let value = '';
    stdout.write(message);
    stdin.setRawMode(true);
    stdin.resume();

    const cleanup = () => {
      stdin.off('keypress', onKeypress);
      if (stdin.isRaw) stdin.setRawMode(false);
      stdin.pause();
    };
    const onKeypress = (input: string, key?: { name?: string; ctrl?: boolean }) => {
      if (key?.ctrl && key.name === 'c') {
        cleanup();
        stdout.write('\n');
        reject(new Error('Cancelled. No data was changed.'));
        return;
      }
      if (key?.name === 'return' || key?.name === 'enter') {
        cleanup();
        stdout.write('\n');
        resolve(value);
        return;
      }
      if (key?.name === 'backspace' || key?.name === 'delete') {
        if (value.length) {
          value = value.slice(0, -1);
          if (visible) stdout.write('\b \b');
        }
        return;
      }
      if (!key?.ctrl && input && input >= ' ') {
        value += input;
        if (visible) stdout.write(input);
      }
    };
    stdin.on('keypress', onKeypress);
  });
}
