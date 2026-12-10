import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaCloudService } from '@/lib/channels/meta-cloud';
import { register } from '@/lib/channels/own-number-attempt';

/**
 * S9 staging: Meta's register step answered after more than 8 seconds and the 8 s wait cut the connect off
 * ("Meta couldn't set up this number"). The register call now waits up to 60 seconds.
 * AbortSignal.timeout runs on Node's own timers, so it is replaced with one on (fake) setTimeout to run the clock.
 */
describe('own number: Meta register wait', () => {
  const realTimeout = AbortSignal.timeout;
  let waits: number[];

  beforeEach(() => {
    vi.useFakeTimers();
    waits = [];
    AbortSignal.timeout = ((ms: number) => {
      waits.push(ms);
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return controller.signal;
    }) as typeof AbortSignal.timeout;
  });

  afterEach(() => {
    AbortSignal.timeout = realTimeout;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Meta answers `success: true` after `answerMs`, unless the request is cut off first. */
  function metaAnswersAfter(answerMs: number) {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response(JSON.stringify({ success: true }), { status: 200 })), answerMs);
      init.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal?.reason); });
    }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  const cloud = () => new MetaCloudService({ accessToken: 'test-token', phoneNumberId: '1234567890', wabaId: '987654321' });

  it('a register answer after 20 seconds connects (the old 8 s wait refused it)', async () => {
    const fetchMock = metaAnswersAfter(20_000);
    const result = register(cloud(), '123456');
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(result).resolves.toEqual({ ok: true });
    expect(waits).toEqual([60_000]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/1234567890\/register$/);
  });

  it('no answer within 60 seconds is still an unclear result: not refused, so the PIN is kept', async () => {
    metaAnswersAfter(120_000);
    const result = register(cloud(), '123456');
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(result).resolves.toEqual({ ok: false, code: 'meta_register_failed', refused: false });
  });

  it('the wait is 60 seconds', () => {
    expect(MetaCloudService.REGISTER_WAIT_MS).toBe(60_000);
  });
});
