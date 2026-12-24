/**
 * #1175 S21, W12 (§3.1 step 11): the two-step rollout job and its admin route.
 * - Sends W12 once, by email and WhatsApp, to every merchant (business owner,
 *   not a Waaiio admin) with a verified authenticator; then sets the start
 *   date (12:00 UTC, 7 days later). Running it again tells nobody twice and
 *   keeps the date. A merchant nobody could reach is not recorded (retried).
 * - The route: admin role only, a step-up bound to the operation, audit first;
 *   clear removes the start date. The generic settings route refuses the key.
 * Real job and routes; the service client is an in-memory fake; senders,
 * step-up, admin auth and audit writer are mocked (the audit writer stores
 * rows in the fake, as the real one does).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { wrap } from '@/lib/email/templates';

type Row = Record<string, any>;
const m = vi.hoisted(() => ({
  tables: { platform_settings: [] as Row[], admin_audit_logs: [] as Row[], businesses: [] as Row[] },
  users: [] as Row[],
  admin: { userId: 'admin-1', role: 'admin', sessionId: 's1' } as null | Row,
  requireAdmin: vi.fn(),
  consume: vi.fn(async () => true),
  sendEmail: vi.fn(async () => ({ success: true })),
  sendTemplate: vi.fn(async (_phone: string, ..._rest: unknown[]) => true),
  auditFails: false,
}));

function query(table: keyof typeof m.tables) {
  const filters: Array<(r: Row) => boolean> = [];
  const q: any = {
    select: () => q,
    eq: (col: string, val: unknown) => { filters.push(r => r[col] === val); return q; },
    order: () => q,
    maybeSingle: async () => ({ data: m.tables[table].find(r => filters.every(f => f(r))) ?? null, error: null }),
    // Like PostgREST: at most 1,000 rows per request; .range() picks a page.
    range: (from: number, to: number) => ({
      then: (res: (v: unknown) => void) => res({ data: m.tables[table].filter(r => filters.every(f => f(r))).slice(from, Math.min(to + 1, from + 1000)), error: null }),
    }),
    then: (res: (v: unknown) => void) => res({ data: m.tables[table].filter(r => filters.every(f => f(r))).slice(0, 1000), error: null }),
    upsert: async (row: Row) => {
      const i = m.tables[table].findIndex(r => r.key === row.key);
      if (i >= 0) m.tables[table][i] = row; else m.tables[table].push(row);
      return { error: null };
    },
    delete: () => ({ eq: async (col: string, val: unknown) => { m.tables[table] = m.tables[table].filter(r => r[col] !== val); return { error: null }; } }),
  };
  return q;
}
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (t: keyof typeof m.tables) => query(t),
    auth: {
      admin: {
        // Like Supabase: the admin user list carries no factors; a single-user read does.
        listUsers: async () => ({ data: { users: m.users.map(({ factors: _f, ...u }) => u) }, error: null }),
        getUserById: async (id: string) => ({ data: { user: m.users.find(u => u.id === id) ?? null }, error: null }),
      },
    },
  }),
}));
vi.mock('@/lib/admin-audit', () => ({
  logAdminAudit: vi.fn(async (e: Row) => {
    if (m.auditFails) return { error: 'db down' };
    m.tables.admin_audit_logs.push({ action: e.action, entity_id: e.entityId, details: e.details });
    return {};
  }),
}));
vi.mock('@/lib/admin-auth', async (orig) => ({
  isPlatformAdminRole: (await orig<typeof import('@/lib/admin-auth')>()).isPlatformAdminRole,
  requirePlatformAdmin: m.requireAdmin,
}));
vi.mock('@/lib/admin-step-up', () => { class StepUpError extends Error {} return { consumeStepUp: m.consume, StepUpError }; });
vi.mock('@/lib/email/client', () => ({ sendEmail: m.sendEmail }));
vi.mock('@/lib/auth/platform-whatsapp', () => ({ sendPlatformTemplate: m.sendTemplate }));
vi.mock('@/lib/logger', () => { const c = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }; return { logger: { ...c, withContext: () => c } }; });

const TOTP = [{ factor_type: 'totp', status: 'verified' }];
const user = (id: string, over: Row = {}) => ({
  id, email: `${id}@example.com`, email_confirmed_at: '2026-01-01T00:00:00Z', phone: '', phone_confirmed_at: null,
  factors: TOTP, app_metadata: {}, ...over,
});
const post = (body: unknown) => new NextRequest('http://localhost/api/admin/two-step-rollout', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
async function route() { return import('@/app/api/admin/two-step-rollout/route'); }
const noticeRows = () => m.tables.admin_audit_logs.filter(r => r.action === 'two_step_notice_sent');

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  m.tables = {
    platform_settings: [],
    admin_audit_logs: [],
    businesses: [
      { owner_id: 'm1', phone: '+234 801 111 0001', created_at: '2026-01-01' },
      { owner_id: 'm1', phone: '+234 801 999 9999', created_at: '2026-06-01' },
      { owner_id: 'm2', phone: '+44 7700 900002', created_at: '2026-01-02' },
      { owner_id: 'adm', phone: '+1 555 000 0003', created_at: '2026-01-03' },
      { owner_id: 'm4', phone: '+1 555 000 0004', created_at: '2026-01-04' },
    ],
  };
  m.users = [
    user('m1'),
    user('m2', { email: '2347000000002@phone.waaiio.com', phone: '447700900002', phone_confirmed_at: '2026-01-01' }),
    user('adm', { app_metadata: { role: 'support' } }),
    user('m4', { factors: [] }),
    user('nobiz'),
  ];
  m.admin = { userId: 'admin-1', role: 'admin', sessionId: 's1' };
  m.requireAdmin.mockImplementation(async () => m.admin);
  m.consume.mockImplementation(async () => true);
  m.sendEmail.mockImplementation(async () => ({ success: true }));
  m.sendTemplate.mockImplementation(async () => true);
  m.auditFails = false;
});

describe('rollout job (S21, W12)', () => {
  it('tells each enrolled merchant once, by email and WhatsApp, then sets the start date 7 days later at 12:00 UTC', async () => {
    const { runRollout } = await import('@/lib/auth/two-step-rollout');
    const result = await runRollout((await import('@/lib/supabase/service')).createServiceClient() as any, 'admin-1', new Date('2026-11-28T20:00:00Z'));
    expect(result).toEqual({ startDate: '2026-12-05T12:00:00.000Z', notified: 2, alreadyNotified: 0, failed: 0, unrecorded: 0, unreadable: 0 });
    const w12 = "From 5 December 2026, Waaiio will ask for the code from your authenticator app when you sign in. Keep your authenticator phone handy. Lost it? Tap 'Lost your phone?' on the sign-in page.";
    expect(m.sendEmail).toHaveBeenCalledTimes(1);
    expect(m.sendEmail).toHaveBeenCalledWith({ to: 'm1@example.com', subject: 'Two-step sign-in is coming to your Waaiio account', html: wrap(`<p>${w12}</p>`) }); // E2: the shared layout, same approved words
    // m1: earliest business phone; m2: its own confirmed phone, no email (placeholder).
    expect(m.sendTemplate.mock.calls).toEqual([
      ['+2348011110001', 'waaiio_two_step_notice', ['5 December 2026'], 'two-step-rollout'],
      ['+447700900002', 'waaiio_two_step_notice', ['5 December 2026'], 'two-step-rollout'],
    ]);
    // Not told: a Waaiio admin, a merchant without an authenticator, an account with no business.
    expect(noticeRows().map(r => r.entity_id)).toEqual(['m1', 'm2']);
    expect(noticeRows()[0].details).toEqual({ start_date: '2026-12-05T12:00:00.000Z', email: true, whatsapp: true });
    expect(m.tables.platform_settings).toEqual([expect.objectContaining({ key: 'two_step_start_date', value: '2026-12-05T12:00:00.000Z', updated_by: 'admin-1' })]);
  });

  it('running it again tells nobody twice and keeps the date; a merchant enrolled later is told the same date', async () => {
    const { runRollout } = await import('@/lib/auth/two-step-rollout');
    const svc = (await import('@/lib/supabase/service')).createServiceClient() as any;
    await runRollout(svc, 'admin-1', new Date('2026-11-28T09:00:00Z'));
    vi.clearAllMocks();
    m.users.push(user('m5'));
    m.tables.businesses.push({ owner_id: 'm5', phone: '+1 555 000 0005', created_at: '2026-02-01' });
    const again = await runRollout(svc, 'admin-1', new Date('2026-11-30T09:00:00Z'));
    expect(again).toEqual({ startDate: '2026-12-05T12:00:00.000Z', notified: 1, alreadyNotified: 2, failed: 0, unrecorded: 0, unreadable: 0 });
    expect(m.sendTemplate).toHaveBeenCalledTimes(1);
    expect(m.sendTemplate).toHaveBeenCalledWith('+15550000005', 'waaiio_two_step_notice', ['5 December 2026'], 'two-step-rollout');
  });

  it('a merchant nobody could reach is counted as failed and not recorded, so the next run tries again', async () => {
    const { runRollout } = await import('@/lib/auth/two-step-rollout');
    const svc = (await import('@/lib/supabase/service')).createServiceClient() as any;
    m.sendTemplate.mockImplementationOnce(async () => { throw new Error('send gate'); });
    m.sendEmail.mockResolvedValueOnce({ success: false });
    expect(await runRollout(svc, 'admin-1', new Date('2026-11-28T09:00:00Z'))).toMatchObject({ notified: 1, failed: 1 });
    expect(noticeRows().map(r => r.entity_id)).toEqual(['m2']);
    expect(await runRollout(svc, 'admin-1', new Date('2026-11-29T09:00:00Z'))).toMatchObject({ notified: 1, alreadyNotified: 1, failed: 0, startDate: '2026-12-05T12:00:00.000Z' });
  });

  it('nobody reachable: the start date is not set (no code step without the notice); the route says so', async () => {
    const { runRollout, RolloutNobodyReached } = await import('@/lib/auth/two-step-rollout');
    const svc = (await import('@/lib/supabase/service')).createServiceClient() as any;
    m.users = [user('m1')];
    m.sendEmail.mockResolvedValue({ success: false });
    m.sendTemplate.mockRejectedValue(new Error('send gate'));
    await expect(runRollout(svc, 'admin-1', new Date('2026-11-28T09:00:00Z'))).rejects.toBeInstanceOf(RolloutNobodyReached);
    expect(noticeRows()).toEqual([]);
    expect(m.tables.platform_settings).toEqual([]);
    const res = await (await route()).POST(post({ action: 'start', stepUpId: 's' }));
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('No merchant could be reached, so the start date was not set. Check the email and WhatsApp settings, then try again.');
    expect(m.tables.platform_settings).toEqual([]);
    m.sendEmail.mockResolvedValue({ success: true });
  });

  it('reads every page: more than 1,000 businesses and notice records', async () => {
    const { runRollout } = await import('@/lib/auth/two-step-rollout');
    const svc = (await import('@/lib/supabase/service')).createServiceClient() as any;
    for (let i = 0; i < 1200; i++) m.tables.businesses.push({ id: `pad-${String(i).padStart(4, '0')}`, owner_id: `pad-owner-${i}`, phone: '+1 555 111 0000', created_at: '2025-06-01' });
    m.tables.businesses.push({ id: 'zz-last', owner_id: 'late', phone: '+1 555 000 0099', created_at: '2026-12-01' });
    m.users.push(user('late'));
    for (let i = 0; i < 1100; i++) m.tables.admin_audit_logs.push({ id: `a-${String(i).padStart(4, '0')}`, action: 'two_step_notice_sent', entity_id: `other-${i}`, details: { start_date: '2026-12-05T12:00:00.000Z' } });
    m.tables.admin_audit_logs.push({ id: 'zz-m1', action: 'two_step_notice_sent', entity_id: 'm1', details: { start_date: '2026-12-05T12:00:00.000Z' } });
    m.tables.platform_settings.push({ key: 'two_step_start_date', value: '2026-12-05T12:00:00.000Z' });
    const result = await runRollout(svc, 'admin-1', new Date('2026-11-29T09:00:00Z'));
    // m1 (record on page 2) is not told twice; 'late' (business on page 2) is told.
    expect(result).toMatchObject({ notified: 2, alreadyNotified: 1, unreadable: 1200 });
    expect(m.sendTemplate.mock.calls.map(c => c[0])).toEqual(['+447700900002', '+15550000099']);
  });

  it('an owner whose account cannot be read is counted and does not stop the run', async () => {
    const { runRollout } = await import('@/lib/auth/two-step-rollout');
    const svc = (await import('@/lib/supabase/service')).createServiceClient() as any;
    m.tables.businesses.push({ id: 'gone', owner_id: 'deleted-owner', phone: '+1 555 000 0007', created_at: '2026-03-01' });
    expect(await runRollout(svc, 'admin-1', new Date('2026-11-28T09:00:00Z'))).toMatchObject({ notified: 2, unreadable: 1 });
  });

  it('a notice sent but not recorded is reported (a rerun would tell that merchant again)', async () => {
    const { runRollout } = await import('@/lib/auth/two-step-rollout');
    const svc = (await import('@/lib/supabase/service')).createServiceClient() as any;
    m.auditFails = true;
    expect(await runRollout(svc, 'admin-1', new Date('2026-11-28T09:00:00Z'))).toMatchObject({ notified: 2, unrecorded: 2 });
  });
});

describe('rollout route', () => {
  it('admin role only; a step-up is required and bound to the operation; audit before the change', async () => {
    const r = await route();
    m.admin = null;
    expect((await r.POST(post({ action: 'start', stepUpId: 's' }))).status).toBe(403);
    m.admin = { userId: 'admin-1', role: 'admin', sessionId: 's1' };
    expect((await r.POST(post({ action: 'start' }))).status).toBe(403);
    expect(m.sendTemplate).not.toHaveBeenCalled();
    const res = await r.POST(post({ action: 'start', stepUpId: 'su-1' }));
    expect(res.status).toBe(200);
    expect(m.consume).toHaveBeenCalledWith(m.admin, 'su-1', 'two_step_rollout', 'platform', { action: 'start' });
    expect(m.tables.admin_audit_logs[0]).toMatchObject({ action: 'two_step_rollout_started' });
    for (const call of m.requireAdmin.mock.calls) expect(call[1]).toEqual({ requiredRole: 'admin' });
  });

  it('a refused step-up or a failed audit changes nothing', async () => {
    const r = await route();
    const { StepUpError } = await import('@/lib/admin-step-up');
    m.consume.mockRejectedValueOnce(new StepUpError('Step-up authorization invalid'));
    expect((await r.POST(post({ action: 'start', stepUpId: 's' }))).status).toBe(403);
    m.auditFails = true;
    expect((await r.POST(post({ action: 'start', stepUpId: 's' }))).status).toBe(500);
    expect(m.sendTemplate).not.toHaveBeenCalled();
    expect(m.tables.platform_settings).toEqual([]);
  });

  it('clear removes the start date (code step off); GET reports the date and how many were told', async () => {
    const r = await route();
    await r.POST(post({ action: 'start', stepUpId: 's' }));
    const status = await (await r.GET(new NextRequest('http://localhost/api/admin/two-step-rollout'))).json();
    expect(status).toEqual({ startDate: expect.stringMatching(/T12:00:00\.000Z$/), notified: 2 });
    const cleared = await r.POST(post({ action: 'clear', stepUpId: 's2' }));
    expect(await cleared.json()).toEqual({ cleared: true });
    expect(m.consume).toHaveBeenLastCalledWith(m.admin, 's2', 'two_step_rollout', 'platform', { action: 'clear' });
    expect(m.tables.platform_settings).toEqual([]);
    expect(m.tables.admin_audit_logs.map(a => a.action)).toContain('two_step_start_cleared');
  });

  it('the generic platform-settings route refuses the start-date key for PUT, POST and DELETE', async () => {
    const mod = await import('@/app/api/admin/platform-settings/route');
    for (const [fn, method] of [[mod.PUT, 'PUT'], [mod.POST, 'POST'], [mod.DELETE, 'DELETE']] as const) {
      const res = await fn(new NextRequest('http://localhost/api/admin/platform-settings', { method, body: JSON.stringify({ key: 'two_step_start_date', value: '2026-01-01' }) }));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'two_step_protected' });
    }
    expect(m.tables.platform_settings).toEqual([]);
  });
});
