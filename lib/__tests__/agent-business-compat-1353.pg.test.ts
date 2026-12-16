/**
 * #1353 compatibility A: actual handlers over real disposable PostgreSQL via
 * the existing test adapter. Auth SDK identity/cookies are controlled boundaries.
 * This is not hosted/PostgREST or future agent ACL/commission certification.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { createPgSupabase } from './helpers/pg-supabase';
import { LEGACY_BUSINESS_FIELDS } from '@/lib/supabase/business-projection';

const rootUrl = process.env.TEST_DATABASE_URL;
if (process.env.REQUIRE_PG_TESTS === 'true' && !rootUrl) throw new Error('Disposable PostgreSQL required for #1353 compatibility A');
const suite = rootUrl ? describe : describe.skip;
type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  user: { id: 'owner-a', email: 'owner@example.test' } as { id: string; email: string } | null,
  cookies: {} as Record<string, string>,
  userDb: null as unknown,
  serviceDb: null as unknown,
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => state.userDb }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => state.serviceDb }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { GET, PATCH } from '@/app/api/reseller/accounts/[id]/route';
import { POST as createAccount } from '@/app/api/reseller/accounts/route';
import { POST as setup } from '@/app/api/reseller/setup/route';
import { POST as exportAccount } from '@/app/api/account/export/route';
vi.mock('next/headers', () => ({ cookies: async () => ({
  get: (key: string) => state.cookies[key] ? { value: state.cookies[key] } : undefined,
  delete: (key: string) => { delete state.cookies[key]; },
}) }));
vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Error('Redirect: ' + url); } }));
vi.mock('@/lib/admin-auth', () => ({ verifyAdminRole: async () => true }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ DashboardProvider: () => null }));
vi.mock('@/components/dashboard/Sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/dashboard/ImpersonationBanner', () => ({ ImpersonationBanner: () => null }));
vi.mock('@/components/dashboard/AlertBanner', () => ({ AlertBanner: () => null }));
vi.mock('@/components/dashboard/TwoStepReminder', () => ({ TwoStepReminder: () => null }));
vi.mock('@/components/dashboard/FloatingHelp', () => ({ FloatingHelp: () => null }));
vi.mock('@/components/dashboard/Copilot', () => ({ Copilot: () => null }));
vi.mock('@/components/dashboard/NotificationBell', () => ({ NotificationBell: () => null }));
vi.mock('@/components/dashboard/IdleTimeout', () => ({ IdleTimeout: () => null }));

import DashboardLayout from '@/app/dashboard/layout';


/**
 * Columns deliberately kept OUT of the pre-agent projection because they are private
 * to the agent programme (#1353 step B: commission, attribution, payout details).
 *
 * This list is the classification hook that keeps the projection honest. Any column
 * added to public.businesses from now on lands in `legacyColumns()` below, so it must
 * be classified either as ordinary (add it to LEGACY_BUSINESS_FIELDS) or as private
 * (add it here). Until it is, the first assertion in this suite fails on purpose —
 * which is what stops an ordinary new column from being silently dropped from all
 * 15 reads that use the projection.
 */
const AGENT_PRIVATE_COLUMNS = new Set<string>([]);

const legacyColumns = () => {
  const baseline = JSON.parse(readFileSync('scripts/release-v3/lock-catalog-staging.json', 'utf8'));
  const prefix = 'column:public.businesses.';
  const columns = new Set<string>(Object.keys(baseline.objects).filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)));
  for (const file of readdirSync('supabase/catalog-deltas').filter(f => /^\d+_.*\.json$/.test(f)).sort((a,b) => Number(a.split('_')[0]) - Number(b.split('_')[0]))) {
    const delta = JSON.parse(readFileSync('supabase/catalog-deltas/' + file, 'utf8'));
    for (const change of delta.changes) {
      if (!change.identity.startsWith(prefix)) continue;
      const column = change.identity.slice(prefix.length);
      if (change.operation === 'remove' || change.operation === 'drop') columns.delete(column);
      else columns.add(column);
    }
  }
  for (const column of AGENT_PRIVATE_COLUMNS) columns.delete(column);
  return [...columns].sort();
};
const ident = (s: string) => {
  if (!/^[a-z_][a-z_0-9]*$/.test(s)) throw new Error('Unexpected fixture identifier');
  return '"' + s + '"';
};
const params = (id = 'business-a') => ({ params: Promise.resolve({ id }) });
const request = (path: string, body: unknown, method = 'POST') => new NextRequest('https://fixture.example.test' + path, {
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const assertLegacyOnly = (business: Row) => {
  expect(Object.keys(business).sort()).toEqual(legacyColumns());
  expect(business).not.toHaveProperty('agent_id');
  expect(business).not.toHaveProperty('agent_commission');
  expect(business).not.toHaveProperty('future_private_field');
};

suite('#1353 compatibility A: legacy business selection and returning', () => {
  let control: pg.Client;
  let pool: pg.Pool;
  let created = false;
  const database = 'agent_compat_' + randomUUID().replaceAll('-', '');
  const userCalls: string[] = [];
  const serviceCalls: string[] = [];
  const query = (sql: string, args: unknown[] = []) => pool.query(sql, args);

  beforeAll(async () => {
    const url = new URL(rootUrl!);
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) throw new Error('Disposable loopback PostgreSQL only');
    control = new pg.Client({ connectionString: rootUrl });
    // node-postgres escalates an async socket error to an UNCAUGHT exception when no
    // 'error' listener is attached. This suite's own DROP DATABASE ... WITH (FORCE) in
    // afterAll terminates any backend still attached to the disposable database, so a
    // socket still live when it runs is killed by the server (FATAL 57P01,
    // "terminating connection due to administrator command") after every assertion has
    // already passed — which failed the job on cleanup alone under the parallel
    // runner's load, reporting "Tests 12 passed (12)" and "Errors 2 errors" together.
    // Swallow it, as lib/__tests__/property-stay-no-overlap-522.pg.test.ts:61 does.
    // Real query failures still reject at their await.
    control.on('error', () => {});
    await control.connect();
    await control.query("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF; END $$");
    await control.query('CREATE DATABASE ' + database);
    created = true;
    url.pathname = '/' + database;
    pool = new pg.Pool({ connectionString: url.toString() });
    pool.on('error', () => {});
    // Independent catalog-derived names, not the projection under test. Types
    // here are deliberately a small handler fixture, not a migration replay.
    await query('CREATE TABLE public.businesses (' + legacyColumns().map(c =>
      ident(c) + (c === 'id' ? ' text PRIMARY KEY DEFAULT gen_random_uuid()::text' : ' text')
    ).join(',') + ')');
    await query(`
      CREATE TABLE public.resellers (id text PRIMARY KEY, user_id text, status text, max_sub_accounts integer, invite_token text,
        company_name text, branding jsonb, onboarded_at timestamptz);
      CREATE TABLE public.export_rate_limits(user_id text PRIMARY KEY,last_export_at timestamptz);
      CREATE TABLE public.profiles(id text PRIMARY KEY);
      CREATE TABLE public.business_capabilities(business_id text,capability text,is_enabled boolean,sort_order integer);
      CREATE TABLE public.capability_overrides(business_id text,capability text);
      CREATE TABLE public.admin_impersonation_tokens(id text,admin_id text,business_id text,used_at timestamptz,expires_at timestamptz,created_at timestamptz);

      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO service_role;
    `);
    for (const table of ['bookings','orders','payments','invoices','customers','services','products','bot_sessions','customer_subscriptions']) {
      await query('CREATE TABLE public.' + ident(table) + '(id text,business_id text,phone text,flow_type text,current_step text,is_active boolean,created_at timestamptz,updated_at timestamptz)');
      await query('GRANT SELECT ON public.' + ident(table) + ' TO service_role');
    }
    const userDb = createPgSupabase(pool, userCalls);
    state.userDb = { ...userDb, auth: { getUser: async () => ({ data: { user: state.user } }) } };
    state.serviceDb = createPgSupabase(pool, serviceCalls);
  }, 30000);

  afterAll(async () => {
    // Best-effort teardown: the disposable database is this file's own, and the runner
    // drops the parent database afterwards regardless. Never let cleanup turn a passing
    // suite into a failed job, and always close `control` even if the drop throws.
    try { await pool?.end(); } catch { /* socket may already be gone */ }
    try {
      if (created) await control.query('DROP DATABASE IF EXISTS ' + database + ' WITH (FORCE)');
    } catch { /* the runner reclaims it with the parent database */ }
    finally { try { await control?.end(); } catch { /* already closed */ } }
  });

  beforeEach(async () => {
    state.user = { id: 'owner-a', email: 'owner@example.test' };
    state.cookies = {};
    userCalls.length = 0; serviceCalls.length = 0;
    await query('ALTER TABLE public.businesses DROP COLUMN IF EXISTS agent_id, DROP COLUMN IF EXISTS agent_commission, DROP COLUMN IF EXISTS future_private_field');
    await query('TRUNCATE public.businesses, public.resellers, public.export_rate_limits, public.business_capabilities, public.capability_overrides, public.admin_impersonation_tokens');
    await query("INSERT INTO public.resellers(id,user_id,status,max_sub_accounts,invite_token) VALUES('reseller-a','owner-a','active',5,'invite-a'),('reseller-b','owner-b','active',5,'invite-b')");
    await query("INSERT INTO public.businesses(id,owner_id,reseller_id,name,status,slug,country_code,subscription_tier) VALUES('business-a','owner-a','reseller-a','Legacy A','active','legacy-a','NG','free'),('business-b','owner-b','reseller-b','Legacy B','active','legacy-b','US','free')");
    await query("UPDATE public.businesses SET category='shop', flow_type='ordering'");
  });

  it('matches all final pre-agent catalog columns and works against the old schema', async () => {
    // Derived from the committed catalog, not hardcoded: a column added to
    // public.businesses by any later delta fails here until it is classified as
    // ordinary (LEGACY_BUSINESS_FIELDS) or private (AGENT_PRIVATE_COLUMNS).
    const fields = LEGACY_BUSINESS_FIELDS.split(',');
    expect(new Set(fields).size).toBe(fields.length);
    expect([...fields].sort()).toEqual(legacyColumns());
    const response = await GET(new NextRequest('https://fixture.example.test'), params());
    expect(response.status).toBe(200);
    const { business } = await response.json();
    assertLegacyOnly(business);
    expect(business).toMatchObject({ id: 'business-a', name: 'Legacy A', subscription_tier: 'free' });
  });

  it('GET does not acquire newly added private fields', async () => {
    await query("ALTER TABLE public.businesses ADD COLUMN agent_id text DEFAULT 'opaque-agent', ADD COLUMN agent_commission text DEFAULT 'private-money', ADD COLUMN future_private_field text DEFAULT 'private-future'");
    const response = await GET(new NextRequest('https://fixture.example.test'), params());
    expect(response.status).toBe(200);
    assertLegacyOnly((await response.json()).business);
  });

  it('ordinary-field PATCH preserves user-client writes and selected legacy returning', async () => {
    await query("ALTER TABLE public.businesses ADD COLUMN agent_id text DEFAULT 'opaque-agent'");
    const response = await PATCH(request('/account', { name: 'Updated', agent_id: 'injected' }, 'PATCH'), params());
    expect(response.status).toBe(200);
    const { business } = await response.json();
    assertLegacyOnly(business);
    expect(business.name).toBe('Updated');
    expect(userCalls).toContain('update:businesses');
    expect(serviceCalls).not.toContain('update:businesses');
    expect((await query("SELECT agent_id FROM public.businesses WHERE id='business-a'")).rows[0].agent_id).toBe('opaque-agent');
  });

  it('status PATCH preserves the scoped service write and private-field exclusion', async () => {
    await query("ALTER TABLE public.businesses ADD COLUMN agent_id text DEFAULT 'opaque-agent'");
    const response = await PATCH(request('/account', { status: 'suspended' }, 'PATCH'), params());
    expect(response.status).toBe(200);
    const { business } = await response.json();
    assertLegacyOnly(business);
    expect(business.status).toBe('suspended');
    expect(serviceCalls).toEqual(['update:businesses']);
    expect((await query("SELECT status FROM public.businesses WHERE id='business-b'")).rows[0].status).toBe('active');
  });

  it('denies another reseller business before any service write', async () => {
    expect((await PATCH(request('/account', { status: 'suspended' }, 'PATCH'), params('business-b'))).status).toBe(404);
    expect(serviceCalls).toEqual([]);
  });

  it('denies unauthenticated reads before touching the database', async () => {
    state.user = null;
    expect((await GET(new NextRequest('https://fixture.example.test'), params())).status).toBe(401);
    expect(userCalls).toEqual([]);
    expect(serviceCalls).toEqual([]);
  });

  it('create-account returns old fields on both schemas with server-bound ownership', async () => {
    await query("ALTER TABLE public.businesses ADD COLUMN agent_id text DEFAULT 'opaque-agent'");
    const response = await createAccount(request('/create', { name: 'New Shop', category: 'shop', email: 'new@example.test', country_code: 'NG', owner_id: 'owner-b', reseller_id: 'reseller-b', agent_id: 'injected' }));
    expect(response.status).toBe(201);
    const { business } = await response.json();
    assertLegacyOnly(business);
    expect(business).toMatchObject({ owner_id: 'owner-a', reseller_id: 'reseller-a', status: 'active', subscription_tier: 'free' });
    expect((await query('SELECT agent_id FROM public.businesses WHERE id=$1', [business.id])).rows[0].agent_id).toBe('opaque-agent');
  });

  it('setup returning preserves the first account and consumed invite', async () => {
    await query("ALTER TABLE public.businesses ADD COLUMN future_private_field text DEFAULT 'private-future'");
    const response = await setup(request('/setup', { token: 'invite-a', company_name: 'Agency', first_account: { name: 'First Shop', category: 'shop', email: 'first@example.test', country_code: 'NG' } }));
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.success).toBe(true);
    assertLegacyOnly(data.business);
    expect(data.business).toMatchObject({ name: 'First Shop', owner_id: 'owner-a', reseller_id: 'reseller-a' });
    expect((await query("SELECT invite_token FROM public.resellers WHERE id='reseller-a'")).rows[0].invite_token).toBe(null);
  });

  it('normal dashboard preserves derived arrays and excludes future private fields', async () => {
    await query("ALTER TABLE public.businesses ADD COLUMN agent_id text DEFAULT 'opaque-agent'");
    const tree = await DashboardLayout({ children: null });
    const business = tree.props.business;
    expect(business.id).toBe('business-a');
    expect(business).not.toHaveProperty('agent_id');
    expect(Array.isArray(business.selectedCapabilities)).toBe(true);
    expect(Array.isArray(business.pausedCapabilities)).toBe(true);
    expect(Array.isArray(business.disabledCapabilities)).toBe(true);
    expect(tree.props.allBusinesses).toEqual([{ id: 'business-a', name: 'Legacy A', category: 'shop', logo_url: null }]);
  });

  it('impersonation dashboard keeps its existing omitted derived collections', async () => {
    await query("ALTER TABLE public.businesses ADD COLUMN future_private_field text DEFAULT 'private-future'");
    state.cookies = { impersonate_business_id: 'business-b', impersonate_admin_id: 'admin-a' };
    await query("INSERT INTO public.admin_impersonation_tokens VALUES('token','admin-a','business-b',now(),now()+interval '1 hour',now())");
    const tree = await DashboardLayout({ children: null });
    const business = tree.props.business;
    expect(tree.props.isImpersonating).toBe(true);
    expect(business.id).toBe('business-b');
    expect(business).not.toHaveProperty('future_private_field');
    expect(business).not.toHaveProperty('selectedCapabilities');
    expect(business).not.toHaveProperty('pausedCapabilities');
    expect(business).not.toHaveProperty('disabledCapabilities');
    expect(Array.isArray(business.capabilities)).toBe(true);
    expect(Array.isArray(business.capabilityOverrides)).toBe(true);
  });

  it('JSON export includes only owned legacy business fields', async () => {
    await query("ALTER TABLE public.businesses ADD COLUMN agent_id text DEFAULT 'opaque-agent'");
    const response = await exportAccount(request('/export?format=json', {}));
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.businesses).toHaveLength(1);
    assertLegacyOnly(data.businesses[0]);
    expect(data.businesses[0].id).toBe('business-a');
    expect((await query("SELECT count(*)::int AS n FROM public.export_rate_limits WHERE user_id='owner-a'")).rows[0].n).toBe(1);
  });

  it('CSV export keeps old headers and values without new fields or other-business data', async () => {
    await query("ALTER TABLE public.businesses ADD COLUMN future_private_field text DEFAULT 'private-future'");
    const response = await exportAccount(request('/export?format=csv', {}));
    expect(response.status).toBe(200);
    const csv = await response.text();
    expect(csv).toContain('Legacy A');
    expect(csv).not.toContain('Legacy B');
    expect(csv).not.toContain('future_private_field');
    expect(csv).not.toContain('private-future');
    expect(csv.split('\n')[0].split(',').sort()).toEqual(legacyColumns());
  });
});
