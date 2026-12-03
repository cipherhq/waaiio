/**
 * Refund fix PR 7a (review round 2): Resend's idempotency key, at the Resend
 * client. A mark's email is sent with key "<mark>/<attempt>", so the one retry
 * is a request of its own: when the first attempt failed and the shop owner's
 * address changed, the retry really goes to the new address. A 409
 * invalid_idempotent_request means an email was already sent under that very
 * key (a repeat of the same attempt): reported as already sent, never resent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const r = vi.hoisted(() => {
  process.env.RESEND_API_KEY = ['not', 'a', 'real', 'key'].join('-');
  return {
    sent: [] as { to: string[]; subject: string; key: string | undefined }[],
    /** Keys Resend has delivered within its 24 hours, with the payload they carried. */
    delivered: new Map<string, string>(),
    failNext: 0,
  };
});
vi.mock('resend', () => ({
  Resend: class {
    emails = {
      send: async (payload: { to: string[]; subject: string; html: string }, options?: { idempotencyKey?: string }) => {
        const key = options?.idempotencyKey;
        r.sent.push({ to: payload.to, subject: payload.subject, key });
        const body = JSON.stringify(payload);
        if (key && r.delivered.has(key)) {
          // As Resend: the same key and payload returns the first email; another payload is a 409.
          return r.delivered.get(key) === body
            ? { data: { id: 'email-1' }, error: null }
            : { data: null, error: { name: 'invalid_idempotent_request', statusCode: 409, message: 'different payload' } };
        }
        if (r.failNext > 0) { r.failNext -= 1; return { data: null, error: { name: 'application_error', statusCode: 500, message: 'down' } }; }
        if (key) r.delivered.set(key, body);
        return { data: { id: `email-${r.sent.length}` }, error: null };
      },
    };
  },
}));
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { sendEmail } from '@/lib/email/client';

beforeEach(() => { r.sent.length = 0; r.delivered.clear(); r.failNext = 0; });

describe('Resend idempotency key per attempt', () => {
  it('first attempt fails; the retry (attempt 2) to the owner\'s new address is delivered', async () => {
    r.failNext = 1;
    expect(await sendEmail({ to: 'old@shop.test', subject: 'S', html: '<p>T</p>', noRetry: true, idempotencyKey: 'payout-email-mark/m1/1' }))
      .toMatchObject({ success: false });
    expect(await sendEmail({ to: 'new@shop.test', subject: 'S', html: '<p>T</p>', noRetry: true, idempotencyKey: 'payout-email-mark/m1/2' }))
      .toMatchObject({ success: true });
    expect(r.sent.map((x) => [x.to[0], x.key])).toEqual([['old@shop.test', 'payout-email-mark/m1/1'], ['new@shop.test', 'payout-email-mark/m1/2']]);
    expect([...r.delivered.keys()]).toEqual(['payout-email-mark/m1/2']);
  });

  it('first attempt delivered (its stamp then failed); the retry to a new address is a new key and is delivered, never answered by the first', async () => {
    expect(await sendEmail({ to: 'old@shop.test', subject: 'S', html: '<p>T</p>', noRetry: true, idempotencyKey: 'payout-email-mark/m2/1' })).toMatchObject({ success: true });
    const retry = await sendEmail({ to: 'new@shop.test', subject: 'S', html: '<p>T</p>', noRetry: true, idempotencyKey: 'payout-email-mark/m2/2' });
    expect(retry).toMatchObject({ success: true });
    expect(retry).not.toHaveProperty('alreadySent');
    expect([...r.delivered.keys()]).toEqual(['payout-email-mark/m2/1', 'payout-email-mark/m2/2']);
  });

  it('a repeat of the same attempt: the same payload is answered by Resend, another payload (409) is reported as already sent', async () => {
    const first = { to: 'owner@shop.test', subject: 'S', html: '<p>T</p>', noRetry: true, idempotencyKey: 'payout-email-mark/m3/1' };
    expect(await sendEmail(first)).toMatchObject({ success: true });
    expect(await sendEmail(first)).toMatchObject({ success: true });
    expect(await sendEmail({ ...first, to: 'other@shop.test' })).toEqual({ success: true, alreadySent: true });
    expect([...r.delivered.keys()]).toEqual(['payout-email-mark/m3/1']);
  });
});
