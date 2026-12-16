/**
 * M630: least-privilege hardening (partner webhooks, promotion reads, capability writes) and the
 * single-use team invite update. Real PostgreSQL: a copy of the release oracle database (every
 * migration applied). Runs against TEST_DATABASE_URL and FAILS, never skips, without it.
 *
 * Table ACLs differ by environment (production's default privileges grant every API role ALL on new
 * tables; a replay does not), so the file first rebuilds the state before M630 with production's
 * broad grants and the earlier policies, proves that state is open (fixture control), then applies
 * the migration file from disk and probes every browser role as `authenticated` / `anon` with JWT
 * claims, as PostgREST does.
 *
 *   webhooks     owner/anon have no privilege on either webhook table; service_role writes an
 *                encrypted value; the database refuses a plain value and an active endpoint without
 *                a secret; an older-format value is cleared and its endpoint switched off
 *   promotions   for each of the five read policies: owner and every ACTIVE role read; invited and
 *                suspended members, other businesses' owners and anon read nothing
 *   capabilities owner INSERT/UPDATE/DELETE/TRUNCATE are refused; owner still reads its rows; the
 *                server path (service_role upsert and configure_business_capabilities) still works
 *   overrides    capability_overrides stays admin-only (no browser privilege; service_role SELECT
 *                only; the admin grant function is not executable by browser roles)
 *   invite       two concurrent conditioned updates of one invitation: exactly one wins
 *   re-run       the exact file again changes nothing and its self-check passes
 *   rollback     docs/ops rollback restores the earlier policies; M630 then re-applies
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required (real PostgreSQL); this test never skips');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

const M630 = readFileSync('supabase/migrations/630_security_hardening.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/630-security-hardening-rollback.sql', 'utf8');

const pool = new pg.Pool({ connectionString: URL_DB, max: 6 });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;

type Caller = { role: 'anon' | 'authenticated' | 'service_role'; sub?: string };

/** Runs one statement as an API role with JWT claims, in its own transaction (rolled back). */
async function as(caller: Caller, sql: string, args: unknown[] = []): Promise<{ rows: Record<string, unknown>[]; code?: string }> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: caller.sub, role: caller.role })]);
    await c.query(`SET LOCAL ROLE ${caller.role}`);
    try {
      return { rows: (await c.query(sql, args)).rows };
    } catch (e) {
      return { rows: [], code: (e as { code?: string }).code };
    }
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}

const ENC = `whs1:${'a'.repeat(24)}:${'b'.repeat(32)}:${'c'.repeat(40)}`;
const MEMBER_ROLES = ['admin', 'manager', 'staff', 'finance', 'support'] as const;
const PROMO_TABLES = ['promo_campaigns', 'promo_prizes', 'promo_code_batches', 'promo_redemptions', 'promo_verification_attempts'] as const;

const F = {
  owner: randomUUID(), otherOwner: randomUUID(), invited: randomUUID(), suspended: randomUUID(),
  active: Object.fromEntries(MEMBER_ROLES.map(r => [r, randomUUID()])) as Record<typeof MEMBER_ROLES[number], string>,
  biz: randomUUID(), otherBiz: randomUUID(), campaign: randomUUID(), batch: randomUUID(), code: randomUUID(),
};
const owner: Caller = { role: 'authenticated', sub: F.owner };

/** The state before M630, as production has it: broad grants and the earlier policies. */
const PRE_M630 = `
  GRANT ALL ON public.business_capabilities, public.webhook_endpoints, public.webhook_deliveries,
    public.promo_campaigns, public.promo_prizes, public.promo_code_batches, public.promo_redemptions,
    public.promo_verification_attempts TO anon, authenticated;
  ALTER TABLE public.webhook_endpoints DROP CONSTRAINT IF EXISTS webhook_endpoints_secret_encrypted;
  ALTER TABLE public.webhook_endpoints DROP CONSTRAINT IF EXISTS webhook_endpoints_active_has_secret;
  ${ROLLBACK.replace(/^\s*(BEGIN|COMMIT);\s*$/gm, '')}
`;

async function business(id: string, ownerId: string, slug: string) {
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
    VALUES ($1, 'Sample Mart', $2, $3, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, slug, ownerId]);
}

beforeAll(async () => {
  const users = [F.owner, F.otherOwner, F.invited, F.suspended, ...Object.values(F.active)];
  for (const u of users) await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [u, `${u}@m630.test`]);
  await business(F.biz, F.owner, `m630-${F.biz}`);
  await business(F.otherBiz, F.otherOwner, `m630-${F.otherBiz}`);
  for (const r of MEMBER_ROLES) {
    await q(`INSERT INTO public.business_members (business_id, user_id, email, role, status) VALUES ($1, $2, $3, $4, 'active')`,
      [F.biz, F.active[r], `${r}@m630.test`, r]);
  }
  await q(`INSERT INTO public.business_members (business_id, user_id, email, role, status) VALUES
    ($1, $2, 'invited@m630.test', 'staff', 'invited'), ($1, $3, 'suspended@m630.test', 'staff', 'suspended')`,
    [F.biz, F.invited, F.suspended]);
  await q(`INSERT INTO public.promo_campaigns (id, business_id, name, keyword) VALUES ($1, $2, 'Promo', 'WIN630')`, [F.campaign, F.biz]);
  await q(`INSERT INTO public.promo_prizes (campaign_id, name, quantity) VALUES ($1, 'Prize', 1)`, [F.campaign]);
  await q(`INSERT INTO public.promo_code_batches (id, campaign_id, requested_count) VALUES ($1, $2, 1)`, [F.batch, F.campaign]);
  await q(`INSERT INTO public.promo_campaign_codes (id, business_id, campaign_id, batch_id, normalized_code_hash, display_suffix, outcome)
    VALUES ($1, $2, $3, $4, 'h630', 'ABCD', 'try_again')`, [F.code, F.biz, F.campaign, F.batch]);
  await q(`INSERT INTO public.promo_redemptions (business_id, campaign_id, promo_code_id, phone_e164, outcome, claim_reference)
    VALUES ($1, $2, $3, '+2348000000001', 'try_again', 'WAA-M630')`, [F.biz, F.campaign, F.code]);
  await q(`INSERT INTO public.promo_verification_attempts (business_id, phone_e164, result) VALUES ($1, '+2348000000001', 'invalid')`, [F.biz]);
  await q(`INSERT INTO public.business_capabilities (business_id, capability, is_enabled) VALUES ($1, 'scheduling', true)`, [F.biz]);

  // Rebuild the state before M630, with one endpoint holding an older-format secret.
  await q(PRE_M630);
  await q(`INSERT INTO public.webhook_endpoints (id, business_id, url, secret, events, is_active) VALUES
    ($1, $2, 'https://example.com/a', $3, '{*}', true), ($4, $2, 'https://example.com/b', $5, '{*}', true)`,
    [F.code, F.biz, 'f'.repeat(64), F.batch, ENC]);
});

afterAll(async () => { await pool.end(); });

const promoCount = async (caller: Caller, table: string) => {
  const r = await as(caller, `SELECT count(*)::int AS n FROM public.${table}`);
  expect(r.code, `${table} read error`).toBeUndefined();
  return r.rows[0].n as number;
};
const capInsert = (caller: Caller, capability = 'payment') =>
  as(caller, `INSERT INTO public.business_capabilities (business_id, capability, is_enabled) VALUES ($1, $2, true) RETURNING id`, [F.biz, capability]);

describe('M630 fixture control: the state before M630 is open', () => {
  it('owner can insert a capability row and a suspended member can read promotion rows before M630', async () => {
    const ins = await capInsert(owner);
    expect(ins.code).toBeUndefined();
    expect(ins.rows).toHaveLength(1);
    expect(await promoCount({ role: 'authenticated', sub: F.suspended }, 'promo_redemptions')).toBe(1);
    expect((await as(owner, 'SELECT secret FROM public.webhook_endpoints')).rows.length).toBe(2);
  });
});

describe('M630 applied from disk', () => {
  beforeAll(async () => { await q(M630); });

  it('webhooks: browser roles have no privilege on either table', async () => {
    for (const caller of [owner, { role: 'anon' } as Caller]) {
      for (const sql of [
        'SELECT id FROM public.webhook_endpoints',
        'SELECT id FROM public.webhook_deliveries',
        `INSERT INTO public.webhook_endpoints (business_id, url, events) VALUES ('${F.biz}', 'https://x.test', '{*}')`,
        `UPDATE public.webhook_endpoints SET is_active = true`,
        'DELETE FROM public.webhook_endpoints',
      ]) expect((await as(caller, sql)).code, sql).toBe('42501');
    }
  });

  it('webhooks: older-format secret cleared and switched off; encrypted endpoint untouched', async () => {
    const rows = await q('SELECT id, secret, is_active FROM public.webhook_endpoints WHERE business_id = $1 ORDER BY url', [F.biz]);
    expect(rows).toEqual([
      { id: F.code, secret: null, is_active: false },
      { id: F.batch, secret: ENC, is_active: true },
    ]);
  });

  it('webhooks: service_role stores an encrypted value; plain values and active-without-secret are refused', async () => {
    const svc: Caller = { role: 'service_role' };
    expect((await as(svc, `INSERT INTO public.webhook_endpoints (business_id, url, secret, events) VALUES ($1, 'https://x.test', $2, '{*}') RETURNING id`, [F.biz, ENC])).rows).toHaveLength(1);
    expect((await as(svc, `INSERT INTO public.webhook_endpoints (business_id, url, secret, events) VALUES ($1, 'https://x.test', $2, '{*}')`, [F.biz, 'e'.repeat(64)])).code).toBe('23514');
    expect((await as(svc, `INSERT INTO public.webhook_endpoints (business_id, url, events, is_active) VALUES ($1, 'https://x.test', '{*}', true)`, [F.biz])).code).toBe('23514');
    expect((await as(svc, `UPDATE public.webhook_endpoints SET is_active = true WHERE id = $1`, [F.code])).code).toBe('23514');
  });

  it.each(PROMO_TABLES)('promotions %s: owner and every active role read; invited, suspended, other owner and anon read nothing', async table => {
    expect(await promoCount(owner, table)).toBe(1);
    for (const r of MEMBER_ROLES) expect(await promoCount({ role: 'authenticated', sub: F.active[r] }, table), r).toBe(1);
    expect(await promoCount({ role: 'authenticated', sub: F.invited }, table)).toBe(0);
    expect(await promoCount({ role: 'authenticated', sub: F.suspended }, table)).toBe(0);
    expect(await promoCount({ role: 'authenticated', sub: F.otherOwner }, table)).toBe(0);
    expect(await promoCount({ role: 'anon' }, table)).toBe(0);
  });

  it('promotions: a member suspended after joining loses access at once', async () => {
    const staff: Caller = { role: 'authenticated', sub: F.active.staff };
    await q(`UPDATE public.business_members SET status = 'suspended' WHERE user_id = $1`, [F.active.staff]);
    try {
      for (const t of PROMO_TABLES) expect(await promoCount(staff, t), t).toBe(0);
    } finally {
      await q(`UPDATE public.business_members SET status = 'active' WHERE user_id = $1`, [F.active.staff]);
    }
  });

  it('capabilities: the owner cannot insert, update, delete or truncate capability rows', async () => {
    expect((await capInsert(owner, 'ordering')).code).toBe('42501');
    expect((await as(owner, `UPDATE public.business_capabilities SET is_enabled = false WHERE business_id = $1`, [F.biz])).code).toBe('42501');
    expect((await as(owner, `DELETE FROM public.business_capabilities WHERE business_id = $1`, [F.biz])).code).toBe('42501');
    expect((await as(owner, `TRUNCATE public.business_capabilities`)).code).toBe('42501');
    expect((await capInsert({ role: 'anon' }, 'ordering')).code).toBe('42501');
    expect(await q(`SELECT 1 FROM pg_policies WHERE tablename = 'business_capabilities' AND policyname = 'business_capabilities_owner_insert'`)).toHaveLength(0);
  });

  it('capabilities: the owner still reads its own rows, and nobody else does', async () => {
    const own = await as(owner, `SELECT capability FROM public.business_capabilities WHERE business_id = $1 ORDER BY capability`, [F.biz]);
    expect(own.code).toBeUndefined();
    expect(own.rows.map(r => r.capability)).toEqual(['scheduling']); // the fixture-control insert was rolled back
    const other = await as({ role: 'authenticated', sub: F.otherOwner }, `SELECT 1 FROM public.business_capabilities WHERE business_id = $1`, [F.biz]);
    expect(other.rows).toHaveLength(0);
  });

  it('capabilities: the server path still writes (service_role upsert and configure_business_capabilities)', async () => {
    const svc: Caller = { role: 'service_role' };
    const up = await as(svc, `INSERT INTO public.business_capabilities (business_id, capability, is_enabled) VALUES ($1, 'ordering', true)
      ON CONFLICT (business_id, capability) DO UPDATE SET is_enabled = true RETURNING capability`, [F.biz]);
    expect(up.code).toBeUndefined();
    expect(up.rows).toEqual([{ capability: 'ordering' }]);
    const cfg = await as(svc, `SELECT public.configure_business_capabilities($1, ARRAY['scheduling'], ARRAY[1]) AS r`, [F.biz]);
    expect(cfg.code).toBeUndefined();
    expect(cfg.rows[0].r).toEqual(expect.arrayContaining([expect.objectContaining({ capability: 'scheduling', is_enabled: true })]));
  });

  it('capability_overrides stays admin-only', async () => {
    for (const r of ['anon', 'authenticated']) {
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
        expect((await q(`SELECT has_table_privilege($1, 'public.capability_overrides', $2) AS ok`, [r, priv]))[0].ok, `${r} ${priv}`).toBe(false);
      }
      expect((await q(`SELECT has_function_privilege($1, 'public.admin_grant_capability(uuid,text,uuid,text)', 'EXECUTE') AS ok`, [r]))[0].ok).toBe(false);
    }
    for (const priv of ['INSERT', 'UPDATE', 'DELETE']) {
      expect((await q(`SELECT has_table_privilege('service_role', 'public.capability_overrides', $1) AS ok`, [priv]))[0].ok, priv).toBe(false);
    }
    expect((await q(`SELECT has_table_privilege('service_role', 'public.capability_overrides', 'SELECT') AS ok`))[0].ok).toBe(true);
  });

  it('team invite: two concurrent conditioned accepts of one invitation, exactly one wins', async () => {
    const token = `tok_${randomUUID()}`;
    const [{ id }] = await q(`INSERT INTO public.business_members (business_id, email, role, status, invite_token)
      VALUES ($1, 'race@m630.test', 'staff', 'invited', $2) RETURNING id`, [F.biz, token]);
    const accept = `UPDATE public.business_members SET user_id = $3, status = 'active', joined_at = now(), invite_token = NULL
      WHERE id = $1 AND status = 'invited' AND invite_token = $2 RETURNING id`;
    const a = await pool.connect(), b = await pool.connect();
    try {
      await a.query('BEGIN');
      const first = await a.query(accept, [id, token, F.invited]);
      const second = b.query(accept, [id, token, F.suspended]); // blocks on the row lock
      await new Promise(r => setTimeout(r, 200));
      await a.query('COMMIT');
      expect(first.rowCount).toBe(1);
      expect((await second).rowCount).toBe(0);
    } finally { a.release(); b.release(); }
    expect(await q('SELECT user_id, status, invite_token FROM public.business_members WHERE id = $1', [id]))
      .toEqual([{ user_id: F.invited, status: 'active', invite_token: null }]);
  });

  it('re-run: the exact file again changes nothing and its self-check passes', async () => {
    const snap = async () => (await q(`SELECT
      (SELECT md5(string_agg(tablename || policyname || coalesce(qual, '') || coalesce(with_check, '') || roles::text, ',' ORDER BY tablename, policyname))
         FROM pg_policies WHERE schemaname = 'public') AS policies,
      (SELECT md5(string_agg(c.relname || coalesce(c.relacl::text, ''), ',' ORDER BY c.relname)) FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public') AS acls,
      (SELECT md5(string_agg(id::text || coalesce(secret, '') || is_active::text, ',' ORDER BY id)) FROM public.webhook_endpoints) AS endpoints`))[0];
    const before = await snap();
    await q(M630);
    expect(await snap()).toEqual(before);
  });
});

describe('M630 rollback', () => {
  it('restores the earlier policies and constraints, and M630 then re-applies', async () => {
    await q(ROLLBACK);
    expect(await q(`SELECT 1 FROM pg_policies WHERE tablename = 'business_capabilities' AND policyname = 'business_capabilities_owner_insert'`)).toHaveLength(1);
    expect(await q(`SELECT conname FROM pg_constraint WHERE conrelid = 'public.webhook_endpoints'::regclass AND conname LIKE 'webhook_endpoints_%secret%'`)).toHaveLength(0);
    expect((await q(`SELECT qual FROM pg_policies WHERE tablename = 'promo_redemptions' AND policyname = 'promo_redemptions_select'`))[0].qual)
      .not.toContain(`'active'`);
    await q(M630);
    expect((await capInsert(owner, 'invoice')).code).toBe('42501');
    expect(await promoCount({ role: 'authenticated', sub: F.suspended }, 'promo_redemptions')).toBe(0);
  });
});
