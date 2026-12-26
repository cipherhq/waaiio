/**
 * #219: Notification enum PostgreSQL evidence
 *
 * Proves against the real migrated schema that:
 * A. 'payment' is a valid notification_type enum value (cast succeeds)
 * B. 'payment_received' is NOT a valid value (cast fails with 22P02)
 * C. 'donation' is NOT a valid value (cast fails with 22P02)
 *
 * Uses direct enum casting rather than table INSERTs to avoid
 * needing FK dependencies (businesses, etc.).
 *
 * Requires TEST_DATABASE_URL environment variable.
 * Skips gracefully in local dev if no DB connection.
 */
import { describe, it, expect } from 'vitest';
import { execSync } from 'child_process';

const dbUrl = process.env.TEST_DATABASE_URL || '';
const canRun = dbUrl.length > 0;

function psql(sql: string): string {
  return execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, {
    input: sql,
    encoding: 'utf-8',
    timeout: 15000,
  }).trim();
}

function psqlMayFail(sql: string): { ok: boolean; output: string } {
  try {
    const out = execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, {
      input: sql, encoding: 'utf-8', timeout: 15000,
    }).trim();
    return { ok: true, output: out };
  } catch (e: unknown) {
    return { ok: false, output: (e as { stderr?: string }).stderr || String(e) };
  }
}

describe.skipIf(!canRun)('#219 notification_type enum — PostgreSQL evidence', () => {

  it('A. payment is a valid notification_type enum value', () => {
    // Direct enum cast — succeeds if and only if the value is in the enum
    const result = psql("SELECT 'payment'::notification_type;");
    expect(result).toBe('payment');
  });

  it('B. payment_received is NOT a valid notification_type value', () => {
    const result = psqlMayFail("SELECT 'payment_received'::notification_type;");
    expect(result.ok).toBe(false);
    // PostgreSQL rejects with "invalid input value for enum" (SQLSTATE 22P02)
    expect(result.output).toMatch(/invalid input value for enum|22P02/);
  });

  it('C. donation is NOT a valid notification_type value', () => {
    const result = psqlMayFail("SELECT 'donation'::notification_type;");
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/invalid input value for enum|22P02/);
  });

  // ── #1573 (AT-9): the values the two reminder crons now store ──

  it('D. system is a valid notification_type and email a valid notification_channel', () => {
    expect(psql("SELECT 'system'::notification_type;")).toBe('system');
    expect(psql("SELECT 'email'::notification_channel;")).toBe('email');
  });

  it('E. payout_nudge and subscription_reminder are NOT notification_type values', () => {
    // The #1573 defect: both jobs stored a kind the enum never held, so every
    // insert was refused and the repeat guard that reads it back found nothing.
    for (const bad of ['payout_nudge', 'subscription_reminder']) {
      const result = psqlMayFail(`SELECT '${bad}'::notification_type;`);
      expect(result.ok).toBe(false);
      expect(result.output).toMatch(/invalid input value for enum|22P02/);
    }
  });

  it('F. queued is the notifications.status default, which the payout record relies on', () => {
    // S2c: the payout record is stored before its sends, so 'queued' is the only
    // truthful value at write time; it comes from the column default.
    const def = psql(`SELECT column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'notifications' AND column_name = 'status';`);
    expect(def).toMatch(/queued/);
  });
});
