/**
 * #1665 r7 S5 — the request-scoped capture labels (run id, business id).
 *  - The run id is read only from a tester inbound id `wamid.convo-tester.<runId>.<rest>` with a
 *    valid run id; anything else is null.
 *  - Labels nest (business inside run keeps the run) and never leak between concurrent requests.
 *  - enterCaptureRunForInbound resets the run id for each inbound message.
 *  - Without the server's AsyncLocalStorage global, labels are null and calls still run.
 */
import { describe, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
// Next.js puts AsyncLocalStorage on globalThis on the server; the capture labels use that global.
Object.assign(globalThis, { AsyncLocalStorage });
import {
  currentCaptureLabels, enterCaptureRunForInbound, inboundMessageIdForRun, runIdFromInboundMessageId,
  withCaptureBusiness, withCaptureRun,
} from '@/lib/bot-capture/capture-context';

const BIZ = '33333333-3333-4333-8333-333333333333';

describe('run id from the inbound message id', () => {
  it.each<[unknown, string | null]>([
    ['wamid.convo-tester.gh-123-1.abc', 'gh-123-1'],
    ['wamid.convo-tester.run_9.x.y', 'run_9'],
    ['wamid.convo-tester.abc', null],
    ['wamid.convo-tester..x', null],
    ['wamid.convo-tester.bad id.x', null],
    [`wamid.convo-tester.${'a'.repeat(65)}.x`, null],
    ['wamid.HBgLMTIwMjU1NTAxMDEVAgARGBI', null],
    [undefined, null],
    [42, null],
  ])('%s → %s', (id, expected) => {
    expect(runIdFromInboundMessageId(id)).toBe(expected);
  });

  it('builds the id the parser reads back, and refuses a malformed run id', () => {
    expect(runIdFromInboundMessageId(inboundMessageIdForRun('gh-1-1', 'u'))).toBe('gh-1-1');
    expect(() => inboundMessageIdForRun('no spaces', 'u')).toThrow(/FAIL-CLOSED/);
  });
});

describe('label scope', () => {
  it('nothing is in force outside a scope', () => {
    expect(currentCaptureLabels()).toEqual({ runId: null, businessId: null });
  });

  it('a business inside a run keeps the run; leaving the scope restores the outer labels', async () => {
    await withCaptureRun('r1', async () => {
      await withCaptureBusiness(BIZ, async () => {
        await Promise.resolve();
        expect(currentCaptureLabels()).toEqual({ runId: 'r1', businessId: BIZ });
      });
      expect(currentCaptureLabels()).toEqual({ runId: 'r1', businessId: null });
    });
    expect(currentCaptureLabels()).toEqual({ runId: null, businessId: null });
  });

  it('concurrent scopes never see each other\u2019s labels', async () => {
    const tick = () => new Promise(r => setTimeout(r, 1));
    const seen = await Promise.all(['a', 'b', 'c'].map(run => withCaptureRun(run, async () => {
      await tick();
      return currentCaptureLabels().runId;
    })));
    expect(seen).toEqual(['a', 'b', 'c']);
  });

  it('enterCaptureRunForInbound sets the run id for each message and resets it for the next', async () => {
    const seen = await (async () => {
      const out: Array<string | null> = [];
      for (const id of ['wamid.convo-tester.r7.x', 'wamid.other', 'wamid.convo-tester.r8.y']) {
        enterCaptureRunForInbound(id);
        await Promise.resolve();
        out.push(currentCaptureLabels().runId);
      }
      return out;
    })();
    expect(seen).toEqual(['r7', null, 'r8']);
  });
});

describe('without the server global (a browser bundle)', () => {
  it('labels are null and every wrapped call still runs', async () => {
    const saved = (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage;
    delete (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage;
    try {
      vi.resetModules();
      const c = await import('@/lib/bot-capture/capture-context');
      c.enterCaptureRunForInbound('wamid.convo-tester.r1.x');
      expect(c.withCaptureRun('r1', () => c.withCaptureBusiness(BIZ, () => c.currentCaptureLabels()))).toEqual({ runId: null, businessId: null });
    } finally {
      Object.assign(globalThis, { AsyncLocalStorage: saved });
      vi.resetModules();
    }
  });
});
