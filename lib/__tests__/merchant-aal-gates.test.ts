/**
 * #1175 F11, S9, S21 (D3 A): the merchant two-step gate.
 * - Before the start date nothing changes; from it, a user with a verified
 *   authenticator at aal1 is sent to the code step (dashboard pages) or gets
 *   403 two_step_required (/api). aal2, no factor, or no user: unaffected.
 * - Each gate refuses aal1 for that user: middleware (pages and API) and
 *   authenticateRequest.
 * - Catalog: every route under app/api is either gated by middleware or on the
 *   one exempt list; every exempt entry is a real route. A new route is gated
 *   unless it is added to the list on purpose.
 * - No signed-in user (webhooks, cron, WhatsApp): never blocked, on every route.
 * - Start date read (S21): absent → off; a date in the past → on; a read that
 *   fails keeps the last known value, and with none known the gate is on.
 * Real middleware, gate and platformSettings reader; Supabase clients mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const m = vi.hoisted(() => ({
  user: null as null | { id: string; factors?: Array<{ factor_type: string; status: string }> },
  aal: 'aal1' as string | null,
  aalThrows: false,
  setting: { data: null as null | { value: unknown }, error: null as null | { message: string } },
  settingReads: 0,
}));

vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({
    auth: {
      getUser: async () => ({ data: { user: m.user } }),
      getSession: async () => ({ data: { session: m.user ? { access_token: 'tok-1234567890abcdef' } : null } }),
      mfa: {
        getAuthenticatorAssuranceLevel: async () => {
          if (m.aalThrows) throw new Error('no session');
          return { data: m.aal ? { currentLevel: m.aal, nextLevel: 'aal2' } : null, error: null };
        },
      },
    },
    from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: null }) }) }) }),
  }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      if (table !== 'platform_settings') throw new Error(`unexpected table ${table}`);
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = () => q;
      q.maybeSingle = async () => { m.settingReads++; return m.setting; };
      q.in = async () => ({ data: [], error: null });
      return q;
    },
  }),
}));

const TOTP = [{ factor_type: 'totp', status: 'verified' }];
const PAST = '2026-11-01T12:00:00.000Z';
const FUTURE = '2099-01-01T12:00:00.000Z';
let ip = 0;
const req = (path: string, method = 'GET') =>
  new NextRequest(`https://www.waaiio.com${path}`, { method, headers: { 'x-forwarded-for': `10.0.${Math.floor(++ip / 250)}.${ip % 250}`, origin: 'https://www.waaiio.com' } });

beforeEach(async () => {
  vi.resetModules();
  m.user = { id: 'merchant-1', factors: TOTP };
  m.aal = 'aal1';
  m.aalThrows = false;
  m.setting = { data: { value: PAST }, error: null };
  m.settingReads = 0;
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon');
});
afterEach(() => { vi.unstubAllEnvs(); });

async function mw() { return (await import('@/middleware')).middleware; }

describe('middleware gate (S9)', () => {
  it('dashboard page: aal1 with an authenticator after the start date → the code step, keeping where they were going', async () => {
    const res = await (await mw())(req('/dashboard/bookings?tab=today'));
    expect(res.status).toBe(307);
    const to = new URL(res.headers.get('location')!);
    expect(to.pathname).toBe('/login/two-step');
    expect(to.searchParams.get('redirect')).toBe('/dashboard/bookings?tab=today');
  });

  it('API: aal1 with an authenticator → 403 two_step_required', async () => {
    const res = await (await mw())(req('/api/bookings/list'));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Two-step sign-in required', code: 'two_step_required' });
  });

  it('a session level that cannot be read counts as aal1 (fails closed)', async () => {
    m.aalThrows = true;
    expect((await (await mw())(req('/api/bookings/list'))).status).toBe(403);
  });

  it('unaffected: aal2, no authenticator, an unverified one, or no user', async () => {
    const run = await mw();
    m.aal = 'aal2';
    expect((await run(req('/dashboard'))).status).toBe(200);
    m.aal = 'aal1';
    m.user = { id: 'merchant-2', factors: [] };
    expect((await run(req('/dashboard'))).status).toBe(200);
    m.user = { id: 'merchant-3', factors: [{ factor_type: 'totp', status: 'unverified' }] };
    expect((await run(req('/api/bookings/list'))).status).toBe(200);
    m.user = null;
    expect((await run(req('/api/bookings/list'))).status).toBe(200);
  });

  it('before the start date, or with none set, there is no code step', async () => {
    m.setting = { data: { value: FUTURE }, error: null };
    expect((await (await mw())(req('/dashboard'))).status).toBe(200);
    vi.resetModules();
    m.setting = { data: null, error: null };
    expect((await (await mw())(req('/api/bookings/list'))).status).toBe(200);
  });

  it('the code step, lost-phone and confirm pages are never redirected', async () => {
    const run = await mw();
    for (const p of ['/login/two-step', '/login/lost-phone', '/two-step/confirm', '/login']) {
      expect((await run(req(p))).status).toBe(200);
    }
  });

  it('the start date is read only for a user who could need the code', async () => {
    m.user = { id: 'merchant-2', factors: [] };
    await (await mw())(req('/api/bookings/list'));
    expect(m.settingReads).toBe(0);
  });
});

describe('authenticateRequest gate (S9)', () => {
  it('refuses aal1 for a user with an authenticator; aal2 passes', async () => {
    const { authenticateRequest } = await import('@/lib/api-auth');
    const refused = await authenticateRequest(req('/api/x'));
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).status).toBe(403);
    expect(await (refused as Response).json()).toMatchObject({ code: 'two_step_required' });
    m.aal = 'aal2';
    const ok = await authenticateRequest(req('/api/x'));
    expect(ok).not.toBeInstanceOf(Response);
  });

  it('a user without an authenticator is unaffected', async () => {
    m.user = { id: 'merchant-2' };
    const { authenticateRequest } = await import('@/lib/api-auth');
    expect(await authenticateRequest(req('/api/x'))).not.toBeInstanceOf(Response);
  });
});

describe('start date read (S21)', () => {
  it('a failed read with none known → on; with a known value → that value', async () => {
    const ps = await import('@/lib/platformSettings');
    m.setting = { data: null, error: { message: 'db down' } };
    expect(await ps.isTwoStepRequiredNow()).toBe(true);

    ps.invalidateTwoStepCache();
    m.setting = { data: { value: FUTURE }, error: null };
    const t0 = Date.parse('2026-11-28T00:00:00Z');
    expect(await ps.isTwoStepRequiredNow(t0)).toBe(false);
    m.setting = { data: null, error: { message: 'db down' } };
    expect(await ps.isTwoStepRequiredNow(t0 + 60_000)).toBe(false); // last known: future date
  });

  it('a value that is not a date counts as on; an absent key is off', async () => {
    const ps = await import('@/lib/platformSettings');
    m.setting = { data: { value: { nope: true } }, error: null };
    expect(await ps.isTwoStepRequiredNow()).toBe(true);
    ps.invalidateTwoStepCache();
    m.setting = { data: null, error: null };
    expect(await ps.isTwoStepRequiredNow()).toBe(false);
  });
});

// ── Catalog ──

function apiRoutes(): string[] {
  const root = join(process.cwd(), 'app', 'api');
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name === 'route.ts' || name === 'route.tsx') {
        out.push('/api/' + relative(root, dir).split(sep).join('/'));
      }
    }
  };
  walk(root);
  return out.sort();
}
const sample = (route: string) => route.replace(/\[\.\.\.[^\]]+\]|\[[^\]]+\]/g, 'x').replace(/\/$/, '');

describe('catalog: every /api route is gated or on the exempt list', () => {
  it('every exempt entry is a real route, with a reason', async () => {
    const { TWO_STEP_EXEMPT_API_ROUTES } = await import('@/lib/auth/two-step-gate');
    const routes = new Set(apiRoutes());
    for (const [path, reason] of Object.entries(TWO_STEP_EXEMPT_API_ROUTES)) {
      expect(routes.has(path), `${path} is not a route`).toBe(true);
      expect(reason.length).toBeGreaterThan(5);
    }
  });

  it('with a gated user, each route answers 403 unless it is on the list; with no user, none is blocked', { timeout: 60_000 }, async () => {
    const { TWO_STEP_EXEMPT_API_ROUTES } = await import('@/lib/auth/two-step-gate');
    const run = await mw();
    const routes = apiRoutes();
    expect(routes.length).toBeGreaterThan(300);
    const wrong: string[] = [];
    for (const route of routes) {
      m.user = { id: 'merchant-1', factors: TOTP };
      const exempt = Object.prototype.hasOwnProperty.call(TWO_STEP_EXEMPT_API_ROUTES, route);
      const status = (await run(req(sample(route)))).status;
      if ((status === 403) === exempt) wrong.push(`${route} → ${status}${exempt ? ' (exempt)' : ''}`);
      m.user = null;
      const anon = await run(req(sample(route)));
      if (anon.status === 403) wrong.push(`${route} blocked with no user`);
    }
    expect(wrong).toEqual([]);
  });
});
