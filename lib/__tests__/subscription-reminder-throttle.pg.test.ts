/**
 * #1573: the subscription-expiry job's own reminder record (real PostgreSQL,
 * every migration replayed).
 *
 * The job wrote type 'subscription_reminder', which no notification_type value
 * allows (001_initial_schema.sql:23), discarded the insert error, and read the
 * same absent value back as its 24-hour guard. Unlike the payout job this one
 * fires only at exactly 7 days and 1 day before expiry, so it did not repeat
 * daily — but no reminder was ever recorded, the guard never matched, and a
 * second run on the same day sent the same email again.
 *
 * AT-4  each of the three branches (7-day, 1-day, expired) stores exactly one
 *       record with values the database accepts and the marker the read uses;
 * AT-5  two runs on a 7-days-left shop send exactly one email (and a 1-day-left
 *       shop likewise);
 * AT-6  the stored record is returned by the merchant Notifications page's own
 *       query shape, with a title rather than a blank heading;
 * AT-7b a storage failure on this job surfaces through reportFailure with that
 *       shop's id.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';

const s = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
  return { mails: [] as { to: string; subject: string }[] };
});

vi.mock('@/lib/supabase/service', async () => {
  const { client } = await import('./fixtures/reminder-expiry-client');
  return { createServiceClient: () => client.service };
});
vi.mock('@/lib/email/client', () => ({
  sendEmail: vi.fn(async (m: { to: string; subject: string }) => { s.mails.push(m); return { success: true }; }),
}));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { client } from './fixtures/reminder-expiry-client';
import { createPgSupabase } from './helpers/pg-supabase';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the #1573 subscription reminder tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

let pool: pg.Pool;
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 4 });
  await pool.query(`GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO service_role;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO service_role;`);
  // preserveTimestampPrecision: the expiry RPC compares current_period_end to the
  // boundary the route read back, exactly (expire_subscription_with_authority),
  // so a millisecond-truncated timestamp would answer 'period_boundary_moved'.
  client.service = createPgSupabase(pool, [], undefined, () => false, true);
});
afterAll(async () => {
  // AT-7b revokes INSERT and restores it in its own finally; restore once more so a
  // failure part-way through cannot leave the grant off for anything that follows.
  try { await pool.query(`GRANT INSERT ON public.notifications TO service_role`); } catch { /* database already gone */ }
  await pool.end();
});
beforeEach(async () => {
  s.mails.length = 0;
  const { resetFailureThrottle } = await import('@/lib/observability/report-failure');
  resetFailureThrottle();
  vi.mocked((await import('@sentry/nextjs')).captureException).mockClear();
});

/** A shop with an active subscription whose period ends in `days` days. */
async function shop(name: string, days: number) {
  const owner = randomUUID();
  const biz = randomUUID();
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL`);
  await q('INSERT INTO auth.users(id,email) VALUES($1,$2) ON CONFLICT DO NOTHING', [owner, owner + '@test.local']);
  await q(`ALTER TABLE auth.users ENABLE TRIGGER ALL`);
  await q('INSERT INTO public.profiles(id,email) VALUES($1,$2) ON CONFLICT (id) DO NOTHING', [owner, owner + '@test.local']);
  await q(`INSERT INTO public.businesses(id,owner_id,name,slug,address,city,phone,status,wa_method,country_code,timezone,subscription_tier,created_at)
    VALUES($1::uuid,$2,$3,'s-'||$1::text,'x','x','0','active','transfer','NG','Africa/Lagos','growth','2026-01-01')`,
    [biz, owner, name.slice(0, 80)]);
  const sub = randomUUID();
  await q(`INSERT INTO public.subscriptions(id,business_id,plan,status,amount,current_period_start,current_period_end)
    VALUES($1::uuid,$2::uuid,'pro','active',10000, now() - interval '30 days', now() + ($3 || ' days')::interval)`,
    [sub, biz, String(days)]);
  return { biz, owner, sub, email: owner + '@test.local' };
}

async function run(): Promise<Record<string, unknown>> {
  const { GET } = await import('@/app/api/cron/subscription-expiry/route');
  const res = await GET(new NextRequest('http://localhost/api/cron/subscription-expiry'));
  return { ...(await res.json()), http: res.status };
}

const rowsFor = (biz: string) => q(
  `SELECT type::text, channel::text, status::text, subject, body, metadata FROM public.notifications
     WHERE business_id = $1 ORDER BY created_at`, [biz]);
const mailsTo = (email: string) => s.mails.filter(m => m.to === email);

describe('#1573 subscription reminder record', () => {
  it('AT-4, AT-5 (F5, F6, B2): a 7-days-left shop is reminded once, and a second run adds nothing', async () => {
    const w = await shop('s1573-7d', 7);
    expect((await run()).http).toBe(200);

    const rows = await rowsFor(w.biz);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe('system');
    expect(rows[0].channel).toBe('email');
    expect(rows[0].metadata).toMatchObject({ kind: 'subscription_reminder', action: 'reminder_7d' });
    expect(mailsTo(w.email)).toHaveLength(1);

    // The guard now finds its own record, so the same day sends nothing more.
    s.mails.length = 0;
    expect((await run()).http).toBe(200);
    expect(mailsTo(w.email)).toEqual([]);
    expect(await rowsFor(w.biz)).toHaveLength(1);
  }, 120_000);

  it('AT-4, AT-5 (F6): a 1-day-left shop likewise', async () => {
    const w = await shop('s1573-1d', 1);
    expect((await run()).http).toBe(200);
    const rows = await rowsFor(w.biz);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ kind: 'subscription_reminder', action: 'reminder_1d' });
    expect(mailsTo(w.email)).toHaveLength(1);

    s.mails.length = 0;
    expect((await run()).http).toBe(200);
    expect(mailsTo(w.email)).toEqual([]);
    expect(await rowsFor(w.biz)).toHaveLength(1);
  }, 120_000);

  it('AT-4 (F5): the expired branch stores exactly one record too', async () => {
    const w = await shop('s1573-exp', -2);
    expect((await run()).http).toBe(200);

    const rows = await rowsFor(w.biz);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe('system');
    expect(rows[0].channel).toBe('email');
    expect(rows[0].metadata).toMatchObject({ kind: 'subscription_reminder', action: 'expired' });
    expect(mailsTo(w.email)).toHaveLength(1);
  }, 120_000);

  it('AT-6 (F7): the merchant Notifications page query returns the record, with a title', async () => {
    const w = await shop('s1573-page', 7);
    expect((await run()).http).toBe(200);

    // The page's own shape: business_id, newest first, paged (page.tsx:79-83).
    const { data, error } = await client.service
      .from('notifications')
      .select('*')
      .eq('business_id', w.biz)
      .order('created_at', { ascending: false })
      .range(0, 19);
    expect(error).toBeNull();
    const page = (data ?? []) as Array<{ subject: string | null; body: string; type: string }>;
    expect(page).toHaveLength(1);
    expect(page[0].type).toBe('system');
    // S2c: the page renders the title from `subject`, so it must not be blank.
    expect(typeof page[0].subject).toBe('string');
    expect((page[0].subject ?? '').length).toBeGreaterThan(0);
    expect(page[0].body.length).toBeGreaterThan(0);
  }, 120_000);

  it('AT-7b (F5 second clause, B3, S2b): a storage failure is reported with that shop', async () => {
    const w = await shop('s1573-fail', 7);
    const Sentry = await import('@sentry/nextjs');
    // A real refusal on this table: the insert fails, the read does not.
    await q(`REVOKE INSERT ON public.notifications FROM service_role`);
    try {
      expect((await run()).http).toBe(200);
    } finally {
      await q(`GRANT INSERT ON public.notifications TO service_role`);
    }

    expect(await rowsFor(w.biz)).toEqual([]);
    const tags = vi.mocked(Sentry.captureException).mock.calls
      .map(c => (c[1] as { tags?: Record<string, string> })?.tags ?? {});
    const mine = tags.filter(t => t.businessId === w.biz.toLowerCase());
    expect(mine.length).toBeGreaterThan(0);
    expect(mine[0]).toMatchObject({ area: 'cron', op: 'reminder_record.insert', job: 'subscription-expiry' });
  }, 120_000);

  it('S2a: the broadcast-history pair is never written by this job', async () => {
    const w = await shop('s1573-pair', 7);
    expect((await run()).http).toBe(200);
    const [{ c }] = await q(
      `SELECT count(*)::int AS c FROM public.notifications
        WHERE business_id = $1 AND type = 'system' AND channel = 'whatsapp'`, [w.biz]);
    expect(c).toBe(0);
  }, 120_000);
});
