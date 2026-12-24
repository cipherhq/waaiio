/**
 * M686 per-country fair-use reply limits — real PostgreSQL tests.
 *
 * Phase 1 of the Nigeria pricing build (requirement S11). M686 adds an optional
 * `by_country` block to the `reply_fair_use` commercial config. When a business's country
 * has an entry, its keys shallow-merge over the global settings; otherwise the business keeps
 * the existing global settings unchanged. This suite proves, against a database with every
 * migration applied plus M686:
 *   - the merge helper returns the global settings unchanged for a country with no entry (US),
 *     and the per-country values for a country with one (NG),
 *   - the dashboard read (`business_reply_status`) resolves the per-country monthly allowance,
 *     trial allowance and grace cap — US keeps the global numbers, NG gets its own,
 *   - the enforcement path the app uses (`check_or_authorize_send`) holds a NG shop to the
 *     NG monthly allowance end to end,
 *   - the config validator accepts `by_country` and rejects malformed entries, while every
 *     existing rejection message is preserved.
 *
 * It changes no live config: M686 only adds the merge helper and validation. Activation of any
 * Nigeria value is a later, Owner-gated step.
 *
 * This suite FAILS, never skips, without a database.
 *
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_m686_test \
 *     npx vitest run lib/__tests__/nigeria-reply-limits-db.test.ts
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M686 per-country reply tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(dbUrl).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/686_reply_fair_use_per_country_limits.sql', 'utf8');
pg.types.setTypeParser(20, Number);
let pool: pg.Pool;
type Row = Record<string, unknown>;

async function q<T = Row>(text: string, values: unknown[] = []): Promise<T[]> {
  return (await pool.query(text, values)).rows as T[];
}
/** Run as service_role, the role the app uses, in one transaction. */
async function svc<T = Row>(text: string, values: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN; SET LOCAL ROLE service_role');
    const r = await c.query(text, values);
    await c.query('COMMIT');
    return r.rows as T[];
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally { c.release(); }
}
async function ownerError(text: string, values: unknown[] = []): Promise<string> {
  try { await q(text, values); return ''; } catch (e) { return (e as Error).message; }
}

const OWNER = '00000000-0000-0000-0000-000000006860';
const SHARED = randomUUID();
const SHARED_PNID = `shared-686-${SHARED.slice(0, 6)}`;

/**
 * Global settings keep real numbers (as production has today); NG tightens to smaller numbers.
 * US has no entry, so it must keep the global numbers.
 */
const GLOBAL = { monthly_free_replies_by_tier: { free: 10, growth: 10, business: 10 }, trial_free_replies: 10,
  reply_grace_per_month: 2, payment_step_exempt_daily_cap: 2, soft_until: null, counting_starts_at: null };
const NG = { monthly_free_replies_by_tier: { free: 2, growth: 3, business: 4 }, trial_free_replies: 3,
  reply_grace_per_month: 20 };
const FAIR = { ...GLOBAL, by_country: { NG } };
const RATES = { marketing: 800, utility: 300, service: 5, '*': 500 };
const pricing = () => ({ NGN: { default_cost_minor: 500, default_spend_cap_minor: 100000000, rates: { NG: RATES } } });

async function setConfig(fair: unknown): Promise<void> {
  const snap: Row = { messaging_financial_gate: true, messaging_pricing: pricing(), reply_fair_use: fair };
  await q(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
    VALUES ($1::jsonb, clock_timestamp(), $2)`, [JSON.stringify(snap), OWNER]);
}

async function shop(country: string, tier = 'free', trialDays: number | null = null): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, subscription_tier)
    VALUES ($1, 'm686', $2, $3, $4, '1 Test', 'T', 'T', '+1', $5::subscription_tier)`,
  [id, `m686-${id.slice(0, 8)}`, OWNER, country, tier]);
  await q(`UPDATE businesses SET feature_trial_ends_at = $2 WHERE id = $1`,
    [id, trialDays === null ? null : new Date(Date.now() + trialDays * 86400000).toISOString()]);
  return id;
}

/** A service reply attempt on the NG shared channel (the fair-use path), as the app records it. */
async function attempt(biz: string): Promise<string> {
  const [r] = await svc<{ id: string }>(`INSERT INTO message_send_attempts
    (business_id, attempt_scope, recipient_phone, recipient_country_code, message_category, phone_number_id, channel_id)
    VALUES ($1, 'business', '+2348000000001', 'NG', 'service', $2, $3) RETURNING id`, [biz, SHARED_PNID, SHARED]);
  return r.id;
}
/** The real entry point the app uses; reads the current effective config itself. */
async function send(biz: string): Promise<Row> {
  const id = await attempt(biz);
  const [r] = await svc<{ r: Row }>(`SELECT public.check_or_authorize_send($1) AS r`, [id]);
  return r.r;
}
async function status(biz: string): Promise<Row> {
  const [r] = await q<{ r: Row }>(`SELECT private.business_reply_status($1, clock_timestamp()) AS r`, [biz]);
  return r.r;
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: dbUrl, max: 8 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'owner-686@test.example', '{}')
    ON CONFLICT (id) DO NOTHING`, [OWNER]);
  await q(`INSERT INTO whatsapp_channels (id, country_code, channel_type, business_id, provider, phone_number, phone_number_id, connection_method)
    VALUES ($1, 'NG', 'shared', NULL, 'meta_cloud', $2, $3, 'shared')`, [SHARED, `2348${Date.now() % 1e9}`, SHARED_PNID]);
}, 120000);
afterAll(async () => { await pool?.end(); });

describe('M686 reply_fair_use_for_country merge helper', () => {
  it('returns the global settings unchanged when the country has no entry', async () => {
    const [r] = await q<{ v: Row }>(`SELECT private.reply_fair_use_for_country($1::jsonb, 'US') AS v`, [JSON.stringify(FAIR)]);
    expect((r.v.monthly_free_replies_by_tier as Row).business).toBe(10);
    expect(r.v.trial_free_replies).toBe(10);
    expect(r.v.reply_grace_per_month).toBe(2);
  });
  it('shallow-merges the country entry over the global settings', async () => {
    const [r] = await q<{ v: Row }>(`SELECT private.reply_fair_use_for_country($1::jsonb, 'NG') AS v`, [JSON.stringify(FAIR)]);
    expect((r.v.monthly_free_replies_by_tier as Row).business).toBe(4); // from NG
    expect(r.v.trial_free_replies).toBe(3);                              // from NG
    expect(r.v.reply_grace_per_month).toBe(20);                          // from NG
    expect(r.v.payment_step_exempt_daily_cap).toBe(2);                   // kept from global (NG has no entry)
  });
  it('returns NULL unchanged (no settings)', async () => {
    const [r] = await q<{ v: unknown }>(`SELECT private.reply_fair_use_for_country(NULL::jsonb, 'NG') AS v`);
    expect(r.v).toBeNull();
  });
});

describe('M686 per-country allowance on the dashboard read (business_reply_status)', () => {
  beforeEach(async () => { await setConfig(FAIR); });

  it('a US (no-entry) free shop keeps the global monthly allowance of 10 and global grace of 2', async () => {
    const s = await status(await shop('US'));
    expect(s).toMatchObject({ active: true, plan: 'free', included: 10, grace_cap: 2 });
  });
  it('a NG free shop gets the NG monthly allowance of 2 and NG grace of 20', async () => {
    const s = await status(await shop('NG'));
    expect(s).toMatchObject({ active: true, plan: 'free', included: 2, grace_cap: 20 });
  });
  it('a NG business-tier shop gets the NG business allowance of 4, not the global 10', async () => {
    const s = await status(await shop('NG', 'business'));
    expect(s).toMatchObject({ plan: 'business', included: 4 });
  });
  it('a NG trial shop uses the NG trial allowance of 3', async () => {
    const s = await status(await shop('NG', 'free', 14));
    expect(s).toMatchObject({ trial: true, included: 3 });
  });
});

describe('M686 enforcement end-to-end: a NG shop is held to the NG monthly allowance', () => {
  beforeEach(async () => { await setConfig(FAIR); });

  it('counts the first 2 NG replies as free (included) and does not grant a 3rd free reply', async () => {
    const biz = await shop('NG');
    for (let i = 0; i < 2; i++) {
      expect(await send(biz), `reply ${i + 1} should be a free included reply`)
        .toMatchObject({ authorized: true, reply_allowance: 'included' });
    }
    const third = await send(biz); // past the NG limit of 2
    expect(third).not.toMatchObject({ authorized: true, reply_allowance: 'included' });
  });
});

describe('M686 config validator accepts by_country and rejects malformed entries', () => {
  const save = (fair: unknown) => ownerError(`SELECT private.reply_fair_use_problem($1::jsonb)`, [JSON.stringify(fair)]);
  const problem = async (fair: unknown): Promise<string | null> => {
    const [r] = await q<{ p: string | null }>(`SELECT private.reply_fair_use_problem($1::jsonb) AS p`, [JSON.stringify(fair)]);
    return r.p;
  };

  it('does not error for any shape (returns a text problem or null, never throws)', async () => {
    expect(await save(FAIR)).toBe('');
  });
  it('accepts a config with a valid by_country block (no problem)', async () => {
    expect(await problem(FAIR)).toBeNull();
  });
  it('accepts the existing global-only config (back-compat)', async () => {
    expect(await problem(GLOBAL)).toBeNull();
  });
  it('rejects an unknown top-level key', async () => {
    expect(await problem({ ...GLOBAL, extra: 1 })).toContain('unknown key "extra"');
  });
  it('rejects a by_country key that is not a 2-letter uppercase country code', async () => {
    expect(await problem({ ...GLOBAL, by_country: { nigeria: NG } })).toContain('invalid country "nigeria"');
  });
  it('rejects an unknown key inside a by_country entry', async () => {
    expect(await problem({ ...GLOBAL, by_country: { NG: { ...NG, foo: 1 } } })).toContain('unknown key "foo"');
  });
  it('rejects a by_country entry whose monthly tiers are incomplete', async () => {
    expect(await problem({ ...GLOBAL, by_country: { NG: { monthly_free_replies_by_tier: { free: 2 } } } }))
      .toContain('monthly_free_replies_by_tier must have exactly free, growth and business');
  });
  it('rejects a negative grace inside a by_country entry', async () => {
    expect(await problem({ ...GLOBAL, by_country: { NG: { reply_grace_per_month: -1 } } }))
      .toContain('reply_grace_per_month must be a whole number from 0 to 1000000');
  });
  it('rejects payment_step_exempt_daily_cap inside a by_country entry (it stays global-only)', async () => {
    // Enforcement reads payment_step_exempt_daily_cap only from the global settings, so a
    // per-country value would validate and silently do nothing. by_country must reject it.
    expect(await problem({ ...GLOBAL, by_country: { NG: { ...NG, payment_step_exempt_daily_cap: 5 } } }))
      .toContain('unknown key "payment_step_exempt_daily_cap"');
  });
});
