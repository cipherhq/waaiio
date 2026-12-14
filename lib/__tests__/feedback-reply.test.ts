/**
 * Feedback page reply (Owner 2026-12-14, feedback-reply fix; M620). Real route and real sendFeedbackReply over an
 * in-memory customer_feedback table. Stubbed: the signed-in check, the channel, the suspension and consent reads
 * (their own tests cover them), and the own-number reason helper.
 *
 *   inside the window   sent through the resolved channel as a service reply; recorded 'sent'
 *   blocked customer    suspended (#1103) or opted out / no consent: never sent; recorded not_sent/not_permitted
 *   window closed       WhatsApp refuses (131047): not sent, the Chat inbox's 24-hour line; recorded window_closed
 *   ownership           owner check required; another business's row is 404; a refused owner check sends nothing
 *   twice               an already sent reply is never sent again; a live claim by another request is not stolen
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { MetaApiError } from '@/lib/channels/meta-api-error';

type Row = Record<string, unknown>;
const H = vi.hoisted(() => ({
  rows: [] as Row[],
  send: vi.fn(),
  suspended: vi.fn(),
  permitted: vi.fn(),
  reason: vi.fn(),
  resolved: { current: null as unknown },
  auth: vi.fn(),
}));

/** customer_feedback in memory: eq filters, the route's one or() claim, update, select, maybeSingle. */
function fakeDb() {
  return {
    from(table: string) {
      if (table !== 'customer_feedback') throw new Error(`unexpected table ${table}`);
      const filters: Array<[string, unknown]> = [];
      let claim: string | null = null;
      let patch: Row | null = null;
      let selected = false;
      const claimable = (r: Row) => {
        const stale = /response_status_at\.lt\."([^"]+)"/.exec(claim!)![1];
        return r.response_status == null || r.response_status === 'not_sent'
          || (r.response_status === 'sending' && String(r.response_status_at) < stale);
      };
      const run = () => {
        const hit = H.rows.filter(r => filters.every(([k, v]) => r[k] === v) && (!claim || claimable(r)));
        if (patch) {
          hit.forEach(r => Object.assign(r, patch));
          return { data: selected ? hit.map(r => ({ id: r.id })) : null, error: null };
        }
        return { data: hit.map(r => ({ ...r })), error: null };
      };
      const q: Record<string, unknown> = {
        select: () => { selected = true; return q; },
        eq: (k: string, v: unknown) => { filters.push([k, v]); return q; },
        or: (s: string) => { claim = s; return q; },
        update: (p: Row) => { patch = p; return q; },
        maybeSingle: async () => ({ data: run().data?.[0] ?? null, error: null }),
        then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, bad),
      };
      return q;
    },
  };
}

vi.mock('@/lib/api-auth', () => ({ authenticateRequest: H.auth }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/customer-suspension', () => ({ blocksReminder: H.suspended }));
vi.mock('@/lib/merchants/recipient-permission', () => ({ hasRecipientPermission: H.permitted, RECIPIENT_POLICY: 'Cold messaging is not allowed.' }));
vi.mock('@/lib/channels/own-number-shop', () => ({ sendRefusalReason: H.reason }));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class { async resolveByBusinessId() { return H.resolved.current; } },
}));

import { POST } from '@/app/api/feedback/reply/route';
import { WINDOW_CLOSED } from '@/lib/own-number-words';
import { REPLY_FAILURES } from '@/lib/feedback/reply-words';

const SHOP = '11111111-1111-4111-8111-111111111111';
const OTHER_SHOP = '22222222-2222-4222-8222-222222222222';
const FEEDBACK = '33333333-3333-4333-8333-333333333333';
const OTHER_FEEDBACK = '44444444-4444-4444-8444-444444444444';

const call = (body: object = {}) => POST(new NextRequest('https://x.test/api/feedback/reply', {
  method: 'POST', body: JSON.stringify({ businessId: SHOP, feedbackId: FEEDBACK, reply: '  Thank you, Ada!  ', ...body }),
}));
const row = (id = FEEDBACK) => H.rows.find(r => r.id === id)!;

beforeEach(() => {
  H.rows = [
    { id: FEEDBACK, business_id: SHOP, customer_phone: '+2348012345678', business_response: null, responded_at: null, response_status: null, response_failure: null, response_status_at: null },
    { id: OTHER_FEEDBACK, business_id: OTHER_SHOP, customer_phone: '+2348099999999', business_response: null, responded_at: null, response_status: null, response_failure: null, response_status_at: null },
  ];
  H.send.mockReset().mockResolvedValue({ success: true, messageId: 'wamid.1' });
  H.suspended.mockReset().mockResolvedValue(false);
  H.permitted.mockReset().mockResolvedValue(true);
  H.reason.mockReset().mockResolvedValue(null);
  H.resolved.current = { channel: { id: 'ch-1' }, sender: { sendText: H.send } };
  H.auth.mockReset().mockImplementation(async (_req: unknown, opts: { body: { businessId: string } }) =>
    ({ user: { id: 'owner' }, businessId: opts.body.businessId, service: fakeDb() }));
});

describe('inside the 24-hour window', () => {
  it('sends the trimmed reply through the resolved channel as a service reply, and records it as sent', async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ delivered: true });
    expect(H.send).toHaveBeenCalledTimes(1);
    expect(H.send).toHaveBeenCalledWith({ to: '2348012345678', text: 'Thank you, Ada!', messageCategory: 'service', billingPurpose: 'staff_chat' });
    expect(row()).toMatchObject({ business_response: 'Thank you, Ada!', response_status: 'sent', response_failure: null });
    expect(row().responded_at).toBeTruthy();
    expect(H.suspended).toHaveBeenCalledWith(expect.anything(), '2348012345678');
    expect(H.permitted).toHaveBeenCalledWith(expect.anything(), SHOP, '2348012345678', 'utility');
  });

  it('a reply refused earlier can be sent again', async () => {
    Object.assign(row(), { business_response: 'old', response_status: 'not_sent', response_failure: 'window_closed' });
    expect((await call()).status).toBe(200);
    expect(row()).toMatchObject({ business_response: 'Thank you, Ada!', response_status: 'sent', response_failure: null });
  });

  it('a reply saved before this fix (text, no status) was never sent, so it can be sent now', async () => {
    Object.assign(row(), { business_response: 'saved only', responded_at: '2026-11-01T00:00:00Z' });
    expect((await call()).status).toBe(200);
    expect(H.send).toHaveBeenCalledTimes(1);
    expect(row().response_status).toBe('sent');
  });
});

describe('blocked customer: never messaged', () => {
  it('suspended (#1103): not sent, no channel resolved, and the reason given is the plain consent line', async () => {
    H.suspended.mockResolvedValue(true);
    const res = await call();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ delivered: false, code: 'not_permitted', error: 'Cold messaging is not allowed.' });
    expect(H.send).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ business_response: 'Thank you, Ada!', response_status: 'not_sent', response_failure: 'not_permitted', responded_at: null });
  });

  it('opted out or no consent: not sent', async () => {
    H.permitted.mockResolvedValue(false);
    const res = await call();
    expect(res.status).toBe(403);
    expect((await res.json()).delivered).toBe(false);
    expect(H.send).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ response_status: 'not_sent', response_failure: 'not_permitted' });
  });
});

describe('window closed: no template fits, so the reply is not sent and the shop is told why', () => {
  it('WhatsApp refuses outside the window: the Chat inbox 24-hour line, recorded window_closed', async () => {
    const refused = new MetaApiError('closed', 400, 131047);
    H.send.mockRejectedValue(refused);
    H.reason.mockResolvedValue('window_closed');
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ delivered: false, code: 'window_closed', error: WINDOW_CLOSED });
    expect(H.reason).toHaveBeenCalledWith(expect.anything(), SHOP, 'ch-1', '2348012345678', refused);
    expect(row()).toMatchObject({ response_status: 'not_sent', response_failure: 'window_closed', responded_at: null });
  });

  it('window closed even when the own-number read fails (reason helper gives null)', async () => {
    H.send.mockRejectedValue(new MetaApiError('closed', 400, 131047));
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('window_closed');
  });

  it('own number the customer has not messaged yet: says so', async () => {
    H.send.mockRejectedValue(new MetaApiError('closed', 400, 131047));
    H.reason.mockResolvedValue('not_messaged_yet');
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('not_messaged_yet');
    expect(row().response_failure).toBe('not_messaged_yet');
  });

  it('over the free replies with no credit: top up, recorded reply_limit', async () => {
    H.send.mockRejectedValue(new Error('Financial authorization denied: reply_limit_no_credit'));
    const res = await call();
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ delivered: false, code: 'reply_limit', error: 'Top up to keep replying' });
  });

  it('any other failure or a refused delivery: not sent, generic line', async () => {
    H.send.mockResolvedValue({ success: false });
    const res = await call();
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe('send_failed');
    expect(row().response_status).toBe('not_sent');
  });

  it('no channel: not sent', async () => {
    H.resolved.current = null;
    const res = await call();
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('no_channel');
  });
});

describe('ownership', () => {
  it('asks for the business owner check on the posted businessId', async () => {
    await call();
    expect(H.auth).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ requireBusinessOwnership: true }));
  });

  it('a refused owner check sends and records nothing', async () => {
    H.auth.mockResolvedValue(NextResponse.json({ error: 'Forbidden: you do not own this business' }, { status: 403 }));
    const res = await call({ businessId: OTHER_SHOP });
    expect(res.status).toBe(403);
    expect(H.send).not.toHaveBeenCalled();
    expect(row(OTHER_FEEDBACK).response_status).toBeNull();
  });

  it("another business's feedback id is not found, even for a signed-in owner: nothing sent or written", async () => {
    const res = await call({ feedbackId: OTHER_FEEDBACK });
    expect(res.status).toBe(404);
    expect(H.send).not.toHaveBeenCalled();
    expect(row(OTHER_FEEDBACK)).toMatchObject({ business_response: null, response_status: null });
  });

  it('bad input is refused before the owner check', async () => {
    expect((await call({ reply: '   ' })).status).toBe(400);
    expect((await call({ feedbackId: 'not-a-uuid' })).status).toBe(400);
    expect((await call({ reply: 'x'.repeat(4097) })).status).toBe(400);
    expect(H.auth).not.toHaveBeenCalled();
  });
});

describe('never sent twice', () => {
  it('already sent: refused, not sent again', async () => {
    Object.assign(row(), { business_response: 'first', response_status: 'sent' });
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('already_sent');
    expect(H.send).not.toHaveBeenCalled();
    expect(row().business_response).toBe('first');
  });

  it('another request is sending right now: not taken over', async () => {
    Object.assign(row(), { response_status: 'sending', response_status_at: new Date().toISOString() });
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('in_progress');
    expect(H.send).not.toHaveBeenCalled();
  });

  it('a claim left by a request that died over 10 minutes ago can be taken', async () => {
    Object.assign(row(), { response_status: 'sending', response_status_at: new Date(Date.now() - 11 * 60_000).toISOString() });
    expect((await call()).status).toBe(200);
    expect(row().response_status).toBe('sent');
  });
});

describe('failure codes', () => {
  it('equal the CHECK in migration 620', async () => {
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync('supabase/migrations/620_feedback_reply_status.sql', 'utf8');
    const listed = /response_failure IN \(([^)]*)\)/.exec(sql)![1].match(/'([a-z_]+)'/g)!.map(s => s.slice(1, -1));
    expect(listed).toEqual([...REPLY_FAILURES]);
  });
});
