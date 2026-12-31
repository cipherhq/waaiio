/** #1665 S8 / #1666 S12: the QA-shop seed's guards and fixture rules, without a database. */
import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { applySeed, buildSeedPlan, ownerCredentialsFromEnv, qaId } from '../seed';
import { QA_SHOPS, QA_SHOP_IDS } from '../shops';

const env = Object.fromEntries((['KITCHEN', 'SALON', 'BOUTIQUE', 'LOUNGE']).flatMap(k => [
  [`QA_${k}_OWNER_EMAIL`, `qa-${k.toLowerCase()}@example.test`], [`QA_${k}_OWNER_PASSWORD`, 'synthetic-password-1']]));

describe('seed plan', () => {
  const plan = buildSeedPlan();
  it('covers exactly the four shared QA shops, with the agreed countries and plans', () => {
    expect(plan.map(p => [p.shop.name, p.shop.country, p.tier])).toEqual([
      ['QA Kitchen', 'NG', 'growth'], ['QA Salon', 'US', 'business'], ['QA Boutique', 'US', 'free'], ['QA Lounge', 'NG', 'business']]);
    expect(plan.map(p => p.shop.id)).toEqual([...QA_SHOP_IDS]);
  });
  it('uses only fictional phones in the conversation tester\u2019s slice +1 202 555 0100–0189', () => {
    const phones = plan.flatMap(p => [p.phone, ...p.rows.map(r => r.row.phone).filter(Boolean)]) as string[];
    expect(phones.length).toBeGreaterThan(0);
    for (const ph of phones) {
      const m = /^\+12025550(\d{3})$/.exec(ph);
      expect(m && Number(m[1]) >= 100 && Number(m[1]) <= 189, ph).toBe(true);
    }
  });
  it('gives every row a fixed id in the QA id space, never twice', () => {
    const ids = plan.flatMap(p => p.rows.map(r => String(r.row.id)));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^0a0a1666-[0-9a-f]{4}-4000-8000-[0-9a-f]{12}$/);
    expect(qaId(0, 0, 2)).toBe(QA_SHOPS.salon.id);
  });
  it('has the fixtures the robots need', () => {
    const rows = (key: string, table: string) => plan.find(p => p.shop.key === key)!.rows.filter(r => r.table === table).map(r => r.row);
    expect(rows('kitchen', 'delivery_zones').some(z => z.is_pickup)).toBe(true);
    expect(plan[0].metadata).toMatchObject({ web_shop_enabled: true });
    const dep = rows('salon', 'services').find(s => Number(s.deposit_amount) > 0)!;
    expect(Number(dep.deposit_amount)).toBeLessThanOrEqual(Number(dep.price));
    expect(dep.requires_staff).toBe(true);
    expect(Object.keys(plan[1].operatingHours)).toHaveLength(7);
    expect(rows('boutique', 'product_variants').filter(v => v.stock_quantity === 0)).toHaveLength(1);
    expect(rows('lounge', 'seating_resources').every(s => s.deposit_amount === 0)).toBe(true);
  });
  it('fakes no connected payment account and touches no money table beyond the seeded plans', () => {
    const tables = new Set(plan.flatMap(p => p.rows.map(r => r.table)));
    for (const t of ['payout_accounts', 'business_payment_credentials', 'payments', 'platform_fees', 'payouts']) expect(tables.has(t)).toBe(false);
    const src = readFileSync('scripts/qa-shops/seed.ts', 'utf8');
    expect(src).not.toMatch(/swap_payout_account|direct_split|stripe_account_id|connect_account_id/);
    expect(src).not.toMatch(/\.delete\(/);
  });
});

describe('owner logins from the environment', () => {
  it('reads one login per shop', () => {
    expect(Object.keys(ownerCredentialsFromEnv(env))).toEqual(['kitchen', 'salon', 'boutique', 'lounge']);
  });
  it('refuses a missing email, a weak password or a shared email, naming the variable and never the value', () => {
    for (const [k, v] of [['QA_SALON_OWNER_EMAIL', ''], ['QA_SALON_OWNER_PASSWORD', 'short'], ['QA_LOUNGE_OWNER_EMAIL', 'qa-kitchen@example.test']] as const) {
      let msg = '';
      try { ownerCredentialsFromEnv({ ...env, [k]: v }); } catch (e) { msg = (e as Error).message; }
      expect(msg).toMatch(k.endsWith('EMAIL') && v ? /own owner email/ : new RegExp(k));
      if (v) expect(msg).not.toContain(v);
    }
  });
});

describe('fail closed', () => {
  it('writes nothing when the staging designated channel is missing', async () => {
    const calls: string[] = [];
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'is', 'update', 'insert', 'upsert']) chain[m] = vi.fn((..._a: unknown[]) => { calls.push(m); return chain; });
    chain.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    const db = { from: vi.fn(() => chain), rpc: vi.fn(), auth: { admin: {} } } as unknown as SupabaseClient;
    const ensureOwner = vi.fn();
    await expect(applySeed(db, ensureOwner, ownerCredentialsFromEnv(env))).rejects.toThrow(/Nothing was written/);
    expect(ensureOwner).not.toHaveBeenCalled();
    expect(calls.filter(c => ['update', 'insert', 'upsert'].includes(c))).toEqual([]);
  });
  it('the command refuses production and any non-staging project before connecting, and a dry run writes nothing', () => {
    const run = (args: string[], extra: Record<string, string>) => {
      try {
        return { code: 0, out: execFileSync('npx', ['tsx', 'scripts/qa-shops/seed.ts', ...args], { encoding: 'utf8', env: { ...process.env, ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }) };
      } catch (e) { const x = e as { status: number; stdout: string; stderr: string }; return { code: x.status, out: x.stdout + x.stderr }; }
    };
    const dry = run([], { NEXT_PUBLIC_SUPABASE_URL: 'https://cxcmiqotkowhxinjbytg.supabase.co' });
    expect(dry.code).toBe(0);
    expect(dry.out).toContain('dry run (no writes');
    for (const u of ['https://cxcmiqotkowhxinjbytg.supabase.co', 'https://otherproject.supabase.co']) {
      const r = run(['--apply'], { NEXT_PUBLIC_SUPABASE_URL: u, SUPABASE_SERVICE_ROLE_KEY: 'not-a-real-key' });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/FAIL-CLOSED/);
    }
    for (const v of Object.values(env)) expect(dry.out).not.toContain(v);
  }, 120_000);
});
