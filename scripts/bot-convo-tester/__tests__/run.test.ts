/** #1665 r7 F3, F14, F16, S10, S14, B4: the staging run's command-line entry (scripts/bot-convo-tester/run.ts). */
import { describe, expect, it, vi } from 'vitest';
import { runTester, type RunTools } from '../run';
import { CHATS } from '../chats';
import type { ChatResult, ChatScript } from '../types';

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const RUN_URL = 'https://github.com/cipherhq/waaiio/actions/runs/123';
const ENV = {
  STAGING_URL: 'https://staging.waaiio.com', DEPLOYMENT_SHA: SHA, CANARY: 'false', RUN_ID: '123-1', RUN_URL,
  CONVO_TESTER_SIGNING_KEY: 'k', BOT_CAPTURE_READ_TOKEN_CONVO_TESTER: 'r', CONVO_TESTER_PHONE_NUMBER_ID: '999',
  ROBOT_ALERT_TOKEN_CONVO_TESTER: 't', GITHUB_STEP_SUMMARY: 'summary.md', GITHUB_OUTPUT: 'out.txt', CONVO_TESTER_ARTIFACT: 'run.json',
};

const result = (c: ChatScript, r: ChatResult['result'] = 'passed', step?: number): ChatResult =>
  ({ id: c.id, area: c.area, shop: c.shop, title: c.title, result: r, ...(step ? { step, reason: 'missing an id x' } : {}), transcript: [] });

function tools(opts: { deployed?: string; outcome?: (c: ChatScript) => ChatResult } = {}) {
  const files: Record<string, string> = {};
  const ran: string[][] = [];
  const t = {
    verifyIdentity: vi.fn(async (_o: string, sha: string) => {
      if ((opts.deployed ?? SHA) !== sha) throw new Error('FAIL-CLOSED: Deployed SHA does not match');
      return { sha };
    }),
    fetch: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ captures: [] }) })),
    alertFetch: vi.fn(async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
    payer: { pay: vi.fn(async () => {}), close: vi.fn(async () => {}) },
    write: (p: string, s: string) => { files[p] = s; },
    append: (p: string, s: string) => { files[p] = (files[p] ?? '') + s; },
    runChats: vi.fn(async (chats: ChatScript[]) => { ran.push(chats.map(c => c.id)); return chats.map(c => (opts.outcome ?? (x => result(x)))(c)); }),
  };
  return { t: t as unknown as RunTools & typeof t, files, ran };
}

const alertBodies = (t: { alertFetch: unknown }) =>
  (t.alertFetch as ReturnType<typeof vi.fn>).mock.calls.map(c => JSON.parse(String((c[1] as RequestInit).body)) as { checks: string[]; failed: number; total: number; build: string });

describe('runTester', () => {
  it('passing run: c01–c20 in order, exit 0, a summary and artifact, no alert and no issue', async () => {
    const { t, files, ran } = tools();
    const out = await runTester(ENV, t);
    expect(out.exitCode).toBe(0);
    expect(ran).toEqual([CHATS.map(c => c.id)]);
    expect(t.verifyIdentity).toHaveBeenCalledWith('https://staging.waaiio.com/', SHA);
    expect(files['summary.md']).toContain('Run passed.');
    expect(JSON.parse(files['run.json'])).toMatchObject({ label: 'RUN', build: SHA, passed: true });
    expect(files['out.txt']).toBeUndefined();
    expect(t.alertFetch).not.toHaveBeenCalled();
    expect(t.payer.close).toHaveBeenCalledTimes(1);
  });

  it('failing run: exit 1, exactly one alert naming only the failing chats, and one issue title', async () => {
    const { t, files } = tools({ outcome: c => result(c, c.id === 'c03' || c.id === 'c12' ? 'failed' : 'passed', 2) });
    const out = await runTester(ENV, t);
    expect(out.exitCode).toBe(1);
    expect(alertBodies(t)).toEqual([expect.objectContaining({ checks: ['c03', 'c12'], failed: 2, total: 20, build: SHA })]);
    expect(files['out.txt']).toBe(`issue_title=Bot convo tester: 2 failing chats @ ${SHA.slice(0, 8)}\n`);
    expect(files['summary.md']).toContain('Run failed: 2 of 20 chats did not pass.');
  });

  it('F3: a deployed build that is not the input SHA stops the run before any message; the error is reported once', async () => {
    const { t, files } = tools({ deployed: OTHER_SHA });
    const out = await runTester(ENV, t);
    expect(out.exitCode).toBe(1);
    expect(t.runChats).not.toHaveBeenCalled();
    expect(t.fetch).not.toHaveBeenCalled();
    expect(files['summary.md']).toContain('Run error before the chats finished: FAIL-CLOSED: Deployed SHA does not match');
    expect(alertBodies(t)).toEqual([expect.objectContaining({ failed: 20, total: 20 })]);
    expect(files['out.txt']).toBe(`issue_title=Bot convo tester: 20 failing chats @ ${SHA.slice(0, 8)}\n`);
  });

  it('F3: refuses a production or other target, and a short SHA, before the identity check', async () => {
    for (const env of [{ ...ENV, STAGING_URL: 'https://www.waaiio.com' }, { ...ENV, STAGING_URL: 'https://staging.waaiio.com.evil.example' }, { ...ENV, DEPLOYMENT_SHA: 'abc1234' }]) {
      const { t } = tools();
      expect((await runTester(env, t)).exitCode).toBe(1);
      expect(t.verifyIdentity).not.toHaveBeenCalled();
      expect(t.runChats).not.toHaveBeenCalled();
    }
  });

  it('fails closed when a key, token or the phone number id is missing, before any message', async () => {
    for (const name of ['CONVO_TESTER_SIGNING_KEY', 'BOT_CAPTURE_READ_TOKEN_CONVO_TESTER', 'CONVO_TESTER_PHONE_NUMBER_ID']) {
      const { t, files } = tools();
      expect((await runTester({ ...ENV, [name]: '' }, t)).exitCode).toBe(1);
      expect(t.runChats).not.toHaveBeenCalled();
      expect(files['summary.md']).toContain(`BLOCKED: ${name} is not set`);
    }
  });

  it('B4 canary: c00 runs first; the run passes only when c00 fails at its step; never an issue or an alert', async () => {
    const caught = tools({ outcome: c => result(c, c.id === 'c00' ? 'failed' : 'passed', 1) });
    const out = await runTester({ ...ENV, CANARY: 'true' }, caught.t);
    expect(caught.ran[0][0]).toBe('c00');
    expect(out.exitCode).toBe(0);
    expect(caught.files['summary.md']).toContain('CANARY: c00 failed as designed.');

    const missed = tools();
    expect((await runTester({ ...ENV, CANARY: 'true' }, missed.t)).exitCode).toBe(1);
    expect(missed.files['summary.md']).toContain('c00 was NOT caught');

    for (const run of [caught, missed, tools({ outcome: c => result(c, c.id === 'c05' ? 'failed' : 'passed', 3) })]) {
      if (run !== caught && run !== missed) await runTester({ ...ENV, CANARY: 'true' }, run.t);
      expect(run.t.alertFetch).not.toHaveBeenCalled();
      expect(run.files['out.txt']).toBeUndefined();
      expect(JSON.parse(run.files['run.json']).label).toBe('CANARY');
    }
  });

  it('a normal run never includes the canary chat, and an unexpected CANARY value fails closed', async () => {
    const { t, ran } = tools();
    await runTester(ENV, t);
    expect(ran[0]).not.toContain('c00');
    const bad = tools();
    expect((await runTester({ ...ENV, CANARY: 'yes' }, bad.t)).exitCode).toBe(1);
    expect(bad.t.runChats).not.toHaveBeenCalled();
  });

  it('the staging run pays with the checkout payer and records in-process-only turns as skipped in the summary', async () => {
    const c12 = CHATS.find(c => c.id === 'c12')!;
    const { t, files } = tools({ outcome: c => c.id === 'c12'
      ? { ...result(c), transcript: [{ step: 11, sent: { kind: 'pay', card: 'expire' }, replies: [], skipped: 'in-process only' }] }
      : result(c) });
    await runTester(ENV, t);
    const deps = (t.runChats as ReturnType<typeof vi.fn>).mock.calls[0][1] as { pay: unknown };
    expect(deps.pay).toBe(t.payer.pay);
    expect((t.runChats as ReturnType<typeof vi.fn>).mock.calls[0][2]).toEqual({ inProcess: false });
    expect(files['summary.md']).toContain(`Skipped here (in-process only, proven by the in-process harness): ${c12.id} step 11.`);
  });
});
