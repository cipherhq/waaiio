/**
 * M687 per-country plan features — real PostgreSQL tests (Nigeria pricing build, S10).
 *
 * Proves the SQL side of the per-country `plan_features` commercial-config key against a database
 * with every migration applied plus M687:
 *   - the validator accepts a valid block, rejects unknown keys, bad tiers, bad country codes, and
 *     refuses to move an admin-managed capability (genuine_check);
 *   - the resolver returns the per-country value, else the global default, else NULL (= built-in);
 *   - the config save path persists `plan_features`, validates it, and an unrelated commercial
 *     save does NOT drop it (the allowlist carries it);
 *   - a second country's value does not affect the first.
 *
 * M687 changes no stored config on apply; these tests set values explicitly to exercise the path.
 *
 * This suite FAILS, never skips, without a database.
 *
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_m687_test \
 *     npx vitest run lib/__tests__/country-plan-settings-db.test.ts
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M687 per-country plan-feature tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(dbUrl).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/687_plan_features_per_country.sql', 'utf8');
pg.types.setTypeParser(20, Number);
let pool: pg.Pool;
type Row = Record<string, unknown>;

async function q<T = Row>(text: string, values: unknown[] = []): Promise<T[]> {
  return (await pool.query(text, values)).rows as T[];
}
/** The validator's text result (NULL = valid). */
async function problem(value: unknown): Promise<string | null> {
  const [r] = await q<{ p: string | null }>(`SELECT private.plan_features_problem($1::jsonb) AS p`, [JSON.stringify(value)]);
  return r.p;
}
/** The resolver: the tier override for a capability in a country, or NULL. */
async function resolve(snapshot: unknown, capability: string, country: string | null): Promise<string | null> {
  const [r] = await q<{ t: string | null }>(
    `SELECT private.plan_feature_tier_for_country($1::jsonb, $2, $3) AS t`, [JSON.stringify(snapshot), capability, country]);
  return r.t;
}
/** Save a commercial config key through the authoritative impl; returns the new version id. */
async function save(actor: string, key: string, value: unknown): Promise<string> {
  const [r] = await q<{ v: string }>(
    `SELECT public._save_commercial_config_impl($1, $2, $3::jsonb, 'm687 test', NULL) AS v`, [actor, key, JSON.stringify(value)]);
  return r.v;
}
async function saveError(actor: string, key: string, value: unknown): Promise<string> {
  try { await save(actor, key, value); return ''; } catch (e) { return (e as Error).message; }
}
async function snapshotOf(versionId: string): Promise<Row> {
  const [r] = await q<{ s: Row }>(`SELECT config_snapshot AS s FROM platform_config_versions WHERE id = $1`, [versionId]);
  return r.s;
}

const ADMIN = '00000000-0000-0000-0000-0000006870ac';
const NG_THEN_US = { default: { feedback: 'growth', poll: 'growth' }, by_country: { NG: { feedback: 'business' } } };

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: dbUrl, max: 8 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'm687@test.example', '{"role":"admin"}')
    ON CONFLICT (id) DO NOTHING`, [ADMIN]);
  await q(`INSERT INTO profiles (id) VALUES ($1) ON CONFLICT (id) DO NOTHING`, [ADMIN]);
}, 120000);
afterAll(async () => { await pool?.end(); });

describe('M687 plan_features validator', () => {
  it('accepts a valid default + by_country block', async () => {
    expect(await problem(NG_THEN_US)).toBeNull();
  });
  it('accepts an empty object (no overrides)', async () => {
    expect(await problem({})).toBeNull();
  });
  it('rejects an unknown top-level key', async () => {
    expect(await problem({ foo: 1 })).toContain('unknown key "foo"');
  });
  it('rejects moving an admin-managed capability (default)', async () => {
    expect(await problem({ default: { genuine_check: 'growth' } }))
      .toContain('feature "genuine_check" is admin-managed and cannot be moved');
  });
  it('rejects moving an admin-managed capability (by_country)', async () => {
    expect(await problem({ by_country: { NG: { genuine_check: 'growth' } } }))
      .toContain('by_country[NG]: feature "genuine_check" is admin-managed and cannot be moved');
  });
  it('rejects an unknown tier value', async () => {
    expect(await problem({ default: { feedback: 'enterprise' } }))
      .toContain('feature "feedback" must be one of free, growth, business');
  });
  it('rejects a bad country code', async () => {
    expect(await problem({ by_country: { nigeria: { feedback: 'growth' } } }))
      .toContain('by_country: invalid country "nigeria"');
  });
  it('rejects a non-object', async () => {
    expect(await problem(5)).toContain('plan_features must be an object');
  });
});

describe('M687 plan_feature_tier_for_country resolver', () => {
  const snap = { plan_features: NG_THEN_US };
  it('uses the per-country value when set (NG feedback = business)', async () => {
    expect(await resolve(snap, 'feedback', 'NG')).toBe('business');
  });
  it('falls back to the global default for a country with no entry (US feedback = growth)', async () => {
    expect(await resolve(snap, 'feedback', 'US')).toBe('growth');
  });
  it('returns NULL (built-in default) when neither per-country nor global set the capability', async () => {
    expect(await resolve(snap, 'broadcast', 'NG')).toBeNull();
  });
  it('returns NULL when there is no plan_features config at all', async () => {
    expect(await resolve({}, 'feedback', 'NG')).toBeNull();
  });
});

describe('M687 config save path', () => {
  it('persists a valid plan_features value into the snapshot', async () => {
    const snap = await snapshotOf(await save(ADMIN, 'plan_features', NG_THEN_US));
    expect(snap.plan_features).toMatchObject(NG_THEN_US);
    expect(await resolve(snap, 'feedback', 'NG')).toBe('business');
  });
  it('refuses to save a value that moves an admin-managed capability', async () => {
    expect(await saveError(ADMIN, 'plan_features', { default: { genuine_check: 'growth' } }))
      .toContain('genuine_check');
  });
  it('does not drop plan_features when an unrelated commercial key is saved', async () => {
    await save(ADMIN, 'plan_features', { default: { poll: 'growth' } });
    const snap = await snapshotOf(await save(ADMIN, 'trial_days', 21));
    expect(snap.plan_features).toMatchObject({ default: { poll: 'growth' } });
  });
  it('sets a second country without affecting the first', async () => {
    const snap = await snapshotOf(await save(ADMIN, 'plan_features',
      { by_country: { NG: { feedback: 'business' }, GH: { poll: 'growth' } } }));
    expect(await resolve(snap, 'feedback', 'NG')).toBe('business');
    expect(await resolve(snap, 'poll', 'GH')).toBe('growth');
    expect(await resolve(snap, 'poll', 'NG')).toBeNull();
  });
});
