/**
 * The shop's "transfer proof received" notification shows the AI receipt check
 * as a hint (Owner wording 2026-12-15, SEC-006): no tick, and a reminder to check
 * the bank app. The real payment and scheduling flows are driven with a receipt
 * screenshot; the receipt reader, proof RPC and notification writer are faked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ matched: true, notify: vi.fn() }));
vi.mock('@/lib/bot/receipt-ocr', () => ({
  analyzeReceipt: vi.fn(async () => ({ amount: 5000, reference: 'WA-1234', senderName: null, bankName: null, date: null, confidence: 0.9, rawText: '' })),
  receiptMatchesExpected: vi.fn(() => h.matched),
}));
vi.mock('@/lib/constants', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  formatCurrency: (a: number) => `NGN ${a}`,
  getCurrencyCode: () => 'NGN',
}));
vi.mock('@/lib/bot/flows/shared/notifications', () => ({ createNotification: h.notify }));
vi.mock('@/lib/bot/flows/shared/notify-owner', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  notifyOwnerNewPayment: vi.fn(async () => undefined),
}));
vi.mock('@/lib/bot/flows/shared/bank-transfer', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  submitTransferProof: vi.fn(async () => ({ submitted: true })),
}));

import { paymentFlow } from '@/lib/bot/flows/payment.flow';
import { schedulingFlow } from '@/lib/bot/flows/scheduling.flow';
import { aiReceiptCheckLine } from '@/lib/bot/flows/shared/ai-receipt-check';
import type { FlowContext } from '@/lib/bot/flows/types';

const MATCH = 'AI check: amount and reference match. Check your bank app before you confirm.';
const NO_MATCH = "AI check: couldn't match";

function ctx(): FlowContext {
  return {
    from: '2348012345678',
    mediaType: 'image',
    mediaUrl: 'https://example.test/receipt.png',
    business: { id: 'biz-1', name: 'QA Shop', country_code: 'NG' },
    sender: { sendText: vi.fn(async () => undefined), sendButtons: vi.fn(async () => undefined) },
    supabase: {},
    t: async (s: string) => s,
    copyLang: 'en',
    session: { session_data: {
      bank_transfer_reference: 'WA-1234', bank_transfer_amount: 5000, service_name: 'Haircut',
      booking_id: 'bk-1', first_name: 'Ada', bank_transfer_offered: true,
    } },
  } as unknown as FlowContext;
}

async function notificationBody(flow: typeof paymentFlow, stepId: string): Promise<string> {
  const step = flow.steps.find((s) => s.id === stepId)!;
  await step.validate('', ctx());
  await vi.waitFor(() => expect(h.notify).toHaveBeenCalled());
  return (h.notify.mock.calls[0][1] as { body: string }).body;
}

beforeEach(() => { h.notify.mockReset(); h.notify.mockResolvedValue(undefined); });

describe('AI receipt check line in the transfer-proof notification', () => {
  it('pins the approved words', () => {
    expect(aiReceiptCheckLine(true)).toBe(MATCH);
    expect(aiReceiptCheckLine(false)).toBe(NO_MATCH);
  });

  for (const [name, flow, stepId] of [['payment', paymentFlow, 'await_payment'], ['scheduling', schedulingFlow, 'payment']] as const) {
    it(`${name} flow: matched receipt → hint with bank-app reminder, no tick, rest of body unchanged`, async () => {
      h.matched = true;
      const body = await notificationBody(flow, stepId);
      expect(body).toContain(MATCH);
      expect(body).not.toMatch(/✅|Receipt fields/);
      expect(body).toMatch(/^Transfer proof received from Ada for .+\. Ref: WA-1234\. /);
      expect(body.endsWith('\n\nConfirm in Dashboard → Pending Transfers.')).toBe(true);
    });

    it(`${name} flow: not matched → "couldn't match"`, async () => {
      h.matched = false;
      const body = await notificationBody(flow, stepId);
      expect(body).toContain(`Ref: WA-1234. ${NO_MATCH}\n\nConfirm in Dashboard → Pending Transfers.`);
      expect(body).not.toMatch(/⚠️|Receipt fields/);
    });
  }
});
