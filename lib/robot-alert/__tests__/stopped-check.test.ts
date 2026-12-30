/**
 * #1666 r5 F7, S11 e: the daily "robot stopped" check and its place in the business-health cron.
 * M719's claim (claim_robot_stopped_warning) is mocked here; its rules are tested on PostgreSQL 17
 * in lib/__tests__/robot-alert-state-719-db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({ send: vi.fn(async () => true), report: vi.fn() }));
vi.mock('@/lib/auth/platform-whatsapp', () => ({ sendPlatformTemplate: h.send }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: h.report }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import { runRobotStoppedCheck, runRobotStoppedCheckWithin } from '../stopped-check';
import { stoppedTemplateParams } from '../contract';

const OWNER = '+12025550142';
const client = (rpc: (...a: unknown[]) => unknown) => ({ rpc: vi.fn(rpc) }) as unknown as SupabaseClient & { rpc: ReturnType<typeof vi.fn> };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('ROBOT_ALERT_WHATSAPP_TO', OWNER);
  vi.stubEnv('ROBOT_ALERT_TOKEN_LIVE_ROBOT', 'live-robot-test-token-0123456789');
});
afterEach(() => vi.unstubAllEnvs());

describe('runRobotStoppedCheck', () => {
  it('sends one "stopped" template when the claim returns the last heartbeat', async () => {
    const sb = client(async () => ({ data: '2026-12-29T05:04:31.123+00:00', error: null }));
    expect(await runRobotStoppedCheck(sb)).toBe('sent');
    expect(sb.rpc.mock.calls).toEqual([['claim_robot_stopped_warning', { p_robot: 'live-robot' }]]);
    expect(h.send.mock.calls).toEqual([[OWNER, 'waaiio_robot_stopped', ['Daily app robot', '29 Dec 2026, 05:04 UTC'], 'robot-alert']]);
  });

  it('sends nothing when no warning is due (claim returns null)', async () => {
    expect(await runRobotStoppedCheck(client(async () => ({ data: null, error: null })))).toBe('none');
    expect(h.send).not.toHaveBeenCalled();
  });

  it('does nothing at all, not even the claim, without the Owner number (staging and preview)', async () => {
    vi.stubEnv('ROBOT_ALERT_WHATSAPP_TO', '');
    const sb = client(async () => ({ data: '2026-12-29T05:04:00Z', error: null }));
    expect(await runRobotStoppedCheck(sb)).toBe('off');
    expect(sb.rpc).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each([['unset', undefined], ['empty', ''], ['whitespace-only', '   ']])(
    'does nothing while the live robot\u2019s token is %s (its alerts are switched off)', async (_name, token) => {
      vi.stubEnv('ROBOT_ALERT_TOKEN_LIVE_ROBOT', token as string);
      if (token === undefined) delete process.env.ROBOT_ALERT_TOKEN_LIVE_ROBOT;
      const sb = client(async () => ({ data: '2026-12-29T05:04:00Z', error: null }));
      expect(await runRobotStoppedCheck(sb)).toBe('off');
      expect(sb.rpc).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    });

  it('reports, never throws, on a database error, a thrown error, an unreadable time or a refused send', async () => {
    expect(await runRobotStoppedCheck(client(async () => ({ data: null, error: { code: '42501' } })))).toBe('error');
    expect(await runRobotStoppedCheck(client(async () => { throw new Error('network'); }))).toBe('error');
    expect(await runRobotStoppedCheck(client(async () => ({ data: 'not a date', error: null })))).toBe('error');
    expect(h.send).not.toHaveBeenCalled();
    h.send.mockResolvedValueOnce(false);
    expect(await runRobotStoppedCheck(client(async () => ({ data: '2026-12-29T05:04:00Z', error: null })))).toBe('send_failed');
    h.send.mockRejectedValueOnce(new Error('meta'));
    expect(await runRobotStoppedCheck(client(async () => ({ data: '2026-12-29T05:04:00Z', error: null })))).toBe('error');
    // Every failure goes to Sentry as a cron failure of the business-health job, not only the log.
    expect(h.report.mock.calls.map(c => c[1])).toEqual([
      { area: 'cron', op: 'robot_stopped.claim', job: 'business-health' },
      { area: 'cron', op: 'robot_stopped.run', job: 'business-health' },
      { area: 'cron', op: 'robot_stopped.claim', job: 'business-health' },
      { area: 'cron', op: 'robot_stopped.send', job: 'business-health' },
      { area: 'cron', op: 'robot_stopped.run', job: 'business-health' },
    ]);
  });

  it('reports nothing to Sentry when the check sends or has nothing to send', async () => {
    await runRobotStoppedCheck(client(async () => ({ data: '2026-12-29T05:04:00Z', error: null })));
    await runRobotStoppedCheck(client(async () => ({ data: null, error: null })));
    expect(h.report).not.toHaveBeenCalled();
  });
});

describe('runRobotStoppedCheckWithin', () => {
  it('gives up after the time limit, reports it, and leaves no timer behind', async () => {
    const sb = client(() => new Promise(() => { /* the database never answers */ }));
    const started = Date.now();
    expect(await runRobotStoppedCheckWithin(sb, 50)).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(h.report.mock.calls.map(c => c[1])).toEqual([{ area: 'cron', op: 'robot_stopped.timeout', job: 'business-health' }]);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('returns the check\u2019s own outcome when it finishes in time', async () => {
    expect(await runRobotStoppedCheckWithin(client(async () => ({ data: '2026-12-29T05:04:00Z', error: null })), 5_000)).toBe('sent');
    expect(await runRobotStoppedCheckWithin(client(async () => ({ data: null, error: null })), 5_000)).toBe('none');
    expect(h.report).not.toHaveBeenCalled();
  });
});

describe('stoppedTemplateParams', () => {
  it('formats the last run in UTC with a fixed, runtime-independent wording', () => {
    expect(stoppedTemplateParams(new Date('2026-01-05T23:59:59Z'))).toEqual(['Daily app robot', '5 Jan 2026, 23:59 UTC']);
    expect(stoppedTemplateParams(new Date('2026-12-29T00:07:00+01:00'))).toEqual(['Daily app robot', '28 Dec 2026, 23:07 UTC']);
  });
});

describe('business-health cron keeps its own result whatever the robot check does', () => {
  async function runCron(check: () => Promise<unknown>) {
    vi.resetModules();
    vi.doMock('@/lib/robot-alert/stopped-check', () => ({ runRobotStoppedCheckWithin: vi.fn(check) }));
    const from = vi.fn(() => ({ select: () => ({ eq: async () => ({ data: [] }) }) }));
    vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ from, rpc: vi.fn() }) }));
    vi.doMock('@/lib/alerts/create-alert', () => ({ createAlert: vi.fn() }));
    vi.doMock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
    vi.stubEnv('CRON_SECRET', 'cron-test-secret');
    const { GET } = await import('@/app/api/cron/business-health/route');
    const res = await GET(new NextRequest('https://www.waaiio.com/api/cron/business-health', { headers: { authorization: 'Bearer cron-test-secret' } }));
    const mod = await import('@/lib/robot-alert/stopped-check');
    return { status: res.status, body: await res.json(), calls: (mod.runRobotStoppedCheckWithin as ReturnType<typeof vi.fn>).mock.calls.length, from };
  }

  it.each([
    ['sent', async () => 'sent'],
    ['error', async () => 'error'],
    ['timeout', async () => 'timeout'],
    ['a throw', async () => { throw new Error('boom'); }],
  ])('after the check returns %s, the job runs and answers as before', async (_name, check) => {
    const out = await runCron(check);
    expect(out.calls).toBe(1);
    expect(out.from).toHaveBeenCalledWith('businesses');
    expect({ status: out.status, body: out.body }).toEqual({ status: 200, body: { message: 'No active businesses', alerts: 0 } });
  });
});
