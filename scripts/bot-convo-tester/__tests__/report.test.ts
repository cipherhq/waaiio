// #1665 r7 F14, F16, S10, S14, B4: report table/artifact/issue format, reserved numbers only,
// canary rules, and at most one alert per failing real run (never a heartbeat).
import { describe, expect, it, vi } from 'vitest';
import { alertOnce, artifactJson, cell, buildTesterAlert, issueTitle, redactNumbers, summaryMarkdown, verdict } from '../report';
import { ALERT_URL } from '../../robot/report';
import type { ChatResult } from '../types';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const RUN = 'https://github.com/cipherhq/waaiio/actions/runs/1234567890';
const ctx = { sha: SHA, runUrl: RUN, canary: false };
const PLANNED = Array.from({ length: 20 }, (_, i) => `c${String(i + 1).padStart(2, '0')}`);

const pass = (id: string): ChatResult => ({ id, area: 'shopping', shop: 'boutique', title: `chat ${id}`, result: 'passed', transcript: [] });
const fail = (id: string): ChatResult => ({
  id, area: 'payments', shop: 'salon', title: `chat ${id}`, result: 'failed', step: 2, reason: 'missing button id btn_pay',
  expected: 'buttons [btn_pay]',
  transcript: [
    { step: 0, sent: { kind: 'text', text: 'exit' }, replies: [] },
    { step: 2, sent: { kind: 'button', id: 'btn_deposit' }, replies: [{ seq: 4, type: 'text', text: 'Call us on +2348012345678 or +12025550102' }] },
  ],
});
const allPass = PLANNED.map(pass);

describe('verdict and issue (F15, S10)', () => {
  it('passes only when every real chat passed', () => {
    expect(verdict(allPass, ctx).passed).toBe(true);
    const r = [...allPass.slice(0, 19), fail('c20')];
    expect(verdict(r, ctx)).toMatchObject({ passed: false });
    expect(verdict(r, ctx).failing.map(x => x.id)).toEqual(['c20']);
    expect(verdict([...allPass.slice(1), { ...pass('c01'), result: 'blocked' }], ctx).passed).toBe(false);
    expect(verdict([...allPass.slice(1), { ...pass('c01'), result: 'fixture-missing' }], ctx).passed).toBe(false);
  });

  it('issue title names the count and the 8-char SHA', () => {
    expect(issueTitle(3, SHA)).toBe('Bot convo tester: 3 failing chats @ 01234567');
    expect(issueTitle(1, SHA)).toBe('Bot convo tester: 1 failing chat @ 01234567');
  });
});

describe('canary (B4, S10)', () => {
  const canaryCtx = { ...ctx, canary: true };
  it('passes only when c00 fails at a step and every other chat passes', () => {
    expect(verdict([fail('c00'), ...allPass], canaryCtx)).toMatchObject({ passed: true, canaryCaught: true });
    expect(verdict([pass('c00'), ...allPass], canaryCtx)).toMatchObject({ passed: false, canaryCaught: false });
    expect(verdict([fail('c00'), ...allPass.slice(1), fail('c01')], canaryCtx).passed).toBe(false);
  });

  it('is labelled CANARY, opens no alert even when failing', async () => {
    const results = [pass('c00'), ...allPass];
    const v = verdict(results, canaryCtx);
    expect(summaryMarkdown(results, canaryCtx, v)).toContain('(CANARY)');
    expect(summaryMarkdown(results, canaryCtx, v)).toContain('c00 was NOT caught');
    expect(JSON.parse(artifactJson(results, canaryCtx, v)).label).toBe('CANARY');
    const fetchImpl = vi.fn();
    expect(await alertOnce(results, canaryCtx, ['c00', ...PLANNED], 'tok', fetchImpl as never)).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('a normal run containing c00 never passes', () => {
    expect(verdict([fail('c00'), ...allPass], ctx).passed).toBe(false);
  });
});

describe('summary and artifact (F14, S10, F16)', () => {
  const results = [...allPass.slice(0, 19), fail('c20')];
  const v = verdict(results, ctx);

  it('summary has the table and, per failure, step, sent, expected and what the bot sent', () => {
    const md = summaryMarkdown(results, ctx, v, 'One WhatsApp alert requested.');
    expect(md).toContain('| Chat | Area | Result | Failing step |');
    expect(md).toContain('| `c20` chat c20 | payments | **failed** | 2 |');
    expect(md).toContain('Customer tapped button `btn_deposit`');
    expect(md).toContain('Expected: buttons [btn_pay]');
    expect(md).toContain('Bot sent: text "Call us on [number removed] or +12025550102"');
    expect(md).toContain(SHA);
    expect(md).toContain('Run failed: 1 of 20 chats did not pass.');
    expect(md).toContain('One WhatsApp alert requested.');
  });

  it('artifact keeps reserved numbers, removes every other 8+ digit run, keeps the run link', () => {
    const json = artifactJson(results, ctx, v);
    expect(json).not.toContain('2348012345678');
    expect(json).toContain('+12025550102');
    expect(JSON.parse(json)).toMatchObject({ label: 'RUN', build: SHA, run_url: RUN, passed: false });
    const digitRuns = JSON.stringify(JSON.parse(json).chats).match(/\d{8,}/g) ?? [];
    expect(digitRuns.every(d => /^120255501[0-8]\d$/.test(d))).toBe(true);
  });

  it('table cells escape backslashes before pipes, so bot text cannot close or break a cell', () => {
    expect(cell('a|b')).toBe('a\\|b');
    expect(cell('a\\|b')).toBe('a\\\\\\|b');
    expect(cell('end\\')).toBe('end\\\\');
    expect(cell('x\n  y')).toBe('x y');
  });

  it('redactNumbers leaves the live robot\u2019s slice out too (tester range only)', () => {
    expect(redactNumbers('+12025550195')).toBe('[number removed]');
  });
});

describe('Owner alert (F16, S14)', () => {
  const failing = [...allPass.slice(0, 18), fail('c19'), { ...pass('c20'), result: 'blocked' as const }];

  it('failing run → exactly one request to the fixed route with fixed-list chat ids only', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    const line = await alertOnce(failing, ctx, PLANNED, 'tester-token', fetchImpl as never);
    expect(line).toBe('One WhatsApp alert requested.');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(ALERT_URL);
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tester-token');
    expect(JSON.parse(init.body as string)).toEqual({ status: 'failed', checks: ['c19', 'c20'], failed: 2, total: 20, where: 'staging', build: SHA, run_url: RUN });
  });

  it('passing run → no request; no heartbeat is ever sent', async () => {
    const fetchImpl = vi.fn();
    expect(await alertOnce(allPass, ctx, PLANNED, 'tester-token', fetchImpl as never)).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('errored run (no results) reports every planned chat failed', () => {
    expect(buildTesterAlert(null, ctx, PLANNED)).toMatchObject({ failed: 20, total: 20, checks: PLANNED });
  });

  it.each([
    ['no token', undefined, undefined, 'WhatsApp alert unavailable (no alert token in this environment).'],
    ['route refuses', 'tok', async () => new Response('', { status: 404 }), 'WhatsApp alert unavailable (the alert route refused it).'],
    ['route unreachable', 'tok', async () => { throw new Error('down'); }, 'WhatsApp alert unavailable (the alert route could not be reached).'],
  ])('%s → summary says unavailable; pass/fail unchanged', async (_l, token, impl, line) => {
    const v = verdict(failing, ctx);
    expect(await alertOnce(failing, ctx, PLANNED, token, (impl ?? vi.fn()) as never)).toBe(line);
    expect(verdict(failing, ctx)).toEqual(v);
  });

  it('refuses a run link that is not a run of this repository', () => {
    expect(() => buildTesterAlert(failing, { ...ctx, runUrl: 'https://example.com/x' }, PLANNED)).toThrow(/Run link/);
  });
});
