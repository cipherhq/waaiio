/**
 * F16 — owner quiet-shop warning emails. The real dispatch helper on a real PostgreSQL with every
 * migration applied, called as service_role through a thin pg-backed stand-in for the Supabase client
 * (only the client transport and the email provider are stand-ins; the M713 notice functions run for
 * real). FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Synthetic only — no country's real pricing appears. Dormancy is enabled for a throwaway country 'ZZ'
 * via a config version whose effective_from sits at the same far-future BASE as the shops, so it is the
 * authoritative latest at the as_of each test queries and never affects production or other suites at
 * real time. Country 'YY' is left off to prove the inert (default-off) path.
 *
 * Proven: the 7-day warning and the on-day paused email each go to the owner's address once (the M713
 * once-ever guard), carry the Owner-approved wording (2026-12-27) and a dashboard link; a disabled
 * country sends nothing; a shop with no owner email is skipped without being stamped (so a later run can
 * still reach it). The due windows themselves are proven in starter-dormancy-db.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for F16 dormancy notices (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m = vi.hoisted(() => ({
  mail: [] as { to: string; subject: string; html: string }[],
  mailResult: (): Record<string, unknown> => ({ success: true, id: 'mail-1' }),
}));
vi.mock('@/lib/email/client', () => ({
  sendEmail: async (mail: { to: string; subject: string; html: string }) => { m.mail.push(mail); return m.mailResult(); },
}));

import { dispatchDormancyNotices } from '@/lib/notifications/starter-dormancy-notices';

const pool = new pg.Pool({ connectionString: url, max: 20 });
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const oneNum = async (sql: string, args: unknown[] = []) => Number(Object.values((await q(sql, args))[0] ?? {})[0]);

/** One statement as service_role, the way the app's service client is authorised. */
async function asApp(sql: string, args: unknown[]) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    await c.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true)`);
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return { data: rows, error: null };
  } catch (e) {
    await c.query('ROLLBACK');
    return { data: null, error: { message: (e as Error).message } };
  } finally { c.release(); }
}

/** A stand-in Supabase service client: enough of .rpc()/.from() for dispatchDormancyNotices. */
const TABLES = /^(businesses|profiles)$/;
const db = {
  rpc: async (name: string, args: Record<string, unknown> = {}) => {
    const keys = Object.keys(args);
    const call = `public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')})`;
    // due_* returns a set of rows; record_* returns a scalar boolean.
    const out = name === 'due_dormancy_owner_notices'
      ? await asApp(`SELECT * FROM ${call}`, Object.values(args))
      : await asApp(`SELECT ${call} AS r`, Object.values(args));
    if (out.error) return { data: null, error: out.error };
    return name === 'due_dormancy_owner_notices'
      ? { data: out.data, error: null }
      : { data: (out.data![0] as { r: unknown }).r, error: null };
  },
  from: (table: string) => {
    if (!TABLES.test(table)) throw new Error(`unexpected table ${table}`);
    const where: string[] = [], args: unknown[] = [];
    let columns = '*';
    const b = {
      select: (c: string) => { columns = c; return b; },
      eq: (c: string, v: unknown) => { args.push(v); where.push(`${c} = $${args.length}`); return b; },
      maybeSingle: async () => {
        const out = await asApp(`SELECT ${columns} FROM public.${table} WHERE ${where.join(' AND ')} LIMIT 1`, args);
        return { data: out.data?.[0] ?? null, error: out.error };
      },
    };
    return b;
  },
} as unknown as Parameters<typeof dispatchDormancyNotices>[0];

// A fixed instant 10 years out, shared by the config version, the shops and every as_of, so JS and the
// database agree exactly (no now() drift) and this data is never effective at real time.
const BASE = new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000).toISOString();
const asOf = (days: number) => new Date(new Date(BASE).getTime() + days * 24 * 60 * 60 * 1000);
/** Calendar days from BASE to the 2-month pause boundary (58–62 depending on the month). */
const twoMonthDays = () => oneNum(`SELECT EXTRACT(day FROM (($1::timestamptz + interval '2 months') - $1::timestamptz))`, [BASE]);

/** Seed a Starter (free) shop in `country`, signed up at BASE. `email` null → owner has no address. */
async function seedShop(country: string, email: string | null = 'present'): Promise<{ biz: string; name: string; email: string | null }> {
  const uid = randomUUID(), biz = randomUUID();
  const address = email === 'present' ? `m713n-${uid}@test.local` : null;
  await q(`INSERT INTO auth.users(id, email, raw_app_meta_data) VALUES ($1, $2, '{}')`, [uid, `m713n-${uid}@auth.local`]);
  await q(`INSERT INTO public.profiles(id, email) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email`, [uid, address]);
  const name = `M713N ${biz}`;
  await q(`INSERT INTO public.businesses(id, owner_id, name, slug, address, city, phone, country_code, subscription_tier, created_at)
           VALUES ($1,$2,$3,$4,'1 St','Lagos',$5,$6,'free',$7)`,
    [biz, uid, name, `biz-${biz}`, `+2348${Math.floor(Math.random() * 1e9)}`, country, BASE]);
  return { biz, name, email: address };
}

// Enable dormancy for throwaway country ZZ (months 2) at the same far-future BASE, so it is the
// authoritative latest config at every as_of here; YY is left absent (→ off). platform_config_versions
// is append-only, so this is inserted once and never deleted; it is effective only in 10 years, so it
// touches no other suite and no real-time path.
beforeAll(async () => {
  await q(`INSERT INTO public.platform_config_versions(config_snapshot, effective_from)
           VALUES ('{"starter_dormancy":{"enabled":false,"months":2,"by_country":{"ZZ":{"enabled":true,"months":2}}}}'::jsonb, $1)`, [BASE]);
});
// Each test seeds its own shops; clear them (and any stamps) first so a prior test's due shops never
// leak into this one's dispatch. All deletes run as the pool's superuser, bypassing RLS/grants.
beforeEach(async () => {
  m.mail = [];
  m.mailResult = () => ({ success: true, id: 'mail-1' });
  await q(`DELETE FROM public.starter_dormancy_notices WHERE business_id IN (SELECT id FROM public.businesses WHERE name LIKE 'M713N %')`);
  await q(`DELETE FROM public.businesses WHERE name LIKE 'M713N %'`);
  await q(`DELETE FROM public.profiles WHERE email LIKE 'm713n-%' OR id IN (SELECT id FROM auth.users WHERE email LIKE 'm713n-%')`);
  await q(`DELETE FROM auth.users WHERE email LIKE 'm713n-%'`);
});
afterAll(async () => { await pool.end(); });

describe('F16 dispatchDormancyNotices', () => {
  it('sends the 7-day warning once, to the owner, with the Owner-approved wording', async () => {
    const shop = await seedShop('ZZ');
    const twoMo = await twoMonthDays();

    expect(await dispatchDormancyNotices(db, asOf(twoMo - 3))).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(m.mail).toHaveLength(1);
    expect(m.mail[0].to).toBe(shop.email);
    expect(m.mail[0].subject).toBe(`Your WhatsApp bot pauses in 7 days — ${shop.name}`);
    expect(m.mail[0].html).toContain('in 7 days we&#39;ll pause your WhatsApp bot to save you money');
    expect(m.mail[0].html).toContain('Your online shop and your links keep working as normal');
    expect(m.mail[0].html).toContain('/dashboard');

    // Once-ever per episode: a second run the same day sends nothing more.
    expect(await dispatchDormancyNotices(db, asOf(twoMo - 2))).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(m.mail).toHaveLength(1);
  });

  it('sends the on-day paused notice once, with its Owner-approved wording', async () => {
    const shop = await seedShop('ZZ');
    const twoMo = await twoMonthDays();

    expect(await dispatchDormancyNotices(db, asOf(twoMo + 2))).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(m.mail).toHaveLength(1);
    expect(m.mail[0].to).toBe(shop.email);
    expect(m.mail[0].subject).toBe(`Your WhatsApp bot is now paused — ${shop.name}`);
    expect(m.mail[0].html).toContain('we&#39;ve paused it to save you money');
    expect(m.mail[0].html).toContain('switches back on automatically');

    expect(await dispatchDormancyNotices(db, asOf(twoMo + 3))).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(m.mail).toHaveLength(1);
  });

  it('is inert: a shop in a country with no dormancy window sends nothing', async () => {
    await seedShop('YY');
    expect(await dispatchDormancyNotices(db, asOf(400))).toEqual({ sent: 0, skipped: 0, failed: 0 });
    expect(m.mail).toEqual([]);
  });

  it('skips (without stamping) a shop whose owner has no email, so a later run can still reach it', async () => {
    const shop = await seedShop('ZZ', null);
    const twoMo = await twoMonthDays();
    expect(await dispatchDormancyNotices(db, asOf(twoMo + 2))).toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(m.mail).toEqual([]);
    // Not stamped: once an address exists, the next run reaches it.
    await q(`UPDATE public.profiles SET email = 'm713n-late@test.local' WHERE id = (SELECT owner_id FROM public.businesses WHERE id = $1)`, [shop.biz]);
    expect(await dispatchDormancyNotices(db, asOf(twoMo + 3))).toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(m.mail.map(x => x.to)).toEqual(['m713n-late@test.local']);
  });
});
