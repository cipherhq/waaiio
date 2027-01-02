/** Own number S2a: only the checked route proves an address; the sign-in link and daily job around it. */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ auth: vi.fn(), rpc: vi.fn(), report: vi.fn(), send: vi.fn(), log: vi.fn(), owners: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { exchangeCodeForSession: m.auth, verifyOtp: m.auth } }) }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: m.report }));
vi.mock('@/lib/logger', () => ({ logger: { warn: m.log, error: m.log, info: m.log, debug: m.log } }));
vi.mock('@/lib/email/client', () => ({ sendEmail: m.send }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => {
  const chain: Record<string, unknown> = {};
  for (const k of ['select', 'eq', 'neq', 'lt', 'gt', 'lte', 'gte', 'in', 'not', 'order', 'update', 'delete', 'or', 'range']) chain[k] = () => chain;
  chain.limit = () => m.owners();
  chain.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(ok);
  // The clean-up and the retried emails (own-number-connect-routes-db.test.ts) find nothing here.
  const empty: Record<string, unknown> = { ...chain, limit: () => empty };
  for (const k of ['select', 'eq', 'lt', 'lte', 'gt', 'gte', 'in', 'not', 'order', 'update', 'delete']) empty[k] = () => empty;
  return { rpc: m.rpc, from: (table: string) => (/^(whatsapp_|admin_audit_logs)/.test(table) ? empty : chain) };
} }));
import { GET as callback } from '@/app/auth/callback/route';
import { GET as cleanupJob } from '@/app/api/cron/cleanup/route';

beforeEach(() => {
  vi.resetAllMocks();
  m.rpc.mockResolvedValue({ data: null, error: null });
  m.owners.mockResolvedValue({ data: [], error: null });
  vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'true');
  vi.stubEnv('CRON_SECRET', 'fixture');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
const never = () => new Promise<never>(() => {});

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' || e.name === 'node_modules' ? [] : sources(path);
    return /\.(ts|tsx|mjs|js)$/.test(e.name) ? [path] : [];
  });
}

describe('callers', () => {
  const all = ['app', 'lib', 'components', 'admin/src', 'supabase/functions', 'scripts'].flatMap(sources);
  const callers = (text: string) => all.filter(f => readFileSync(f, 'utf8').includes(text)).sort();
  it('only the checked route calls own_number_notice_prove', () => {
    const files = all.filter(f => /['"`]own_number_notice_prove['"`]/.test(readFileSync(f, 'utf8')));
    expect(files).toEqual(['app/api/account/notice-email/route.ts']);
    expect(callers('notice_prove')).toEqual(['app/api/account/notice-email/route.ts']);
  });
  it('only the notice library records that the old address was told, and only that route uses its code channel', () => {
    expect(callers('own_number_notice_old_told')).toEqual(['lib/channels/own-number-notice.ts']);
    expect(callers("'own_notice'")).toEqual(['app/api/account/notice-email/route.ts', 'lib/otp-challenge.ts']);
  });
  it('the route never takes an email or owner from the request and does not read the broad channel switch', () => {
    const route = readFileSync('app/api/account/notice-email/route.ts', 'utf8');
    expect(route.match(/body\?*\.\w+/g)).toEqual(['body?.action']);
    expect(route).not.toMatch(/ENABLE_CHANNEL_ALLOCATION_OPERATIONS|operation-admission|user_metadata|email_confirmed_at|searchParams/);
  });
});

describe('the sign-in link', () => {
  const open = (query: string) => callback(new NextRequest(`https://waaiio.test/auth/callback?next=/dashboard&${query}`));
  it.each(['code=abc', 'token_hash=h&type=email_change'])('%s compares the notice email of the account it signed in', async query => {
    vi.useFakeTimers();
    m.auth.mockResolvedValue({ data: { user: { id: 'owner-1' } }, error: null });
    m.rpc.mockResolvedValue({ data: { status: 'tell_old', old_email: 'old@x.example', account_email: 'new@x.example' }, error: null });
    expect((await open(query)).headers.get('location')).toBe('https://waaiio.test/dashboard');
    expect(m.rpc.mock.calls).toEqual([['own_number_notice_sync', { p_owner_id: 'owner-1' }]]);
    expect(vi.getTimerCount()).toBe(0); // no timer is left behind
    expect(m.send).not.toHaveBeenCalled(); // a slow email provider cannot hold up a sign-in
  });
  it.each([
    ['database error', () => m.rpc.mockResolvedValue({ data: null, error: { message: 'down' } })],
    ['client failure', () => m.rpc.mockRejectedValue(new Error('down'))],
  ])('%s never blocks the sign-in', async (_n, arrange) => {
    m.auth.mockResolvedValue({ data: { user: { id: 'owner-1' } }, error: null });
    arrange();
    expect((await open('code=abc')).headers.get('location')).toBe('https://waaiio.test/dashboard');
  });
  it('a call that never answers holds the sign-in for one second at most, and the log names nobody', async () => {
    vi.useFakeTimers();
    m.auth.mockResolvedValue({ data: { user: { id: 'owner-1', email: 'owner@x.example' } }, error: null });
    m.rpc.mockImplementation(never);
    let to: string | null = null;
    const done = open('code=abc').then(res => { to = res.headers.get('location'); });
    await vi.advanceTimersByTimeAsync(999);
    expect(to).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(to).toBe('https://waaiio.test/dashboard');
    expect(m.log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(m.log.mock.calls)).not.toMatch(/owner-1|@/);
  });
  it.each([undefined, '', 'false', 'TRUE', '1'])('switch %j: no database call at all', async off => {
    vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', off);
    vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true');
    m.auth.mockResolvedValue({ data: { user: { id: 'owner-1' } }, error: null });
    expect((await open('code=abc')).headers.get('location')).toBe('https://waaiio.test/dashboard');
    expect(m.rpc).not.toHaveBeenCalled();
  });
  it('a refused link compares nothing', async () => {
    m.auth.mockResolvedValue({ data: { user: null }, error: { message: 'expired' } });
    expect((await open('code=abc')).headers.get('location')).toContain('/login?error=');
    expect(m.rpc).not.toHaveBeenCalled();
  });
});

describe('the daily job', () => {
  const run = (secret = 'fixture') => cleanupJob(new NextRequest('https://waaiio.test/api/cron/cleanup', { headers: { authorization: `Bearer ${secret}` } }));
  it('removes expired codes and checks every notice email', async () => {
    const res = await run();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, noticeAddresses: { checked: 0, failed: 0, complete: true } });
    expect(m.rpc.mock.calls.filter(c => c[0] === 'cleanup_expired_otp_challenges')).toHaveLength(1);
    expect(m.report).not.toHaveBeenCalled();
  });
  it('an error in an older step still runs the own-number steps, and the job still fails', async () => {
    m.rpc.mockImplementation((name: string) => (name === 'cleanup_expired_otp_challenges' ? Promise.reject(new Error('older step')) : Promise.resolve({ data: null, error: null })));
    let finished = false;
    m.owners.mockImplementation(async () => { await new Promise(r => setTimeout(r, 30)); finished = true; return { data: [], error: null }; });
    await expect(run()).rejects.toThrow('older step');
    expect(finished).toBe(true); // the job waits for them, so the host does not stop them
  });
  it('a failed code clean-up is reported and does not stop the job', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { message: 'down' } });
    expect((await run()).status).toBe(200);
    expect(m.report).toHaveBeenCalledWith(expect.anything(), { area: 'cron', op: 'cleanup_expired_codes', job: 'cleanup' });
  });
  const REPORT = { area: 'cron', op: 'own_number_notice_sync', job: 'cleanup' };
  const dueOwners = (n: number) => m.owners.mockResolvedValueOnce({ data: Array.from({ length: n }, (_, i) => ({ owner_id: `owner-${i}` })), error: null });
  const syncSaysTellOld = () => m.rpc.mockImplementation(async (name: string) => (name === 'own_number_notice_sync'
    ? { data: { status: 'tell_old', old_email: 'old@x.example', account_email: 'new@x.example' }, error: null } : { data: null, error: null }));
  /** Runs the job on a fake clock; gives its answer and how long it took. */
  async function timed() {
    vi.useFakeTimers();
    const from = Date.now();
    let out: { noticeAddresses: unknown } | undefined;
    const done = run().then(async res => { out = await res.json(); });
    while (!out && Date.now() - from < 120_000) await vi.advanceTimersByTimeAsync(500);
    await done;
    return { notice: out!.noticeAddresses, ms: Date.now() - from };
  }
  it('an email that never finishes is given up on, not recorded as told, and reported once', async () => {
    dueOwners(3);
    syncSaysTellOld();
    m.send.mockImplementation(never);
    const { notice, ms } = await timed();
    expect(notice).toEqual({ checked: 3, failed: 3, complete: true });
    expect(ms).toBeLessThanOrEqual(8_500);
    expect(m.rpc.mock.calls.map(c => c[0])).not.toContain('own_number_notice_old_told');
    expect(m.report.mock.calls).toEqual([[expect.any(Error), REPORT]]);
  });
  it.each([['emails', () => { syncSaysTellOld(); m.send.mockImplementation(never); }], ['database calls', () => {
    m.rpc.mockImplementation((name: string) => (name === 'own_number_notice_sync' ? never() : Promise.resolve({ data: null, error: null })));
  }]])('many %s that never finish: the whole run stops inside 40 seconds and reports once', async (_n, arrange) => {
    dueOwners(400);
    arrange();
    const { notice, ms } = await timed();
    expect(notice).toMatchObject({ complete: false });
    expect(ms).toBeLessThanOrEqual(40_000);
    expect(m.report.mock.calls).toEqual([[expect.any(Error), REPORT]]);
  });
  it('a list that never loads is given up on and reported once', async () => {
    m.owners.mockImplementation(never);
    const { notice, ms } = await timed();
    expect(notice).toEqual({ checked: 0, failed: 0, complete: false });
    expect(ms).toBeLessThanOrEqual(10_500);
    expect(m.report.mock.calls).toEqual([[expect.any(Error), REPORT]]);
  });
  it('an old address that was told but could not be recorded is a failure', async () => {
    dueOwners(1);
    m.send.mockResolvedValue({ success: true, id: 'mail-1' });
    m.rpc.mockImplementation(async (name: string) => (name === 'own_number_notice_old_told' ? { data: null, error: { message: 'down' } }
      : name === 'own_number_notice_sync' ? { data: { status: 'tell_old', old_email: 'old@x.example', account_email: 'new@x.example' }, error: null } : { data: null, error: null }));
    expect((await (await run()).json()).noticeAddresses).toEqual({ checked: 1, failed: 1, complete: true });
    expect(m.report.mock.calls).toEqual([[expect.any(Error), REPORT]]);
  });
  it('a list that cannot be read is reported once and the job still answers ok', async () => {
    m.owners.mockResolvedValue({ data: null, error: { message: 'down' } });
    expect(await (await run()).json()).toMatchObject({ ok: true, noticeAddresses: { checked: 0, failed: 0, complete: false } });
    expect(m.report.mock.calls).toEqual([[{ message: 'down' }, REPORT]]);
  });
  it('needs the cron secret', async () => {
    expect((await run('wrong')).status).toBe(401);
    expect(m.rpc).not.toHaveBeenCalled();
  });
});
