/**
 * #1666 r5 S11 (a–d, f), F6, F8, S4, S5: the robot-alert route. The real route, body contract and
 * sendPlatformTemplate run; Supabase (the M719 RPCs) and Meta are mocked at their boundary.
 * The Owner's number here is a fictional 555-01xx test number.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  sendTemplate: vi.fn(async () => ({ messageId: 'wamid.robot' })),
  attempts: [] as Array<Record<string, unknown>>,
  attemptOk: true,
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: h.rpc,
    // The platform channel lookup finds no channel, so the env pair is used.
    from: () => { const c: Record<string, unknown> = {}; for (const k of ['select', 'eq', 'limit']) c[k] = () => c; c.maybeSingle = async () => ({ data: null }); return c; },
  }),
}));
vi.mock('@/lib/channels/meta-cloud', () => ({ MetaCloudService: class { sendTemplate = h.sendTemplate; } }));
vi.mock('@/lib/channels/direct-route-attempt', () => ({
  withDirectRouteAttempt: async (_sb: unknown, params: Record<string, unknown>, call: () => Promise<Response>) => {
    h.attempts.push(params);
    if (!h.attemptOk) return { ok: false };
    await call();
    return { ok: true, attemptId: 'a1' };
  },
}));
vi.mock('@/lib/channels/staging-whatsapp-routing', () => ({ isStagingWhatsAppRouting: () => false, loadStagingDesignatedChannel: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import * as routeModule from '../route';
import { POST } from '../route';
import { ROBOT_ALERT_TEMPLATES } from '@/lib/robot-alert/contract';

const LIVE = 'live-robot-test-token-0123456789';
const TESTER = 'convo-tester-test-token-9876543210';
const OWNER = '+12025550142';
const SHA = 'a'.repeat(39) + 'b';
const RUN = 'https://github.com/cipherhq/waaiio/actions/runs/123456789';

const failedBody = (over: Record<string, unknown> = {}) => ({
  status: 'failed', checks: ['j2'], failed: 1, total: 3, where: 'staging', build: SHA, run_url: RUN, ...over,
});

function post(body: unknown, token?: string | null, headers: Record<string, string> = {}) {
  const auth: Record<string, string> = token === null ? {} : { authorization: `Bearer ${token ?? LIVE}` };
  return new NextRequest('https://www.waaiio.com/api/internal/robot-alert', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function rpcAnswers(answers: Record<string, { data: unknown; error: unknown }>) {
  h.rpc.mockImplementation(async (name: string) => answers[name] ?? { data: null, error: { code: 'X', message: 'unexpected rpc' } });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.attempts.length = 0;
  h.attemptOk = true;
  vi.stubEnv('ROBOT_ALERT_TOKEN_LIVE_ROBOT', LIVE);
  vi.stubEnv('ROBOT_ALERT_TOKEN_CONVO_TESTER', TESTER);
  vi.stubEnv('ROBOT_ALERT_WHATSAPP_TO', OWNER);
  vi.stubEnv('META_CLOUD_PHONE_NUMBER_ID', 'test-phone-number-id');
  vi.stubEnv('META_CLOUD_ACCESS_TOKEN', 'test-access-token');
  rpcAnswers({
    record_robot_heartbeat: { data: true, error: null },
    admit_robot_alert: { data: true, error: null },
  });
});
afterEach(() => vi.unstubAllEnvs());

async function json(res: Response) { return { status: res.status, body: await res.text() }; }

describe('robot-alert route: tokens (S11 a, r5 build note 2)', () => {
  it('refuses with no token, a wrong token, or a token in another scheme, with no detail', async () => {
    for (const req of [post(failedBody(), null), post(failedBody(), 'wrong-token'),
      post(failedBody(), null, { authorization: `Basic ${LIVE}` }), post(failedBody(), null, { authorization: LIVE })]) {
      const res = await json(await POST(req));
      expect(res).toEqual({ status: 401, body: JSON.stringify({ error: 'Unauthorized' }) });
    }
    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.sendTemplate).not.toHaveBeenCalled();
  });

  it('never matches an empty bearer: token variables unset, empty, or set', async () => {
    for (const [live, tester] of [[undefined, undefined], ['', ''], ['   ', '\t'], [LIVE, TESTER], [LIVE, undefined], ['', TESTER]] as const) {
      vi.unstubAllEnvs();
      vi.stubEnv('ROBOT_ALERT_WHATSAPP_TO', OWNER);
      if (live !== undefined) vi.stubEnv('ROBOT_ALERT_TOKEN_LIVE_ROBOT', live);
      if (tester !== undefined) vi.stubEnv('ROBOT_ALERT_TOKEN_CONVO_TESTER', tester);
      expect((await POST(post(failedBody(), ''))).status).toBe(401);
      expect((await POST(post(failedBody(), null, { authorization: 'Bearer' }))).status).toBe(401);
      expect((await POST(post(failedBody(), null))).status).toBe(401);
    }
    expect(h.sendTemplate).not.toHaveBeenCalled();
  });

  it('treats a whitespace-only token variable as unset: a bearer of spaces never matches', async () => {
    vi.stubEnv('ROBOT_ALERT_TOKEN_LIVE_ROBOT', '   ');
    expect((await POST(post(failedBody(), '   '))).status).toBe(401);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('treats an unset robot token as that robot switched off, while the other robot still works', async () => {
    vi.stubEnv('ROBOT_ALERT_TOKEN_CONVO_TESTER', '');
    expect((await POST(post(failedBody({ checks: ['c01'] }), TESTER))).status).toBe(401);
    expect((await POST(post(failedBody(), LIVE))).status).toBe(200);
  });

  it('answers 503 when the Owner number is not configured, after the token check', async () => {
    vi.stubEnv('ROBOT_ALERT_WHATSAPP_TO', '');
    expect((await POST(post(failedBody()))).status).toBe(503);
    expect((await POST(post(failedBody(), 'wrong-token'))).status).toBe(401);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('decides the robot from the token, never from the body', async () => {
    expect((await POST(post({ ...failedBody(), robot: 'convo-tester' }))).status).toBe(400);
    expect((await POST(post({ status: 'heartbeat', robot: 'live-robot' }, TESTER))).status).toBe(400);
    expect(h.rpc).not.toHaveBeenCalled();
  });
});

describe('robot-alert route: body allowlist (S11 b)', () => {
  const bad: Array<[string, unknown, string?]> = [
    ['unknown status', failedBody({ status: 'passed' })],
    ['unknown live check id', failedBody({ checks: ['j4'] })],
    ['tester id with the live token', failedBody({ checks: ['c01'] })],
    ['live id with the tester token', failedBody({ checks: ['j1'] }), TESTER],
    ['tester id outside c01–c20', failedBody({ checks: ['c21'] }), TESTER],
    ['failed more than total', failedBody({ checks: ['j1', 'j2'], failed: 2, total: 1 })],
    ['failed not matching the check list', failedBody({ checks: ['j1', 'j2'], failed: 1 })],
    ['duplicate check ids', failedBody({ checks: ['j1', 'j1'], failed: 2 })],
    ['total 0', failedBody({ failed: 0, checks: [], total: 0 })],
    ['total 51', failedBody({ total: 51 })],
    ['non-integer total', failedBody({ total: 3.5 })],
    ['unknown where', failedBody({ where: 'preview' })],
    ['staging without build', failedBody({ build: undefined })],
    ['short build', failedBody({ build: 'abc1234' })],
    ['upper-case build', failedBody({ build: SHA.toUpperCase() })],
    ['run_url on another repo', failedBody({ run_url: 'https://github.com/other/waaiio/actions/runs/1' })],
    ['run_url with extra path', failedBody({ run_url: `${RUN}/job/5` })],
    ['run_url with a query', failedBody({ run_url: `${RUN}?x=1` })],
    ['run_url with a fragment', failedBody({ run_url: `${RUN}#a` })],
    ['run_url over http', failedBody({ run_url: RUN.replace('https', 'http') })],
    ['run_url with a newline', failedBody({ run_url: `${RUN}\n` })],
    ['free-text field', failedBody({ message: 'hello' })],
    ['heartbeat with the tester token', { status: 'heartbeat' }, TESTER],
    ['heartbeat with extra fields', { status: 'heartbeat', where: 'staging' }],
    ['array body', [failedBody()]],
    ['not JSON', 'not json'],
    ['empty body', ''],
    ['oversized body', JSON.stringify({ ...failedBody(), pad: 'x'.repeat(3000) })],
  ];
  it.each(bad)('refuses %s with 400 and touches nothing', async (_name, body, token) => {
    const res = await POST(post(body, token));
    expect(res.status).toBe(400);
    expect(await res.text()).toBe(JSON.stringify({ error: 'Request refused' }));
    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.sendTemplate).not.toHaveBeenCalled();
  });

  it('accepts an attempt run link and a production report without build', async () => {
    expect((await POST(post(failedBody({ run_url: `${RUN}/attempts/2` })))).status).toBe(200);
    expect((await POST(post(failedBody({ where: 'production', build: undefined, checks: ['j3'] })))).status).toBe(200);
  });
});

describe('robot-alert route: sends (S11 c, d, f; F6, F8; S4)', () => {
  it('a failed live run: records a heartbeat, admits, and sends one "failed" template at platform scope', async () => {
    const res = await json(await POST(post(failedBody({ checks: ['j1:payment', 'j2'], failed: 2 }))));
    expect(res).toEqual({ status: 200, body: JSON.stringify({ ok: true }) });
    expect(h.rpc.mock.calls).toEqual([
      ['record_robot_heartbeat', { p_robot: 'live-robot' }],
      ['admit_robot_alert', { p_robot: 'live-robot', p_kind: 'failed' }],
    ]);
    expect(h.sendTemplate).toHaveBeenCalledTimes(1);
    expect(h.sendTemplate).toHaveBeenCalledWith({
      to: '12025550142',
      templateName: 'waaiio_robot_failed',
      languageCode: 'en',
      components: [{ type: 'body', parameters: ['Daily app robot', '2', '3', 'staging build aaaaaaa', RUN].map(text => ({ type: 'text', text })) }],
    });
    expect(h.attempts).toEqual([{ businessId: null, attemptScope: 'platform', recipientPhone: '12025550142', flowType: 'robot-alert', templateName: 'waaiio_robot_failed' }]);
    expect(res.body).not.toContain('2025550142');
  });

  it('a failed tester run: no heartbeat, and the tester label', async () => {
    expect((await POST(post(failedBody({ checks: ['c03', 'c20'], failed: 2, total: 20 }), TESTER))).status).toBe(200);
    expect(h.rpc.mock.calls).toEqual([['admit_robot_alert', { p_robot: 'convo-tester', p_kind: 'failed' }]]);
    const params = (h.sendTemplate.mock.calls[0] as unknown as [{ components: Array<{ parameters: Array<{ text: string }> }> }])[0].components[0].parameters.map(p => p.text);
    expect(params).toEqual(['Chat tester', '2', '20', 'staging build aaaaaaa', RUN]);
  });

  it('a production report says "production"', async () => {
    await POST(post(failedBody({ where: 'production', build: undefined, checks: ['j3:health'] })));
    const params = (h.sendTemplate.mock.calls[0] as unknown as [{ components: Array<{ parameters: Array<{ text: string }> }> }])[0].components[0].parameters.map(p => p.text);
    expect(params[3]).toBe('production');
  });

  it('a heartbeat (all passed) records the heartbeat and sends nothing (F8)', async () => {
    const res = await json(await POST(post({ status: 'heartbeat' })));
    expect(res).toEqual({ status: 200, body: JSON.stringify({ ok: true }) });
    expect(h.rpc.mock.calls).toEqual([['record_robot_heartbeat', { p_robot: 'live-robot' }]]);
    expect(h.sendTemplate).not.toHaveBeenCalled();
  });

  it('a capped call is logged and answered like a sent one, with no send (S11 d)', async () => {
    rpcAnswers({ record_robot_heartbeat: { data: true, error: null }, admit_robot_alert: { data: false, error: null } });
    const res = await json(await POST(post(failedBody())));
    expect(res).toEqual({ status: 200, body: JSON.stringify({ ok: true }) });
    expect(h.sendTemplate).not.toHaveBeenCalled();
  });

  it('answers 503 and sends nothing when the database refuses', async () => {
    rpcAnswers({ record_robot_heartbeat: { data: null, error: { code: '42501', message: 'x' } }, admit_robot_alert: { data: true, error: null } });
    expect((await POST(post(failedBody()))).status).toBe(503);
    rpcAnswers({ record_robot_heartbeat: { data: true, error: null }, admit_robot_alert: { data: null, error: { code: '42501', message: 'x' } } });
    expect((await POST(post(failedBody()))).status).toBe(503);
    expect(h.sendTemplate).not.toHaveBeenCalled();
  });

  it('answers 502 when Meta does not accept the template, sending it once only', async () => {
    h.attemptOk = false;
    const res = await json(await POST(post(failedBody())));
    expect(res).toEqual({ status: 502, body: JSON.stringify({ error: 'Request refused' }) });
    expect(h.attempts).toHaveLength(1);
  });

  it('exports POST only (other methods get 405 from Next.js)', () => {
    expect(Object.keys(routeModule).filter(k => /^(GET|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(k))).toEqual([]);
    expect(typeof routeModule.POST).toBe('function');
  });
});

describe('robot-alert templates (Owner Q5, S5)', () => {
  it('match the approved wording exactly', () => {
    expect(ROBOT_ALERT_TEMPLATES.map(t => [t.name, t.category, t.body])).toEqual([
      ['waaiio_robot_failed', 'UTILITY', 'Waaiio test robot: {{1}}. {{2}} of {{3}} checks failed on {{4}}. Report: {{5}}'],
      ['waaiio_robot_stopped', 'UTILITY', 'Waaiio test robot: {{1}} has not run since {{2}}. Please check GitHub Actions.'],
    ]);
  });

  it('carry no newline, tab or run of spaces in any parameter Meta would refuse', async () => {
    await POST(post(failedBody({ checks: ['j1', 'j2', 'j3'], failed: 3 })));
    const params = (h.sendTemplate.mock.calls[0] as unknown as [{ components: Array<{ parameters: Array<{ text: string }> }> }])[0].components[0].parameters.map(p => p.text);
    for (const p of [...params, ...ROBOT_ALERT_TEMPLATES.flatMap(t => [...t.example])]) {
      expect(p).not.toMatch(/[\n\r\t]| {4,}/);
      expect(p.length).toBeGreaterThan(0);
    }
    for (const t of ROBOT_ALERT_TEMPLATES) {
      expect(t.example).toHaveLength((t.body.match(/\{\{\d\}\}/g) ?? []).length);
    }
  });
});
