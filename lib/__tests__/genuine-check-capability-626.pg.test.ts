/**
 * M626: capability_type gains 'genuine_check' (Waaiio Verify phase 1, requirements #1383 r7, S11).
 * Real PostgreSQL (the release oracle database, every migration applied). Runs against TEST_DATABASE_URL.
 * FAILS, never skips, without it.
 *
 *   label      'genuine_check' is in capability_type exactly once, after every label that existed before M626
 *   order      the labels before it keep their order (the file only appends)
 *   store      business_capabilities accepts the value (what a Waaiio admin switch-on will write later)
 *   re-run     the exact file again adds nothing and its self-check passes
 *   inert      no function, table, column, policy, trigger or grant changes on a re-run
 *   rollback   docs/ops rollback removes only rows holding the value; the label stays (PostgreSQL cannot drop it)
 */
import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required (real PostgreSQL); this test never skips');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/626_genuine_check_capability_type.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/626-genuine-check-capability-type-rollback.sql', 'utf8');

const pool = new pg.Pool({ connectionString: URL_DB, max: 4 });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;

const labels = async () => (await q(`SELECT enumlabel FROM pg_enum
  WHERE enumtypid = 'public.capability_type'::regtype ORDER BY enumsortorder`)).map(r => r.enumlabel as string);

/** Every label added before M626, in M008 order then migration order (008 CREATE TYPE, then each ADD VALUE file). */
const labelsBefore626 = (): string[] => {
  const fs = require('fs') as typeof import('fs');
  const dir = 'supabase/migrations';
  const out: string[] = [];
  const create = fs.readFileSync(`${dir}/008_capabilities.sql`, 'utf8').match(/CREATE TYPE capability_type AS ENUM\s*\(([\s\S]*?)\)/);
  for (const v of create?.[1].match(/'([^']+)'/g) ?? []) out.push(v.replace(/'/g, ''));
  for (const file of fs.readdirSync(dir).sort()) {
    if (!/^\d{3}_/.test(file) || Number(file.slice(0, 3)) >= 626) continue;
    for (const m of fs.readFileSync(`${dir}/${file}`, 'utf8').matchAll(/ALTER TYPE (?:public\.)?capability_type ADD VALUE[^']*'([^']+)'/g)) {
      if (!out.includes(m[1])) out.push(m[1]);
    }
  }
  return out;
};

const catalog = async () => (await q(`
  SELECT
    (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')) AS functions,
    (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')) AS relations,
    (SELECT count(*)::int FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
    (SELECT count(*)::int FROM pg_policy) AS policies,
    (SELECT count(*)::int FROM pg_trigger WHERE NOT tgisinternal) AS triggers,
    (SELECT md5(string_agg(c.oid::regclass::text || ':' || coalesce(c.relacl::text, ''), ',' ORDER BY c.oid::regclass::text))
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public') AS table_acls`))[0];

async function business() {
  const owner = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m626.test`]);
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
    VALUES ($1, 'Sample Mart', $2, $3, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, `m626-${id}`, owner]);
  return id;
}

afterAll(async () => { await pool.end(); });

describe('M626 capability_type label', () => {
  it('genuine_check is present exactly once and is the last label', async () => {
    const now = await labels();
    expect(now.filter(l => l === 'genuine_check')).toHaveLength(1);
    expect(now[now.length - 1]).toBe('genuine_check');
  });

  it('every label that existed before M626 keeps its order ahead of it', async () => {
    const now = await labels();
    const before = labelsBefore626();
    expect(before.length).toBeGreaterThan(20);
    expect(now.slice(0, now.length - 1)).toEqual(before);
  });

  it('business_capabilities can store the value', async () => {
    const b = await business();
    await q(`INSERT INTO public.business_capabilities (business_id, capability, is_enabled) VALUES ($1, 'genuine_check', false)`, [b]);
    expect((await q(`SELECT capability::text AS c, is_enabled FROM public.business_capabilities WHERE business_id = $1`, [b])))
      .toEqual([{ c: 'genuine_check', is_enabled: false }]);
  });
});

describe('M626 re-run and rollback', () => {
  it('the exact file again adds nothing, passes its self-check and changes no other catalog object', async () => {
    const labelsBefore = await labels();
    const catalogBefore = await catalog();
    await pool.query(MIGRATION);
    expect(await labels()).toEqual(labelsBefore);
    expect(await catalog()).toEqual(catalogBefore);
  });

  it('rollback removes only rows holding the value; the label stays and the file re-applies cleanly', async () => {
    const keep = await business();
    await q(`INSERT INTO public.business_capabilities (business_id, capability, is_enabled) VALUES ($1, 'scheduling', true)`, [keep]);
    const drop = await business();
    await q(`INSERT INTO public.business_capabilities (business_id, capability, is_enabled) VALUES ($1, 'genuine_check', true)`, [drop]);
    const labelsBefore = await labels();

    await pool.query(ROLLBACK);
    expect((await q(`SELECT count(*)::int AS n FROM public.business_capabilities WHERE capability::text = 'genuine_check'`))[0].n).toBe(0);
    expect((await q(`SELECT capability::text AS c FROM public.business_capabilities WHERE business_id = $1`, [keep]))).toEqual([{ c: 'scheduling' }]);
    expect(await labels()).toEqual(labelsBefore);

    await pool.query(MIGRATION);
    expect(await labels()).toEqual(labelsBefore);
  });
});
