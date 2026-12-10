/**
 * Own number left by its shop (S9 §28, Owner 2026-12-10, option A): the payment-success page's
 * "Return to WhatsApp" button for a WhatsApp payment that started on a number the shop has since left.
 *
 * Renders the real server page on an in-memory database. The channel row has the real post-leave shape
 * (M596 private.own_number_retire: inactive, disconnected, phone_number NULL, Meta phone id and key kept),
 * so the page can only get the number from the database. svc_own_number_pass_digits (M610, proven against
 * PostgreSQL in own-number-pass-digits-610.pg.test.ts) is answered by a stand-in: the retirement record's
 * digits while the pass is open, NULL otherwise. Inside the pass the button opens the left number, the chat
 * the receipt arrived in; after the pass, for another shop's retired number, or when the answer cannot be
 * read, the page fails closed as before.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryDb } from './helpers/memory-db';

const BIZ = '7e570000-0000-4000-8000-000000000006';
const OTHER_BIZ = '7e570000-0000-4000-8000-000000000004';
const LEFT_CH = '3af06da2-ab14-4945-805d-926ea5243ee9';
const LEFT_PHONE = '17258888840';

type Row = Record<string, unknown>;
const H = vi.hoisted(() => ({
  db: null as unknown,
  paymentBiz: '' as string,
  retirements: [] as Array<{ channel_id: string; business_id: string; usable_until: string; digits: string }>,
  passError: false,
  passCalls: [] as Array<Record<string, unknown>>,
  warn: vi.fn(),
}));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => H.db }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: H.warn, error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/components/ReturnToWhatsApp', () => ({ ReturnToWhatsApp: function ReturnToWhatsApp() { return null; } }));
vi.mock('@/lib/payments/reconcile', () => ({ reconcilePayment: vi.fn() }));
vi.mock('@/lib/payments/payment-success-helpers', () => ({
  reconcileAndConfirm: async () => ({ confirmed: true }),
  getConfirmationMessage: () => 'ok',
}));
vi.mock('@/lib/payments/payment-success-resolver', () => ({
  resolvePaymentFromRef: async () => ({
    path: 'test',
    payment: {
      id: 'p1', business_id: H.paymentBiz, booking_id: null,
      metadata: { _confirmation_origin: 'whatsapp', _inbound_channel_id: LEFT_CH },
      businesses: { phone: '15550000000', name: 'Austin', country_code: 'US', subscription_tier: 'free' },
    },
  }),
}));

beforeEach(() => {
  H.paymentBiz = BIZ;
  H.retirements = [];
  H.passError = false;
  H.passCalls = [];
  H.warn.mockClear();
});

/** M610's answer: the record's digits while M593's pass is open for this channel and shop, else NULL. */
function passDigits(channels: Row[], args: Record<string, unknown>): { data: unknown; error: unknown } {
  H.passCalls.push(args);
  if (H.passError) return { data: null, error: { message: 'boom' } };
  const r = H.retirements.find(x => x.channel_id === args.p_channel_id && x.business_id === args.p_business_id);
  const ch = r && channels.find(c => c.id === r.channel_id);
  const open = !!ch && ch.business_id === r!.business_id && ch.is_active === false && Date.now() < Date.parse(r!.usable_until);
  return { data: open ? r!.digits : null, error: null };
}

function findReturn(node: unknown): { found: boolean; phone?: string } {
  if (!node || typeof node !== 'object') return { found: false };
  if (Array.isArray(node)) {
    for (const child of node) { const r = findReturn(child); if (r.found) return r; }
    return { found: false };
  }
  const el = node as { type?: { name?: string }; props?: { phone?: string; children?: unknown } };
  if (el.type?.name === 'ReturnToWhatsApp') return { found: true, phone: el.props?.phone };
  return findReturn(el.props?.children);
}

function hasText(node: unknown, text: string): boolean {
  if (typeof node === 'string') return node.includes(text);
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(n => hasText(n, text));
  return hasText((node as { props?: { children?: unknown } }).props?.children, text);
}

async function render(channel: Row) {
  const channels = [channel];
  const client = createMemoryDb({
    businesses: [{ id: BIZ, assigned_channel_id: '1f3d8f48-acfb-4c4a-b788-5cc815f19173', whatsapp_channel_id: null }],
    whatsapp_channels: channels,
  }) as unknown as Record<string, unknown>;
  client.rpc = async (name: string, args: Record<string, unknown>) =>
    name === 'svc_own_number_pass_digits' ? passDigits(channels, args) : { data: null, error: { message: `unexpected rpc ${name}` } };
  H.db = client;
  const { default: PaymentSuccessPage } = await import('@/app/payment-success/page');
  const tree = await PaymentSuccessPage({ searchParams: Promise.resolve({ ref: 'cs_test_1' }) });
  return { button: findReturn(tree), manual: hasText(tree, 'Please return to your WhatsApp conversation manually.') };
}

/** The row exactly as M596 leaves it after a leave: digits cleared, Meta phone id and key kept. */
const leftChannel = (owner = BIZ): Row => ({
  id: LEFT_CH, phone_number: null, phone_number_id: '1521555311036607', is_active: false, connection_status: 'disconnected',
  connection_method: 'embedded_signup', business_id: owner, channel_type: 'dedicated',
});
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

describe('payment-success Return to WhatsApp after the shop left its own number', () => {
  it('inside the 30-day pass: the button opens the left number, the chat the receipt arrived in', async () => {
    H.retirements = [{ channel_id: LEFT_CH, business_id: BIZ, usable_until: inDays(29), digits: LEFT_PHONE }];
    const { button, manual } = await render(leftChannel());
    expect(button).toEqual({ found: true, phone: LEFT_PHONE });
    expect(manual).toBe(false);
    expect(H.passCalls).toEqual([{ p_channel_id: LEFT_CH, p_business_id: BIZ }]);
    expect(H.warn).not.toHaveBeenCalled();
  });

  it('after usable_until: fails closed with the manual message, no button', async () => {
    H.retirements = [{ channel_id: LEFT_CH, business_id: BIZ, usable_until: inDays(-1), digits: LEFT_PHONE }];
    const { button, manual } = await render(leftChannel());
    expect(button.found).toBe(false);
    expect(manual).toBe(true);
    expect(H.warn).toHaveBeenCalledWith(expect.stringContaining('#230: exact-origin channel unavailable'), expect.anything());
  });

  it("another shop's retired number: fails closed and never asks for that shop's pass", async () => {
    H.retirements = [{ channel_id: LEFT_CH, business_id: OTHER_BIZ, usable_until: inDays(29), digits: LEFT_PHONE }];
    const { button, manual } = await render(leftChannel(OTHER_BIZ));
    expect(button.found).toBe(false);
    expect(manual).toBe(true);
    expect(H.passCalls).toEqual([]);
  });

  it('inactive number this shop never left (no record): fails closed as before', async () => {
    const { button, manual } = await render(leftChannel());
    expect(button.found).toBe(false);
    expect(manual).toBe(true);
  });

  it('the number cannot be read: fails closed', async () => {
    H.retirements = [{ channel_id: LEFT_CH, business_id: BIZ, usable_until: inDays(29), digits: LEFT_PHONE }];
    H.passError = true;
    const { button, manual } = await render(leftChannel());
    expect(button.found).toBe(false);
    expect(manual).toBe(true);
  });

  it('an active origin number: unchanged, the button opens it and no pass is asked', async () => {
    const { button } = await render({ ...leftChannel(), is_active: true, connection_status: 'active', phone_number: LEFT_PHONE });
    expect(button).toEqual({ found: true, phone: LEFT_PHONE });
    expect(H.passCalls).toEqual([]);
  });
});
