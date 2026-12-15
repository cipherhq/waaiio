/**
 * M621: customer_feedback.response_status / response_failure / response_status_at (feedback-reply fix, 2026-12-14).
 * Real PostgreSQL (the release oracle database, every migration applied). Runs against TEST_DATABASE_URL.
 *
 *   columns     three nullable columns, no default; existing rows NULL
 *   checks      status sending|sent|not_sent only; failure only the app's six codes (REPLY_FAILURES)
 *   claim       the route's claim (null, not_sent, or a stale 'sending') takes a row once; a live claim is not taken
 *   re-run      the exact file again adds nothing (idempotent)
 *   access      no new grant, column privilege, policy, trigger or function
 *   rollback    docs/ops rollback removes the three columns and both checks; the file then re-applies cleanly
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { REPLY_FAILURES } from '@/lib/feedback/reply-words';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required (real PostgreSQL); this test never skips');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/621_feedback_reply_status.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/621-feedback-reply-status-rollback.sql', 'utf8');

const pool = new pg.Pool({ connectionString: URL_DB, max: 4 });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
const errorOf = async (sql: string, args: unknown[] = []) => {
  try { await q(sql, args); } catch (e) { return (e as { code?: string; constraint?: string }); }
  return null;
};

async function feedback() {
  const owner = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m621.test`]);
  const business = randomUUID();
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
    VALUES ($1, 'Mama Put', $2, $3, 'NG', '1 Test Road', 'T', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [business, `m621-${business}`, owner]);
  const [f] = await q(`INSERT INTO public.customer_feedback (business_id, customer_phone, rating, comment)
    VALUES ($1, '+2348012345678', 5, 'Lovely') RETURNING id`, [business]);
  return { business, id: f.id as string };
}

const shape = async () => ({
  columns: await q(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'customer_feedback'
      AND column_name IN ('response_status', 'response_failure', 'response_status_at') ORDER BY column_name`),
  checks: await q(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conrelid = 'public.customer_feedback'::regclass
      AND conname IN ('customer_feedback_response_status_valid', 'customer_feedback_response_failure_valid') ORDER BY conname`),
});
const access = async () => (await q(`
  SELECT c.relacl::text AS acl, c.relrowsecurity AS rls,
    (SELECT json_agg(polname::text ORDER BY polname) FROM pg_policy WHERE polrelid = c.oid) AS policies,
    (SELECT count(*)::int FROM pg_trigger WHERE tgrelid = c.oid AND NOT tgisinternal) AS triggers,
    (SELECT json_agg(attname::text) FROM pg_attribute WHERE attrelid = c.oid AND attacl IS NOT NULL) AS column_acls
  FROM pg_class c WHERE c.oid = 'public.customer_feedback'::regclass`))[0];
const functionCount = async () => (await q(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')`))[0].n as number;

/** The route's claim (lib/feedback/send-reply.ts), in SQL: null, not_sent, or a 'sending' older than 10 minutes. */
const claim = (id: string) => q(`UPDATE public.customer_feedback
  SET business_response = 'Thanks', response_status = 'sending', response_failure = NULL, response_status_at = now()
  WHERE id = $1 AND (response_status IS NULL OR response_status = 'not_sent'
    OR (response_status = 'sending' AND response_status_at < now() - interval '10 minutes'))
  RETURNING id`, [id]);

let accessAfter: Record<string, unknown>;
beforeAll(async () => { accessAfter = await access(); }, 60_000);
afterAll(async () => { await pool.end(); });

describe('M621 columns and checks', () => {
  it('three nullable columns with no default; the two named checks', async () => {
    expect(await shape()).toEqual({
      columns: [
        { column_name: 'response_failure', data_type: 'text', is_nullable: 'YES', column_default: null },
        { column_name: 'response_status', data_type: 'text', is_nullable: 'YES', column_default: null },
        { column_name: 'response_status_at', data_type: 'timestamp with time zone', is_nullable: 'YES', column_default: null },
      ],
      checks: [
        { conname: 'customer_feedback_response_failure_valid', def: expect.stringContaining('response_failure IS NULL') },
        { conname: 'customer_feedback_response_status_valid', def: expect.stringContaining('response_status IS NULL') },
      ],
    });
  });

  it('a new feedback row has all three NULL', async () => {
    const f = await feedback();
    expect((await q('SELECT response_status, response_failure, response_status_at FROM public.customer_feedback WHERE id = $1', [f.id]))[0])
      .toEqual({ response_status: null, response_failure: null, response_status_at: null });
  });

  it('status takes sending, sent and not_sent only', async () => {
    const f = await feedback();
    for (const s of ['sending', 'sent', 'not_sent']) {
      expect(await errorOf('UPDATE public.customer_feedback SET response_status = $1 WHERE id = $2', [s, f.id])).toBeNull();
    }
    expect(await errorOf(`UPDATE public.customer_feedback SET response_status = 'delivered' WHERE id = $1`, [f.id]))
      .toMatchObject({ code: '23514', constraint: 'customer_feedback_response_status_valid' });
  });

  it('failure takes exactly the app codes (REPLY_FAILURES)', async () => {
    const f = await feedback();
    for (const code of REPLY_FAILURES) {
      expect(await errorOf('UPDATE public.customer_feedback SET response_failure = $1 WHERE id = $2', [code, f.id])).toBeNull();
    }
    expect(await errorOf(`UPDATE public.customer_feedback SET response_failure = 'customer_suspended' WHERE id = $1`, [f.id]))
      .toMatchObject({ code: '23514', constraint: 'customer_feedback_response_failure_valid' });
  });
});

describe('M621 claim', () => {
  it('two claims at once: exactly one wins', async () => {
    const f = await feedback();
    const [a, b] = await Promise.all([claim(f.id), claim(f.id)]);
    expect(a.length + b.length).toBe(1);
  });

  it('a sent reply is never claimed again; a not_sent one and a stale sending one are', async () => {
    const sent = await feedback();
    await q(`UPDATE public.customer_feedback SET response_status = 'sent' WHERE id = $1`, [sent.id]);
    expect(await claim(sent.id)).toHaveLength(0);
    const refused = await feedback();
    await q(`UPDATE public.customer_feedback SET response_status = 'not_sent', response_failure = 'window_closed' WHERE id = $1`, [refused.id]);
    expect(await claim(refused.id)).toHaveLength(1);
    const stale = await feedback();
    await q(`UPDATE public.customer_feedback SET response_status = 'sending', response_status_at = now() - interval '11 minutes' WHERE id = $1`, [stale.id]);
    expect(await claim(stale.id)).toHaveLength(1);
  });
});

describe('M621 re-run, access and rollback', () => {
  it('re-running the exact file changes nothing', async () => {
    const before = { shape: await shape(), functions: await functionCount() };
    await q(MIGRATION);
    expect({ shape: await shape(), functions: await functionCount() }).toEqual(before);
    expect(await access()).toEqual(accessAfter);
  });

  it('no grant, column privilege, policy or trigger is added (the table keeps its rules)', async () => {
    const a = await access();
    expect(a.column_acls).toBeNull();
    expect(a.rls).toBe(true);
    expect(a.policies).toEqual(expect.arrayContaining(['customer_feedback_owner_select', 'customer_feedback_owner_update']));
  });

  it('the rollback removes the columns and checks; the file then re-applies to the same shape', async () => {
    const before = await shape();
    await q(ROLLBACK);
    expect(await shape()).toEqual({ columns: [], checks: [] });
    await q(MIGRATION);
    expect(await shape()).toEqual(before);
    expect(await access()).toEqual(accessAfter);
  });
});
