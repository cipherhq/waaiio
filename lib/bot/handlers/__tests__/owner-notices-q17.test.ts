/**
 * #1193 Q17 = A (Owner 2026-11-29, "Paid for urgent ones"): price accepted → paid template alert as a
 * new order (Sales box); price declined and contract declined → email + dashboard only, no WhatsApp.
 * Real quote-response handler and real contract decline route; database, payment, alert queue and
 * owner-email boundaries are doubles. (Live-chat request: lib/__tests__/cas-008-human-handoff.test.ts.)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ queue: vi.fn(), generic: vi.fn(), notify: vi.fn(), payment: vi.fn(), db: null as any }));
vi.mock('@/lib/merchant-notifications/alerts', () => ({ queueMerchantAlert: h.queue }));
vi.mock('@/lib/bot/flows/shared/notify-owner', () => ({ notifyOwnerGeneric: h.generic }));
vi.mock('@/lib/bot/flows/shared/notifications', () => ({ createNotification: h.notify }));
vi.mock('@/lib/bot/flows/shared/payment', () => ({ initializePayment: h.payment }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
import { handleQuoteResponse } from '@/lib/bot/handlers/quote-response';
import { POST as declineContract } from '@/app/api/contracts/decline/route';

const quoteId = '00000000-0000-4000-8000-000000001193';
const from = '2348011112222';
function quoteDb(rpcResult: Record<string, unknown>) {
  return {
    rpc: vi.fn(async () => ({ data: rpcResult, error: null })),
    from: (table: string) => {
      const row = table === 'quote_requests' ? { tax_snapshot: null, customer_phone: `+${from}` }
        : table === 'businesses' ? { id: 'biz', name: 'Shop', country_code: 'NG', phone: '+2348099999999' } : null;
      const chain: any = { select: () => chain, eq: () => chain, limit: () => chain, single: async () => ({ data: row, error: null }), maybeSingle: async () => ({ data: row, error: null }) };
      return chain;
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.queue.mockResolvedValue(1); h.generic.mockResolvedValue(undefined); h.notify.mockResolvedValue(undefined);
  h.payment.mockResolvedValue({ url: 'https://pay.example/1193' });
});

describe('#1193 Q17 owner notices', () => {
  it('price accepted queues one paid new-order template alert keyed to the order (dedupes with the later paid order)', async () => {
    const db = quoteDb({ accepted: true, order_id: 'order-1', reference_code: 'ORD-1', total: 5000, business_id: 'biz', customer_phone: from });
    const send = vi.fn(async () => {});
    await handleQuoteResponse(db as never, send, from, quoteId, 'accept');
    expect(h.queue).toHaveBeenCalledTimes(1);
    expect(h.queue).toHaveBeenCalledWith(db, expect.objectContaining({
      businessId: 'biz', kind: 'new_order', eventKey: 'new:orders:order-1', source: { table: 'orders', id: 'order-1' }, reference: 'ORD-1' }));
    // The customer is never sent the owner's message; the owner's number gets no free text.
    for (const call of send.mock.calls as unknown as Array<[string, string]>) expect(call[0]).toBe(from);
  });

  it('a retried acceptance does not alert again', async () => {
    const db = quoteDb({ accepted: true, already_accepted: true, order_id: 'order-1', reference_code: 'ORD-1', total: 5000, business_id: 'biz', customer_phone: from });
    await handleQuoteResponse(db as never, vi.fn(async () => {}), from, quoteId, 'accept');
    expect(h.queue).not.toHaveBeenCalled();
  });

  it('price declined is email + dashboard only (no WhatsApp alert)', async () => {
    const db = quoteDb({ rejected: true, business_id: 'biz', customer_name: 'Ada', estimated_subtotal: 4000, quoted_amount: 5000 });
    const send = vi.fn(async () => {});
    await handleQuoteResponse(db as never, send, from, quoteId, 'reject');
    expect(h.queue).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(db, expect.objectContaining({ businessId: 'biz', type: 'quote_declined', channel: 'system' }));
    expect(h.generic).toHaveBeenCalledWith(expect.objectContaining({ businessId: 'biz', subject: 'Price declined' }));
    expect(h.generic.mock.calls[0][0].whatsappAlert).toBeUndefined();
    for (const call of send.mock.calls as unknown as Array<[string, string]>) expect(call[0]).toBe(from);
  });

  it('contract declined is email + dashboard only (no WhatsApp), with the reason, escaped', async () => {
    const updates: unknown[] = [];
    h.db = {
      from: (table: string) => {
        const chain: any = { select: () => chain, eq: () => chain,
          update: (v: unknown) => { updates.push(v); return chain; },
          then: (r: (v: unknown) => unknown) => r({ data: null, error: null }),
          maybeSingle: async () => ({ data: table === 'contracts' ? { id: 'c-1', status: 'pending', token_expires_at: new Date(Date.now() + 864e5).toISOString(), business_id: 'biz', title: 'Lease', signer_name: 'Ada <b>', signer_phone: '+234' } : null, error: null }),
          single: async () => ({ data: null, error: null }) };
        return chain;
      },
    };
    const res = await declineContract(new NextRequest('https://www.waaiio.com/api/contracts/decline', { method: 'POST', body: JSON.stringify({ token: 't', reason: 'Too long' }) }));
    expect(res.status).toBe(200);
    expect(h.notify).toHaveBeenCalledWith(h.db, expect.objectContaining({ businessId: 'biz', type: 'contract_declined', body: expect.stringContaining('Reason: Too long') }));
    const email = h.generic.mock.calls[0][0];
    expect(email).toMatchObject({ businessId: 'biz', subject: 'Contract declined — Lease' });
    expect(email.emailHtml).toContain('Ada &lt;b&gt;');
    expect(email.whatsappAlert).toBeUndefined();
    expect(h.queue).not.toHaveBeenCalled();
  });
});
