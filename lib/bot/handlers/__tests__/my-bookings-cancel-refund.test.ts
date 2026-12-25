/**
 * #1569 — Notify shops of paid-booking cancellations (guest cancels in chat).
 *
 * Acceptance ledger (#1569@r2):
 * - B1/F2: paid cancel queues a `refund_request` WhatsApp alert with event key
 *   `resv-cancel:<id>`, correct title/reference/detail, deliverNow: false — and
 *   queues even when no success payments row exists (deliberate gate widening).
 * - F3: a dashboard alert row is inserted (type/severity/title/message/metadata
 *   asserted); an insert error is observed and logged, never swallowed.
 * - F4: the owner email goes through notifyOwnerGeneric WITHOUT whatsappAlert,
 *   and guest-derived strings are escaped in emailHtml.
 * - F5/B2: the guest "business has been notified" text is sent only when the
 *   dashboard alert was recorded or the WhatsApp alert was queued; otherwise
 *   the contact-the-business wording is sent.
 * - F1: unpaid cancellation behaviour unchanged, no owner notifications.
 * - F6: the invalid `notifications` insert is gone from the branch.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Module mocks ──
vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    withContext: vi.fn().mockReturnValue({ error: vi.fn() }),
  },
}));

vi.mock('@/lib/errors', () => ({
  safeLogErrorContext: vi.fn().mockReturnValue({}),
}));

vi.mock('@/lib/utils/sanitize', () => ({
  sanitizeFilterValue: vi.fn((v: string) => v),
}));

vi.mock('@/lib/constants', () => ({
  formatCurrency: vi.fn((amount: number) => `₦${amount.toLocaleString()}`),
}));

vi.mock('../transaction-docs', () => ({
  handleTransactionDocument: vi.fn(),
}));

vi.mock('../my-account-menu', () => ({
  routeToMyAccountMenu: vi.fn(),
}));

vi.mock('@/lib/alerts/create-alert', () => ({
  createAlert: vi.fn().mockResolvedValue({ error: null }),
}));

vi.mock('@/lib/merchant-notifications/alerts', () => ({
  queueMerchantAlert: vi.fn().mockResolvedValue(1),
}));

vi.mock('../../flows/shared/notify-owner', () => ({
  notifyOwnerGeneric: vi.fn().mockResolvedValue(undefined),
}));

// Marker implementation so tests can assert esc() was applied to each string.
vi.mock('@/lib/email/templates', () => ({
  esc: vi.fn((s: string) => `ESC(${s})`),
}));

vi.mock('@/lib/whitelabel', () => ({
  getPoweredByHtml: vi.fn(() => ''),
}));

import { createAlert } from '@/lib/alerts/create-alert';
import { queueMerchantAlert } from '@/lib/merchant-notifications/alerts';
import { notifyOwnerGeneric } from '../../flows/shared/notify-owner';
import { logger } from '@/lib/logger';

const RESERVATION_ID = 'r0000000-0000-0000-0000-000000000001';
const BUSINESS_ID = 'biz-00000000-0000-0000-0000-000000000001';
const PAYMENT_ID = 'pay-0000000-0000-0000-0000-000000000001';
const SESSION_ID = 's0000000-0000-0000-0000-000000000001';
const GUEST_PHONE = '+2341234567890';

// ── Supabase mock ──
// Thenable chain: every builder method returns the chain; awaiting the chain
// (or .maybeSingle()) resolves to the configured result.
type ChainResult = { data: unknown; error: unknown };

function makeChain(result: ChainResult) {
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'or', 'in', 'gte', 'order', 'limit', 'update', 'insert', 'delete']) {
    chain[m] = vi.fn().mockReturnValue(chain);
  }
  chain.maybeSingle = vi.fn().mockResolvedValue(result);
  chain.single = vi.fn().mockResolvedValue(result);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  chain.then = (resolve: (v: ChainResult) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
}

function buildSupabase(opts: {
  cancelledRow: Record<string, unknown> | null;
  business?: Record<string, unknown> | null;
  payment?: Record<string, unknown> | null;
}) {
  const reservationsChain = makeChain({ data: opts.cancelledRow ? [opts.cancelledRow] : [], error: null });
  const businessesChain = makeChain({ data: opts.business ?? { name: 'Palm Villa', country_code: 'NG' }, error: null });
  const paymentsChain = makeChain({ data: opts.payment ?? null, error: null });
  const notificationsChain = makeChain({ data: null, error: null });

  const mockFrom = vi.fn().mockImplementation((table: string) => {
    if (table === 'reservations') return reservationsChain;
    if (table === 'businesses') return businessesChain;
    if (table === 'payments') return paymentsChain;
    if (table === 'notifications') return notificationsChain;
    return makeChain({ data: null, error: null });
  });
  const mockRpc = vi.fn().mockResolvedValue({ data: null, error: null });

  return {
    supabase: { from: mockFrom, rpc: mockRpc } as unknown as import('@supabase/supabase-js').SupabaseClient,
    mockFrom,
    mockRpc,
    reservationsChain,
  };
}

const mockSendText = vi.fn().mockResolvedValue(undefined);
const mockMessageSender = {
  sendButtons: vi.fn().mockResolvedValue(undefined),
  sendList: vi.fn().mockResolvedValue(undefined),
} as unknown as import('@/lib/channels/message-sender').MessageSender;
const mockFlowExecutor = {
  execute: vi.fn().mockResolvedValue(undefined),
} as unknown as import('@/lib/bot/flows/executor').FlowExecutor;

function buildSession() {
  return {
    id: SESSION_ID,
    user_id: 'user-001',
    current_step: 'my_bookings',
    session_data: { selected_reservation_id: RESERVATION_ID },
    version: 1,
  } as unknown as import('@/lib/bot/bot-types').BotSession;
}

function paidRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RESERVATION_ID,
    deposit_status: 'paid',
    business_id: BUSINESS_ID,
    reference_code: 'RSV-1234',
    deposit_amount: 25000,
    total_amount: 50000,
    guest_name: 'Bola Adeyemi',
    ...overrides,
  };
}

async function runCancel(supabase: import('@supabase/supabase-js').SupabaseClient) {
  const { handleMyBookings } = await import('@/lib/bot/handlers/my-bookings');
  await handleMyBookings(supabase, mockMessageSender, mockSendText, mockFlowExecutor, buildSession(), GUEST_PHONE, 'cancel_reservation');
}

function sentTexts(): string[] {
  return mockSendText.mock.calls.map((c: unknown[]) => c[1] as string);
}

describe('#1569: paid reservation cancellation notifies the shop', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createAlert).mockResolvedValue({ error: null });
    vi.mocked(queueMerchantAlert).mockResolvedValue(1);
    vi.mocked(notifyOwnerGeneric).mockResolvedValue(undefined);
  });

  // ── B1 / F2 ──
  it('queues a refund_request WhatsApp alert with the reservation event key, deliverNow false', async () => {
    const { supabase } = buildSupabase({ cancelledRow: paidRow(), payment: { id: PAYMENT_ID } });
    await runCancel(supabase);

    expect(queueMerchantAlert).toHaveBeenCalledTimes(1);
    const [, alert, options] = vi.mocked(queueMerchantAlert).mock.calls[0];
    expect(alert).toEqual({
      businessId: BUSINESS_ID,
      kind: 'refund_request',
      eventKey: `resv-cancel:${RESERVATION_ID}`,
      title: 'Booking cancelled — refund needed',
      reference: 'Bola',
      detail: 'Bola cancelled RSV-1234 after paying ₦25,000. A refund is needed. Review it in your dashboard.',
    });
    expect(options).toEqual({ deliverNow: false });
  });

  it('still queues the WhatsApp alert when no success payments row exists (gate widening)', async () => {
    const { supabase } = buildSupabase({ cancelledRow: paidRow(), payment: null });
    await runCancel(supabase);

    expect(queueMerchantAlert).toHaveBeenCalledTimes(1);
    expect(createAlert).toHaveBeenCalledTimes(1);
    // Guest is still told the business was notified
    expect(sentTexts().some(t => t.includes('the business has been notified to process your refund'))).toBe(true);
  });

  it('falls back to "A guest" when the reservation has no guest name', async () => {
    const { supabase } = buildSupabase({ cancelledRow: paidRow({ guest_name: null }) });
    await runCancel(supabase);

    const [, alert] = vi.mocked(queueMerchantAlert).mock.calls[0];
    expect((alert as { reference: string }).reference).toBe('A guest');
  });

  // ── F3 ──
  it('inserts a dashboard alert with the specified fields and metadata (payment found)', async () => {
    const { supabase } = buildSupabase({ cancelledRow: paidRow(), payment: { id: PAYMENT_ID } });
    await runCancel(supabase);

    expect(createAlert).toHaveBeenCalledTimes(1);
    const [, input] = vi.mocked(createAlert).mock.calls[0];
    expect(input).toEqual({
      businessId: BUSINESS_ID,
      type: 'refund_request',
      severity: 'warning',
      title: 'Refund needed — reservation RSV-1234 cancelled',
      message: 'Bola cancelled reservation RSV-1234 after paying ₦25,000. A refund is needed.',
      metadata: {
        reservation_id: RESERVATION_ID,
        payment_id: PAYMENT_ID,
        amount: 25000,
      },
    });
  });

  it('omits payment_id from metadata when no success payments row exists', async () => {
    const { supabase } = buildSupabase({ cancelledRow: paidRow(), payment: null });
    await runCancel(supabase);

    const [, input] = vi.mocked(createAlert).mock.calls[0];
    expect((input as { metadata: Record<string, unknown> }).metadata).toEqual({
      reservation_id: RESERVATION_ID,
      amount: 25000,
    });
  });

  it('uses total_amount when deposit_amount is missing', async () => {
    const { supabase } = buildSupabase({ cancelledRow: paidRow({ deposit_amount: null }) });
    await runCancel(supabase);

    const [, input] = vi.mocked(createAlert).mock.calls[0];
    expect((input as { metadata: Record<string, unknown> }).metadata).toMatchObject({ amount: 50000 });
  });

  it('logs a dashboard alert insert error instead of swallowing it', async () => {
    vi.mocked(createAlert).mockResolvedValue({
      error: { message: 'insert refused' } as import('@supabase/supabase-js').PostgrestError,
    });
    const { supabase } = buildSupabase({ cancelledRow: paidRow() });
    await runCancel(supabase);

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('dashboard alert failed'),
      'insert refused',
    );
  });

  // ── F4 ──
  it('sends the owner email via notifyOwnerGeneric without whatsappAlert, guest strings escaped', async () => {
    const { supabase } = buildSupabase({ cancelledRow: paidRow({ guest_name: '<b>Bola</b> Adeyemi' }) });
    await runCancel(supabase);

    expect(notifyOwnerGeneric).toHaveBeenCalledTimes(1);
    const [opts] = vi.mocked(notifyOwnerGeneric).mock.calls[0];
    expect(opts.businessId).toBe(BUSINESS_ID);
    expect(opts.subject).toBe('Booking cancelled — refund needed');
    // Email is the only channel here: the WhatsApp alert is queued explicitly (F2),
    // so a whatsappAlert here would double-enqueue.
    expect(opts).not.toHaveProperty('whatsappAlert');
    // Guest-derived strings pass through esc() (mocked as ESC(...)) before interpolation.
    expect(opts.emailHtml).toContain('ESC(<b>Bola</b>)');
    expect(opts.emailHtml).not.toContain('<strong><b>Bola</b>');
    expect(opts.emailHtml).toContain('ESC(RSV-1234)');
  });

  // ── F5 / B2 ──
  it('tells the guest the business was notified when the dashboard alert is recorded', async () => {
    vi.mocked(queueMerchantAlert).mockResolvedValue(0); // flag off / nothing queued
    const { supabase } = buildSupabase({ cancelledRow: paidRow() });
    await runCancel(supabase);

    expect(sentTexts().some(t => t.includes('the business has been notified to process your refund'))).toBe(true);
  });

  it('tells the guest the business was notified when only the WhatsApp alert queued', async () => {
    vi.mocked(createAlert).mockResolvedValue({
      error: { message: 'insert refused' } as import('@supabase/supabase-js').PostgrestError,
    });
    vi.mocked(queueMerchantAlert).mockResolvedValue(1);
    const { supabase } = buildSupabase({ cancelledRow: paidRow() });
    await runCancel(supabase);

    expect(sentTexts().some(t => t.includes('the business has been notified to process your refund'))).toBe(true);
  });

  it('tells the guest to contact the business when nothing was recorded or queued', async () => {
    vi.mocked(createAlert).mockResolvedValue({
      error: { message: 'insert refused' } as import('@supabase/supabase-js').PostgrestError,
    });
    vi.mocked(queueMerchantAlert).mockResolvedValue(0);
    const { supabase, mockRpc } = buildSupabase({ cancelledRow: paidRow() });
    await runCancel(supabase);

    const texts = sentTexts();
    expect(texts.some(t => t.includes('We could not notify the business automatically. Please contact them directly about your refund.'))).toBe(true);
    expect(texts.some(t => t.includes('has been notified'))).toBe(false);
    expect(logger.error).toHaveBeenCalled();
    // Session still ends cleanly
    expect(mockRpc).toHaveBeenCalledWith('deactivate_session_atomic', { p_session_id: SESSION_ID });
  });

  it('tells the guest to contact the business when the reservation has no business_id', async () => {
    const { supabase } = buildSupabase({ cancelledRow: paidRow({ business_id: null }) });
    await runCancel(supabase);

    expect(createAlert).not.toHaveBeenCalled();
    expect(queueMerchantAlert).not.toHaveBeenCalled();
    expect(notifyOwnerGeneric).not.toHaveBeenCalled();
    expect(sentTexts().some(t => t.includes('We could not notify the business automatically'))).toBe(true);
    expect(logger.error).toHaveBeenCalled();
  });

  // ── F1 ──
  it('unpaid cancellation keeps the existing message and sends no owner notifications', async () => {
    const { supabase, mockFrom } = buildSupabase({ cancelledRow: paidRow({ deposit_status: 'none' }) });
    await runCancel(supabase);

    expect(sentTexts().some(t => t.includes('Your reservation has been cancelled successfully.'))).toBe(true);
    expect(createAlert).not.toHaveBeenCalled();
    expect(queueMerchantAlert).not.toHaveBeenCalled();
    expect(notifyOwnerGeneric).not.toHaveBeenCalled();
    expect(mockFrom).not.toHaveBeenCalledWith('payments');
  });

  // ── F6 ──
  it('never writes to the notifications table from the cancel branch', async () => {
    const { supabase, mockFrom } = buildSupabase({ cancelledRow: paidRow(), payment: { id: PAYMENT_ID } });
    await runCancel(supabase);

    expect(mockFrom).not.toHaveBeenCalledWith('notifications');
  });

  it('source no longer contains the invalid refund_requested/system notification insert', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.resolve(__dirname, '../my-bookings.ts'), 'utf-8');
    expect(src).not.toContain("'refund_requested'");
    expect(src).not.toContain("from('notifications')");
  });
});
