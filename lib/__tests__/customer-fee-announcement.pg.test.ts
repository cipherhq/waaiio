/**
 * Fee pass-on F57 / S31: telling a country's shops before it opens, through the real route,
 * the real step-up check and the real `notifications`, `alerts` and step-up tables (their
 * migration definitions) in a disposable PostgreSQL. The mail provider is a stub.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { NextRequest } from 'next/server';

const url = process.env.TEST_DATABASE_URL;
if (process.env.REQUIRE_PG_TESTS === 'true' && !url) throw new Error('Disposable PostgreSQL required');
const suite = url ? describe : describe.skip;

const STEP_UP = '11111111-2222-3333-4444-555555555555';
const TODAY = '2027-01-10';
const OPENS = '2027-02-15';
const SHOP_A = 'aaaaaaaa-0000-0000-0000-00000000000a';
const SHOP_B = 'aaaaaaaa-0000-0000-0000-00000000000b';
const SHOP_NO_EMAIL = 'aaaaaaaa-0000-0000-0000-00000000000c';
const SHOP_PAUSED = 'aaaaaaaa-0000-0000-0000-00000000000d';
const SHOP_OTHER_COUNTRY = 'aaaaaaaa-0000-0000-0000-00000000000e';

const f = vi.hoisted(() => ({
  pool: null as import('pg').Pool | null,
  role: 'admin' as 'admin' | 'support',
  audit: vi.fn(),
  mail: vi.fn(),
  failInsert: null as null | ((table: string, row: Record<string, unknown>) => boolean),
  /** Awaited before each query, so a test can hold one request at a chosen point. */
  beforeQuery: null as null | ((table: string, kind: 'read' | 'insert' | 'update') => Promise<void>),
}));

vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: async (_req: unknown, opts?: { requiredRole?: string }) => {
    if (opts?.requiredRole === 'admin' && f.role !== 'admin') return null;
    return { id: 'admin', userId: 'admin', sessionId: 'session', role: f.role, aal: 'aal2', bearerToken: 'synthetic', email: '' };
  },
}));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async (...args: unknown[]) => { f.audit(...args); return { error: null }; } }));
vi.mock('@/lib/email/client', () => ({ sendEmail: (...args: unknown[]) => f.mail(...args) }));

// Real PostgreSQL for every read and write the route and the step-up check make.
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      if (!['businesses', 'profiles', 'notifications', 'alerts', 'admin_step_up_authorizations'].includes(table)) {
        throw new Error(`Unexpected table ${table}`);
      }
      let patch: Record<string, unknown> | null = null;
      let insertRow: Record<string, unknown> | null = null;
      let columns = '*';
      const predicates: string[] = [];
      const args: unknown[] = [];
      const col = (name: string) => {
        const json = /^([a-z_]+)->>([a-z_]+)$/.exec(name);
        if (json) return `"${json[1]}"->>'${json[2]}'`;
        if (!/^[a-z_]+$/.test(name)) throw new Error(`Bad column ${name}`);
        return `"${name}"`;
      };
      const cond = (key: string, op: string, value: unknown) => { args.push(value); predicates.push(`${col(key)} ${op} $${args.length}`); return q; };
      const run = async () => {
        try {
          await f.beforeQuery?.(table, insertRow ? 'insert' : patch ? 'update' : 'read');
          if (insertRow) {
            if (f.failInsert?.(table, insertRow)) return { data: null, error: { message: 'synthetic write failure' } };
            const keys = Object.keys(insertRow);
            const vals = keys.map(k => insertRow![k]);
            await f.pool!.query(`INSERT INTO public.${table} (${keys.map(col).join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`, vals);
            return { data: null, error: null };
          }
          const values = [...args];
          const set = patch ? Object.entries(patch).map(([k, v]) => { values.push(v); return `${col(k)} = $${values.length}`; }).join(', ') : '';
          const projection = columns.split(',').map(s => s.trim()).map(s => (s === '*' ? '*' : col(s))).join(',');
          const where = predicates.length ? ` WHERE ${predicates.join(' AND ')}` : '';
          const sql = patch
            ? `UPDATE public.${table} SET ${set}${where} RETURNING ${projection}`
            : `SELECT ${projection} FROM public.${table}${where}`;
          return { data: (await f.pool!.query(sql, values)).rows, error: null };
        } catch (error) {
          // PostgREST passes PostgreSQL's error code on (23505 for a unique violation).
          return { data: null, error: { message: (error as Error).message, code: (error as { code?: string }).code } };
        }
      };
      const q = {
        select: (value: string) => { columns = value; return q; },
        update: (value: Record<string, unknown>) => { patch = value; return q; },
        insert: (value: Record<string, unknown>) => { insertRow = value; return q; },
        eq: (k: string, v: unknown) => cond(k, '=', v),
        gt: (k: string, v: unknown) => cond(k, '>', v),
        in: (k: string, v: unknown[]) => { args.push(v); predicates.push(`${col(k)}::text = ANY($${args.length}::text[])`); return q; },
        is: (k: string, _v: null) => { predicates.push(`${col(k)} IS NULL`); return q; },
        not: (k: string, _op: string, _v: null) => { predicates.push(`${col(k)} IS NOT NULL`); return q; },
        then: (resolve: (r: Awaited<ReturnType<typeof run>>) => unknown, reject?: (e: unknown) => unknown) => run().then(resolve, reject),
      };
      return q;
    },
  }),
}));

import { hashOperationParams } from '@/lib/admin-step-up';
import { POST } from '@/app/api/admin/customer-fee/notice/route';
import { CUSTOMER_FEE_NOTICE_TITLE, customerFeeNoticeText } from '@/lib/payments/customerFeeNotice';

function req(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/admin/customer-fee/notice', { method: 'POST', body: JSON.stringify(body) });
}
async function call(body: Record<string, unknown>) {
  const res = await POST(req(body));
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}
async function grant(country = 'ZZ', opensOn = OPENS, id = STEP_UP, extra: Record<string, unknown> = {}) {
  await f.pool!.query(
    // Valid for five minutes from the test's own clock (the route compares with Date, faked here).
    `INSERT INTO admin_step_up_authorizations VALUES ($1,'admin_broadcast','admin','session',NULL,$2,$3,$4,NULL)`,
    [id, hashOperationParams({ kind: 'customer_fee_notice', country, opens_on: opensOn, ...extra }),
      new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() + 300_000).toISOString()],
  );
}
async function send(stepUpId = STEP_UP) {
  return call({ mode: 'send', country: 'ZZ', opensOn: OPENS, stepUpId });
}
const rows = async () => (await f.pool!.query(
  `SELECT business_id::text, type::text, channel::text, status::text, recipient_email, subject, body, metadata, sent_at, failed_reason
     FROM notifications ORDER BY created_at, id`,
)).rows;
const alerts = async () => (await f.pool!.query('SELECT business_id::text, type, title, message FROM alerts ORDER BY created_at')).rows;
/** The notice's own audit rows (the security check writes its own as well). */
const noticeAudits = () => f.audit.mock.calls.map(c => c[0] as { action: string; details: Record<string, unknown> })
  .filter(a => a.action === 'customer_fee_notice_sent');
const mailedTo = () => f.mail.mock.calls.map(c => (c[0] as { to: string }).to).sort();

suite('S31 telling shops before a country opens (disposable PostgreSQL)', () => {
  beforeAll(async () => {
    const target = new URL(url!);
    const isolatedCi = process.env.GITHUB_ACTIONS === 'true' && target.username === 'test_runner' && /^\/pg_test_\d+$/.test(target.pathname);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) || (target.pathname !== '/customer_fee_notice_test' && !isolatedCi)) {
      throw new Error('Disposable local database only');
    }
    f.pool = new pg.Pool({ connectionString: url });
    await f.pool.query(`
      DROP TABLE IF EXISTS public.notifications, public.alerts, public.profiles, public.businesses, public.admin_step_up_authorizations CASCADE;
      DROP TYPE IF EXISTS notification_type, notification_channel, notification_status CASCADE;
      -- M001:23-25 and M001:294-310 (restaurant_id renamed business_id by M002:106).
      CREATE TYPE notification_type AS ENUM ('booking_confirmation', 'reminder_24h', 'reminder_2h', 'payment', 'system');
      CREATE TYPE notification_channel AS ENUM ('whatsapp', 'sms', 'email');
      CREATE TYPE notification_status AS ENUM ('queued', 'sent', 'delivered', 'failed');
      CREATE TABLE public.businesses (id uuid PRIMARY KEY, name text NOT NULL, owner_id uuid, country_code text, status text);
      CREATE TABLE public.profiles (id uuid PRIMARY KEY, email text);
      CREATE TABLE public.notifications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        business_id uuid REFERENCES public.businesses(id) ON DELETE CASCADE,
        reservation_id uuid,
        recipient_phone varchar(20),
        recipient_email varchar(255),
        type notification_type NOT NULL,
        channel notification_channel NOT NULL,
        status notification_status NOT NULL DEFAULT 'queued',
        subject text,
        body text NOT NULL,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        sent_at timestamptz,
        delivered_at timestamptz,
        failed_reason text,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      -- M077.
      CREATE TABLE public.alerts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        business_id uuid REFERENCES public.businesses(id) ON DELETE CASCADE,
        type text NOT NULL, severity text NOT NULL, title text NOT NULL, message text NOT NULL,
        metadata jsonb DEFAULT '{}'::jsonb, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE TABLE public.admin_step_up_authorizations (
        id uuid PRIMARY KEY, action_type text NOT NULL, admin_user_id text, session_id text, target_id text,
        params_hash text, verified_at timestamptz, expires_at timestamptz, consumed_at timestamptz
      );`);
  });
  afterAll(async () => {
    await f.pool?.query('DROP TABLE IF EXISTS public.notifications, public.alerts, public.profiles, public.businesses, public.admin_step_up_authorizations CASCADE');
    await f.pool?.end();
  });
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
    process.env.CUSTOMER_FEE_PUBLIC_FROM = '2027-01-01';
    f.role = 'admin';
    f.failInsert = null;
    f.beforeQuery = null;
    f.audit.mockReset();
    f.mail.mockReset().mockResolvedValue({ success: true });
    await f.pool!.query('TRUNCATE notifications, alerts, profiles, businesses, admin_step_up_authorizations CASCADE');
    await f.pool!.query(`INSERT INTO profiles VALUES
      ('bbbbbbbb-0000-0000-0000-00000000000a','a@example.test'),
      ('bbbbbbbb-0000-0000-0000-00000000000b','b@example.test'),
      ('bbbbbbbb-0000-0000-0000-00000000000c',NULL),
      ('bbbbbbbb-0000-0000-0000-00000000000d','paused@example.test'),
      ('bbbbbbbb-0000-0000-0000-00000000000e','other@example.test')`);
    await f.pool!.query(`INSERT INTO businesses VALUES
      ($1,'Alpha','bbbbbbbb-0000-0000-0000-00000000000a','ZZ','active'),
      ($2,'Beta','bbbbbbbb-0000-0000-0000-00000000000b','ZZ','active'),
      ($3,'Gamma','bbbbbbbb-0000-0000-0000-00000000000c','ZZ','active'),
      ($4,'Paused','bbbbbbbb-0000-0000-0000-00000000000d','ZZ','paused'),
      ($5,'Elsewhere','bbbbbbbb-0000-0000-0000-00000000000e','YY','active')`,
    [SHOP_A, SHOP_B, SHOP_NO_EMAIL, SHOP_PAUSED, SHOP_OTHER_COUNTRY]);
    await grant();
  });

  it('each active shop in the country gets one email and one alert; others get nothing', async () => {
    const { status, json } = await send();
    expect(status).toBe(200);
    expect(json).toMatchObject({ sent: 3, failed: [], startedNoResult: [], alreadyTold: 0, remaining: 0 });
    expect(mailedTo()).toEqual(['a@example.test', 'b@example.test']);
    const mail = f.mail.mock.calls[0][0] as { subject: string; text: string; html: string };
    expect(mail.subject).toBe(CUSTOMER_FEE_NOTICE_TITLE);
    expect(mail.text).toBe(customerFeeNoticeText(OPENS));
    // Word for word the r6 approved notice (F57), with the date filled in.
    expect(mail.subject).toBe('New: you can ask customers to pay the payment fee');
    expect(mail.text).toBe("From 15 February 2027, you can choose to add the payment fee to your customer's total. It is off, and nothing changes unless you turn it on. We have updated our terms and refund policy to explain it.");
    expect(mail.html).toContain('/terms');
    expect(mail.html).toContain('/refund-policy');

    const a = await alerts();
    expect(a.map(r => r.business_id).sort()).toEqual([SHOP_A, SHOP_B, SHOP_NO_EMAIL].sort());
    expect(a.every(r => r.title === CUSTOMER_FEE_NOTICE_TITLE && r.message === customerFeeNoticeText(OPENS))).toBe(true);

    // Two rows per shop: started, then the result, with the columns S31 names.
    const r = await rows();
    expect(r).toHaveLength(6);
    for (const shop of [SHOP_A, SHOP_B, SHOP_NO_EMAIL]) {
      const mine = r.filter(x => x.business_id === shop);
      expect(mine.map(x => x.status)).toEqual(['queued', 'sent']);
      expect(mine.every(x => x.type === 'system' && x.channel === 'email' && x.metadata.country === 'ZZ')).toBe(true);
      expect(mine[0].metadata.attempt).toBe(mine[1].metadata.attempt);
      expect(mine[1].sent_at).not.toBeNull();
    }
    const gamma = r.filter(x => x.business_id === SHOP_NO_EMAIL);
    expect(gamma[1]).toMatchObject({ recipient_email: null, failed_reason: null });
    expect(gamma[1].metadata).toMatchObject({ alert: 'added', email: 'none' });
    expect(r.some(x => x.business_id === SHOP_PAUSED || x.business_id === SHOP_OTHER_COUNTRY)).toBe(false);
  });

  it('a second run sends nothing new', async () => {
    await send();
    const before = { mails: f.mail.mock.calls.length, alerts: (await alerts()).length, rows: (await rows()).length };
    await grant('ZZ', OPENS, '22222222-2222-3333-4444-555555555555');
    const { json } = await send('22222222-2222-3333-4444-555555555555');
    expect(json).toMatchObject({ sent: 0, alreadyTold: 3, failed: [] });
    expect(f.mail.mock.calls.length).toBe(before.mails);
    expect((await alerts()).length).toBe(before.alerts);
    expect((await rows()).length).toBe(before.rows);
  });

  it('a failed email is listed, then retried alone: the email again, never the alert', async () => {
    f.mail.mockImplementation(async (m: { to: string }) => (m.to === 'b@example.test' ? { success: false, error: 'bounced' } : { success: true }));
    const first = await send();
    expect(first.json).toMatchObject({ sent: 2 });
    expect(first.json.failed).toEqual([{ businessId: SHOP_B, name: 'Beta', reason: 'email: bounced' }]);
    expect((await rows()).filter(x => x.business_id === SHOP_B).map(x => x.status)).toEqual(['queued', 'failed']);
    // The shop's owner can read this row: it keeps a plain reason, never the provider's words.
    expect((await rows()).find(x => x.business_id === SHOP_B && x.status === 'failed')!.failed_reason).toBe('email: not sent');
    expect(JSON.stringify(await rows())).not.toContain('bounced');

    f.mail.mockReset().mockResolvedValue({ success: true });
    await grant('ZZ', OPENS, '33333333-2222-3333-4444-555555555555');
    const { json } = await send('33333333-2222-3333-4444-555555555555');
    expect(json).toMatchObject({ sent: 1, alreadyTold: 2, failed: [] });
    expect(mailedTo()).toEqual(['b@example.test']);
    expect((await alerts()).filter(x => x.business_id === SHOP_B)).toHaveLength(1);
    const beta = (await rows()).filter(x => x.business_id === SHOP_B);
    expect(beta.map(x => x.status)).toEqual(['queued', 'failed', 'queued', 'sent']);
    expect(beta[3].metadata).toMatchObject({ alert: 'already', email: 'sent' });
  });

  it('two sends at once for the same country tell each shop once', async () => {
    // Hold every write until both runs have read who has been told: the race the guard is for.
    let reads = 0;
    let release!: () => void;
    let firstRead!: () => void;
    const bothRead = new Promise<void>(r => { release = r; });
    const firstHasRead = new Promise<void>(r => { firstRead = r; });
    f.beforeQuery = async (table, kind) => {
      if (table === 'notifications' && kind === 'read') { reads += 1; if (reads === 1) firstRead(); if (reads === 2) release(); }
      if (table === 'notifications' && kind === 'insert') await bothRead;
    };
    await grant('ZZ', OPENS, '55555555-2222-3333-4444-555555555555');
    // The second send starts once the first has read; neither may write until both have read.
    const first = send();
    await firstHasRead;
    const [one, two] = await Promise.all([first, send('55555555-2222-3333-4444-555555555555')]);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect((one.json.sent as number) + (two.json.sent as number)).toBe(3);
    // The run that lost a shop lists it as started elsewhere; it sends it nothing.
    expect(((one.json.startedNoResult as unknown[]).length) + ((two.json.startedNoResult as unknown[]).length)).toBe(3);

    expect(mailedTo()).toEqual(['a@example.test', 'b@example.test']);
    expect((await alerts()).map(r => r.business_id).sort()).toEqual([SHOP_A, SHOP_B, SHOP_NO_EMAIL].sort());
    const r = await rows();
    for (const shop of [SHOP_A, SHOP_B, SHOP_NO_EMAIL]) {
      expect(r.filter(x => x.business_id === shop).map(x => x.status)).toEqual(['queued', 'sent']);
    }
    // Afterwards every shop reads as told.
    f.beforeQuery = null;
    const preview = await call({ mode: 'preview', country: 'ZZ', opensOn: OPENS });
    expect((preview.json.shops as Array<{ state: string }>).every(s => s.state === 'told')).toBe(true);
  });

  it('a retry is a new attempt with its own claim, so it is not refused as a repeat', async () => {
    f.mail.mockImplementation(async (m: { to: string }) => (m.to === 'b@example.test' ? { success: false, error: 'bounced' } : { success: true }));
    await send();
    f.mail.mockReset().mockResolvedValue({ success: true });
    await grant('ZZ', OPENS, '66666666-2222-3333-4444-555555555555');
    const { json } = await send('66666666-2222-3333-4444-555555555555');
    expect(json).toMatchObject({ sent: 1, startedNoResult: [] });
    const ids = (await f.pool!.query(`SELECT id::text FROM notifications WHERE business_id = $1 AND status = 'queued'`, [SHOP_B])).rows;
    expect(new Set(ids.map(x => x.id)).size).toBe(2);
  });

  it('if a "started" row cannot be saved, nothing is sent and the run stops', async () => {
    f.failInsert = (table, row) => table === 'notifications' && row.status === 'queued';
    const { status, json } = await send();
    expect(status).toBe(500);
    expect(json.stoppedReason).toMatch(/nothing more was sent/);
    expect(json.sent).toBe(0);
    expect(f.mail).not.toHaveBeenCalled();
    expect(await alerts()).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it('a start with no result is listed for staff and never sent again by itself', async () => {
    f.failInsert = (table, row) => table === 'notifications' && row.status !== 'queued' && row.business_id === SHOP_A;
    const first = await send();
    expect(first.json.startedNoResult).toEqual([{ businessId: SHOP_A, name: 'Alpha' }]);
    expect(mailedTo()).toEqual(['a@example.test', 'b@example.test']);

    f.failInsert = null;
    f.mail.mockClear();
    await grant('ZZ', OPENS, '44444444-2222-3333-4444-555555555555');
    const { json } = await send('44444444-2222-3333-4444-555555555555');
    expect(json).toMatchObject({ sent: 0, alreadyTold: 2, startedNoResult: [{ businessId: SHOP_A, name: 'Alpha' }] });
    expect(f.mail).not.toHaveBeenCalled();

    const preview = await call({ mode: 'preview', country: 'ZZ', opensOn: OPENS });
    expect((preview.json.shops as Array<{ businessId: string; state: string }>).find(s => s.businessId === SHOP_A)?.state).toBe('started_no_result');
  });

  it('staff without full admin, a missing or mismatched second-step check, and other countries are refused', async () => {
    f.role = 'support';
    expect((await send()).status).toBe(403);
    // A support admin may still look.
    expect((await call({ mode: 'preview', country: 'ZZ', opensOn: OPENS })).status).toBe(200);

    f.role = 'admin';
    expect((await send('99999999-2222-3333-4444-555555555555')).status).toBe(403);
    const otherCountry = await call({ mode: 'send', country: 'YY', opensOn: OPENS, stepUpId: STEP_UP });
    expect(otherCountry).toMatchObject({ status: 403, json: { code: 'step_up_required' } });
    const otherDate = await call({ mode: 'send', country: 'ZZ', opensOn: '2027-03-01', stepUpId: STEP_UP });
    expect(otherDate).toMatchObject({ status: 403, json: { code: 'step_up_required' } });
    expect(f.mail).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
    // The check is still unused, so the right request goes through, once.
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(403);
  });

  it('refuses before the public words are live, and an opening less than 30 days away', async () => {
    process.env.CUSTOMER_FEE_PUBLIC_FROM = '2027-01-11';
    expect(await send()).toMatchObject({ status: 409, json: { code: 'public_words_off' } });
    delete process.env.CUSTOMER_FEE_PUBLIC_FROM;
    expect(await send()).toMatchObject({ status: 409, json: { code: 'public_words_off' } });

    process.env.CUSTOMER_FEE_PUBLIC_FROM = '2027-01-01';
    const soon = await call({ mode: 'send', country: 'ZZ', opensOn: '2027-02-08', stepUpId: STEP_UP });
    expect(soon).toMatchObject({ status: 400, json: { code: 'validation_error' } });
    expect(f.mail).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
    // Nothing above used the check.
    expect((await f.pool!.query('SELECT consumed_at FROM admin_step_up_authorizations')).rows[0].consumed_at).toBeNull();
  });

  it('opening without 30 days\' notice: refused without the choice, allowed with it and a reason, bound and recorded', async () => {
    const REASON = 'Owner decision 2026-12-28: open at release';
    const WAIVER = '77777777-2222-3333-4444-555555555555';
    // Today (the release day), as for "open at release".
    const opensToday = { mode: 'send', country: 'ZZ', opensOn: TODAY };
    expect(await call({ ...opensToday, stepUpId: STEP_UP })).toMatchObject({ status: 400, json: { code: 'validation_error' } });
    // Chosen, but no reason, or a non-boolean choice: refused before the check is used.
    expect(await call({ ...opensToday, withoutNotice: true, stepUpId: STEP_UP })).toMatchObject({ status: 400 });
    expect(await call({ ...opensToday, withoutNotice: true, withoutNoticeReason: 'short', stepUpId: STEP_UP })).toMatchObject({ status: 400 });
    expect(await call({ ...opensToday, withoutNotice: 'yes', withoutNoticeReason: REASON, stepUpId: STEP_UP })).toMatchObject({ status: 400 });
    // Never in the past, even when chosen.
    expect(await call({ mode: 'send', country: 'ZZ', opensOn: '2027-01-09', withoutNotice: true, withoutNoticeReason: REASON, stepUpId: STEP_UP }))
      .toMatchObject({ status: 400, json: { code: 'validation_error' } });
    // A security check for the ordinary send, or for another reason, does not cover it.
    await grant('ZZ', TODAY, WAIVER);
    expect(await call({ ...opensToday, withoutNotice: true, withoutNoticeReason: REASON, stepUpId: WAIVER }))
      .toMatchObject({ status: 403, json: { code: 'step_up_required' } });
    const BOUND = '88888888-2222-3333-4444-555555555555';
    await grant('ZZ', TODAY, BOUND, { without_notice: true, without_notice_reason: 'Some other reason entirely' });
    expect(await call({ ...opensToday, withoutNotice: true, withoutNoticeReason: REASON, stepUpId: BOUND }))
      .toMatchObject({ status: 403, json: { code: 'step_up_required' } });
    // Staff without full admin cannot use it at all.
    f.role = 'support';
    expect((await call({ ...opensToday, withoutNotice: true, withoutNoticeReason: REASON, stepUpId: STEP_UP })).status).toBe(403);
    f.role = 'admin';
    expect(f.mail).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);

    // A full admin, with the check bound to the choice and this reason: sent, and recorded.
    const OK = '99999999-1111-3333-4444-555555555555';
    await grant('ZZ', TODAY, OK, { without_notice: true, without_notice_reason: REASON });
    const { status, json } = await call({ ...opensToday, withoutNotice: true, withoutNoticeReason: `  ${REASON} `, stepUpId: OK });
    expect(status).toBe(200);
    expect(json.sent).toBe(3);
    expect(noticeAudits()).toHaveLength(1);
    expect(noticeAudits()[0]).toMatchObject({
      details: { country: 'ZZ', opens_on: TODAY, without_notice: true, without_notice_reason: REASON, sent: 3 },
    });
    // On the release day the approved text reads with today's date filled in.
    expect(customerFeeNoticeText(TODAY)).toBe(
      "From 10 January 2027, you can choose to add the payment fee to your customer's total. "
      + 'It is off, and nothing changes unless you turn it on. We have updated our terms and refund policy to explain it.',
    );
    expect(f.mail.mock.calls.every(c => (c[0] as { text: string }).text === customerFeeNoticeText(TODAY))).toBe(true);
    // The reason is for staff: it is not in anything the shops can read.
    expect(JSON.stringify(await rows())).not.toContain('open at release');
    expect(JSON.stringify(await alerts())).not.toContain('open at release');
  });

  it('the ordinary send records that the 30 days\' notice was kept', async () => {
    expect((await send()).status).toBe(200);
    expect(noticeAudits()).toHaveLength(1);
    expect(noticeAudits()[0]).toMatchObject({ details: { without_notice: false, without_notice_reason: null } });
  });

  it('the preview sends nothing and says who is where', async () => {
    const { status, json } = await call({ mode: 'preview', country: 'ZZ', opensOn: OPENS });
    expect(status).toBe(200);
    expect(json.publicFrom).toBe('2027-01-01');
    expect((json.shops as Array<{ name: string; state: string }>).map(s => [s.name, s.state]))
      .toEqual([['Alpha', 'to_send'], ['Beta', 'to_send'], ['Gamma', 'to_send']]);
    expect(f.mail).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });
});
