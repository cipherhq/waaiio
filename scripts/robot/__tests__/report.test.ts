/** #1666 r5 F5, F6, F8, S11 b: the live robot reporter and its command-line entry. */
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALERT_URL, buildAlertBody, checkIdFromTitle, checksFromPlaywrightReport, mergeChecks, postAlert, runChecks, summaryMarkdown,
} from '../report';
import { parseChecksOutput, report } from '../report-run';
import { parseAlertBody } from '../../../lib/robot-alert/contract';

const RUN = 'https://github.com/cipherhq/waaiio/actions/runs/987654321';
const SHA = 'c'.repeat(40);

const spec = (title: string, ...statuses: string[]) => ({ title, tests: [{ results: statuses.map(status => ({ status })) }] });
const pw = (...specs: unknown[]) => ({ suites: [{ title: 'production-pages.spec.ts', specs, suites: [] }] });

describe('check ids', () => {
  it('reads only a known id at the end of a title', () => {
    expect(checkIdFromTitle('pages load [j3:pages]')).toBe('j3:pages');
    expect(checkIdFromTitle('order [j1:order]  ')).toBe('j1:order');
    expect(checkIdFromTitle('x [j3:nope]')).toBeNull();
    expect(checkIdFromTitle('x [c01]')).toBeNull();
    expect(checkIdFromTitle('[j3:pages] at the start')).toBeNull();
  });
});

describe('Playwright report → checks (F5: one retry)', () => {
  it('counts a pass on the retry as passed, and a second failure as failed', () => {
    expect(checksFromPlaywrightReport(pw(
      spec('a [j3:pages]', 'failed', 'passed'),
      spec('b [j3:health]', 'failed', 'failed'),
    ))).toEqual([{ id: 'j3:pages', status: 'passed' }, { id: 'j3:health', status: 'failed' }]);
  });

  it('counts timedOut and interrupted as failed, and leaves skipped tests out', () => {
    expect(checksFromPlaywrightReport(pw(
      spec('a [j3:pages]', 'timedOut', 'timedOut'),
      spec('b [j3:health]', 'skipped'),
      spec('c [j2:booking]', 'interrupted'),
    ))).toEqual([{ id: 'j3:pages', status: 'failed' }, { id: 'j2:booking', status: 'failed' }]);
  });

  it('walks nested suites and refuses a test with no known id', () => {
    const nested = { suites: [{ suites: [{ specs: [spec('deep [j3:health]', 'passed')] }] }] };
    expect(checksFromPlaywrightReport(nested)).toEqual([{ id: 'j3:health', status: 'passed' }]);
    expect(() => checksFromPlaywrightReport(pw(spec('no id', 'passed')))).toThrow(/check id/);
  });

  it('merges duplicate ids: any failure wins, order follows the fixed list', () => {
    expect(mergeChecks([
      { id: 'j3:health', status: 'passed' }, { id: 'j3:pages', status: 'failed' }, { id: 'j3:pages', status: 'passed' },
    ])).toEqual([{ id: 'j3:pages', status: 'failed' }, { id: 'j3:health', status: 'passed' }]);
  });
});

describe('run checks across journey jobs', () => {
  const ok = [{ id: 'j3:pages' as const, status: 'passed' as const }, { id: 'j3:health' as const, status: 'passed' as const }];
  it('ignores skipped journeys', () => {
    expect(runChecks([{ journey: 'j1', jobResult: 'skipped', checks: null }, { journey: 'j3', jobResult: 'success', checks: ok }])).toEqual(ok);
  });
  it('counts a journey that ran without results as its journey id failed', () => {
    expect(runChecks([{ journey: 'j3', jobResult: 'failure', checks: null }])).toEqual([{ id: 'j3', status: 'failed' }]);
    expect(runChecks([{ journey: 'j3', jobResult: 'cancelled', checks: [] }])).toEqual([{ id: 'j3', status: 'failed' }]);
  });
  it('never reports a failed job as healthy even when its tests all passed', () => {
    expect(runChecks([{ journey: 'j3', jobResult: 'failure', checks: ok }]))
      .toEqual([{ id: 'j3', status: 'failed' }, ...ok]);
  });
});

describe('alert body (F6, F8) matches the route\u2019s allowlist', () => {
  it('all passed → heartbeat only', () => {
    const body = buildAlertBody([{ id: 'j3:pages', status: 'passed' }], { runUrl: RUN });
    expect(body).toEqual({ status: 'heartbeat' });
    expect(parseAlertBody('live-robot', body)).not.toBeNull();
  });

  it('production failure → one failed body the route accepts', () => {
    const body = buildAlertBody([{ id: 'j3:pages', status: 'failed' }, { id: 'j3:health', status: 'passed' }], { runUrl: RUN });
    expect(body).toEqual({ status: 'failed', checks: ['j3:pages'], failed: 1, total: 2, where: 'production', run_url: RUN });
    expect(parseAlertBody('live-robot', body)).not.toBeNull();
  });

  it('any staging failure makes the run staging, with the deployed build', () => {
    const checks = [{ id: 'j2:payment' as const, status: 'failed' as const }, { id: 'j3:health' as const, status: 'failed' as const }];
    const body = buildAlertBody(checks, { runUrl: RUN, stagingBuild: SHA });
    expect(body).toMatchObject({ where: 'staging', build: SHA, failed: 2, total: 2 });
    expect(parseAlertBody('live-robot', body)).not.toBeNull();
    expect(() => buildAlertBody(checks, { runUrl: RUN })).toThrow(/build/);
  });

  it('refuses an empty run and a foreign run link', () => {
    expect(() => buildAlertBody([], { runUrl: RUN })).toThrow(/No robot checks/);
    expect(() => buildAlertBody([{ id: 'j3', status: 'failed' }], { runUrl: 'https://github.com/x/y/actions/runs/1' })).toThrow(/Run link/);
  });

  it('summary lists every check, with no free text', () => {
    const checks = [{ id: 'j3:pages' as const, status: 'failed' as const }, { id: 'j3:health' as const, status: 'passed' as const }];
    const md = summaryMarkdown(checks, buildAlertBody(checks, { runUrl: RUN }));
    expect(md).toContain('| `j3:pages` | **failed** |');
    expect(md).toContain('1 of 2 checks failed on production');
  });
});

describe('posting', () => {
  it('posts once to the fixed production route with the bearer token, and reports outcomes', async () => {
    const f = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    expect(await postAlert({ status: 'heartbeat' }, 'tok', f as unknown as typeof fetch)).toBe('sent');
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(ALERT_URL);
    expect(ALERT_URL).toBe('https://www.waaiio.com/api/internal/robot-alert');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok');
    expect(init.redirect).toBe('error');
    expect(await postAlert({ status: 'heartbeat' }, '  ', f as unknown as typeof fetch)).toBe('no_token');
    expect(await postAlert({ status: 'heartbeat' }, 'tok', (async () => new Response('', { status: 401 })) as unknown as typeof fetch)).toBe('refused');
    expect(await postAlert({ status: 'heartbeat' }, 'tok', (async () => { throw new Error('down'); }) as unknown as typeof fetch)).toBe('unreachable');
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('report-run', () => {
  it('parses only well-formed job outputs', () => {
    expect(parseChecksOutput('[{"id":"j3:pages","status":"passed"}]')).toEqual([{ id: 'j3:pages', status: 'passed' }]);
    for (const bad of [undefined, '', 'nope', '{}', '[{"id":"j9","status":"passed"}]', '[{"id":"j3","status":"ok"}]',
      '[{"id":"j3","status":"failed","note":"x"}]']) expect(parseChecksOutput(bad)).toBeNull();
  });

  function env(over: Record<string, string | undefined>) {
    const dir = mkdtempSync(join(tmpdir(), 'robot-'));
    const summary = join(dir, 'summary.md');
    writeFileSync(summary, '');
    return { summary, env: { RUN_URL: RUN, ROBOT_ALERT_TOKEN_LIVE_ROBOT: 'tok', GITHUB_STEP_SUMMARY: summary, ...over } as NodeJS.ProcessEnv };
  }

  it('a green run sends a heartbeat and exits 0', async () => {
    const { env: e, summary } = env({ J3_RESULT: 'success', J3_CHECKS: '[{"id":"j3:pages","status":"passed"},{"id":"j3:health","status":"passed"}]' });
    const f = vi.fn(async () => new Response('{"ok":true}'));
    const out = await report(e, f as unknown as typeof fetch);
    expect(out.exitCode).toBe(0);
    expect(JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual({ status: 'heartbeat' });
    expect(readFileSync(summary, 'utf8')).toContain('All checks passed');
  });

  it('a red run sends exactly one failed report and exits 1', async () => {
    const { env: e } = env({ J3_RESULT: 'failure', J3_CHECKS: '[{"id":"j3:pages","status":"failed"},{"id":"j3:health","status":"passed"}]' });
    const f = vi.fn(async () => new Response('{"ok":true}'));
    const out = await report(e, f as unknown as typeof fetch);
    expect(out.exitCode).toBe(1);
    expect(f).toHaveBeenCalledTimes(1);
    expect(JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string))
      .toEqual({ status: 'failed', checks: ['j3:pages'], failed: 1, total: 2, where: 'production', run_url: RUN });
  });

  it('without a token the run is red and says the alert is unavailable', async () => {
    const { env: e, summary } = env({ J3_RESULT: 'success', J3_CHECKS: '[{"id":"j3:pages","status":"passed"}]', ROBOT_ALERT_TOKEN_LIVE_ROBOT: '' });
    const f = vi.fn();
    const out = await report(e, f as unknown as typeof fetch);
    expect(f).not.toHaveBeenCalled();
    expect(out.exitCode).toBe(1);
    expect(readFileSync(summary, 'utf8')).toContain('WhatsApp alert unavailable');
  });

  it('a job that produced nothing still reports a failure', async () => {
    const { env: e } = env({ J3_RESULT: 'failure' });
    const f = vi.fn(async () => new Response('{"ok":true}'));
    expect((await report(e, f as unknown as typeof fetch)).exitCode).toBe(1);
    expect(JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toMatchObject({ checks: ['j3'], failed: 1, total: 1 });
  });
});
