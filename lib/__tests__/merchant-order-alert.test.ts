/**
 * Rich new-order merchant alert (Owner approved 2026-12-10). Real delivery + order-alert modules;
 * the database, channel resolver and Meta sender are doubles. Filters are applied by the double,
 * so a read that forgets its business scope finds nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ resolve: vi.fn(), sendTemplate: vi.fn(), getTemplates: vi.fn() }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { resolveByChannelIdForBusiness = mocks.resolve; } }));
import { deliverMerchantNotification, templateParam, v1TemplateParams } from '@/lib/merchant-notifications/delivery';
import {
  ORDER_ALERT_PARAM_MAX, ORDER_ALERT_TEMPLATE_DEFINITION, customerFirstName, itemsLine, lintTemplateDefinition, loadOrderAlertParams, shopNameForHeading,
  type TemplateDefinition,
} from '@/lib/merchant-notifications/order-alert';
import type { MerchantNotificationDelivery } from '@/lib/merchant-notifications/types';

type Row = Record<string, unknown>;
const BIZ = 'biz-a', OTHER = 'biz-b', ORDER = 'order-1';
let tables: Record<string, Row[]>;
let failTable: string | null;

function makeDb() {
  const rpc = vi.fn(async (name: string) => ({ data: name === 'svc_fence_merchant_alert' ? { dispatched: true, config_version_id: 'cfg', cost_minor: 1300, currency: 'NGN' } : true, error: null }));
  const from = vi.fn((table: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    const result = () => failTable === table ? { data: null, error: { message: 'down' } } : { data: (tables[table] ?? []).filter(r => filters.every(f => f(r))), error: null };
    const q: any = {
      select: () => q,
      eq: (c: string, v: unknown) => { filters.push(r => r[c] === v); return q; },
      in: (c: string, v: unknown[]) => { filters.push(r => v.includes(r[c])); return q; },
      limit: () => q,
      maybeSingle: async () => { const r = result(); return r.error ? r : { data: r.data![0] ?? null, error: null }; },
      single: async () => { const r = result(); return r.error ? r : { data: r.data![0] ?? null, error: r.data![0] ? null : { message: 'none' } }; },
      then: (ok: (v: unknown) => unknown) => Promise.resolve(result()).then(ok),
    };
    return q;
  });
  return { from, rpc } as any;
}
const order = (over: Row = {}): Row => ({
  id: ORDER, business_id: BIZ, reference_code: 'WA-OR-5988', status: 'confirmed', total_amount: 12500, user_id: 'u1',
  notes: null, delivery_address: '12 Admiralty Way', delivery_zone_name: 'Lekki Phase 1', dropoff_address: null,
  payment_due: null, balance_amount: 0, balance_paid_at: null, ...over,
});
function seed(over: Row = {}) {
  tables = {
    businesses: [{ id: BIZ, name: 'Mama Put Kitchen', country_code: 'NG' }],
    orders: [order(over)],
    order_items: [
      { order_id: ORDER, product_id: 'p1', quantity: 2, variant_label: null },
      { order_id: ORDER, product_id: 'p2', quantity: 1, variant_label: 'large' },
    ],
    products: [{ id: 'p1', business_id: BIZ, name: 'Jollof rice' }, { id: 'p2', business_id: BIZ, name: 'Grilled chicken' }],
    payments: [{ id: 'pay1', order_id: ORDER, business_id: BIZ, status: 'success' }],
    profiles: [{ id: 'u1', first_name: 'Ada Obi' }],
  };
}
const load = () => loadOrderAlertParams(makeDb(), BIZ, ORDER, 'Mama Put Kitchen', 'NG');
const approved = (name: string) => ({ name, status: 'APPROVED', category: 'UTILITY', language: 'en' });
const delivery = (over: Partial<MerchantNotificationDelivery> = {}): MerchantNotificationDelivery => ({
  id: 'd', business_id: BIZ, recipient_id: 'r', channel: 'whatsapp', address: '+2348012345678', whatsapp_channel_id: 'c', event: 'sale',
  source_table: 'orders', source_id: ORDER, claim_token: 'claim',
  payload: { title: 'Order received', reference: 'WA-OR-5988', detail: 'A new order is ready to review. Check payment status in your dashboard.' }, ...over,
});

beforeEach(() => {
  vi.clearAllMocks(); seed(); failTable = null;
  process.env.MERCHANT_NOTIFICATIONS_ENABLED = 'true';
  mocks.sendTemplate.mockResolvedValue({ success: true, messageId: 'wamid.1' });
  mocks.getTemplates.mockResolvedValue({ data: [approved('name_waaiio_merchant_alert_v1'), approved('waaiio_order_alert_v1')] });
  mocks.resolve.mockResolvedValue({ sender: { sendTemplate: mocks.sendTemplate }, cloud: { getTemplates: mocks.getTemplates } });
});

describe('order template definition passes the pre-submit Meta checks (#1343)', () => {
  it('the approved order template passes', () => {
    expect(lintTemplateDefinition(ORDER_ALERT_TEMPLATE_DEFINITION, ORDER_ALERT_PARAM_MAX)).toEqual([]);
    expect(ORDER_ALERT_TEMPLATE_DEFINITION).toMatchObject({ name: 'waaiio_order_alert_v1', category: 'UTILITY', language: 'en' });
  });
  it('the v1 alert body from the #811 contract passes', () => {
    const v1: TemplateDefinition = { name: 'name_waaiio_merchant_alert_v1', category: 'UTILITY', language: 'en', components: [{ type: 'BODY',
      text: 'Waaiio merchant update for {{1}}. Event: {{2}}. Reference: {{3}}. Details: {{4}}. You requested operational updates for this business. Open your Waaiio dashboard to review. Reply STOP to stop these alerts.',
      example: { body_text: [['Acme Salon', 'Appointment confirmed', 'APT-1042', 'View your dashboard for the schedule and customer details']] } }] };
    expect(lintTemplateDefinition(v1, [100, 120, 120, 300])).toEqual([]); // enqueue caps title/reference 120, detail 300
  });
  const bad = (text: string, example: string[], extra: Partial<TemplateDefinition> = {}) => lintTemplateDefinition({
    name: 'x_v1', category: 'UTILITY', language: 'en', components: [{ type: 'BODY', text, example: { body_text: [example] } }], ...extra,
  });
  it.each([
    ['starts with a variable', '{{1}} placed an order with your shop today, please review it now', ['a'], 'start'],
    ['ends with a variable', 'Your shop received a new order today, please review order {{1}}.', ['a'], 'end'],
    ['side-by-side variables', 'Your shop received order {{1}} {{2}} today, please review it in your dashboard', ['a', 'b'], 'side by side'],
    ['missing example', 'Your shop received order {{1}} today, please review it in your dashboard now', [], 'example needs'],
    ['newline in example', 'Your shop received order {{1}} today, please review it in your dashboard now', ['a\nb'], 'new line'],
    ['numbering gap', 'Your shop received order {{1}} from {{3}} today, please review it in your dashboard now', ['a', 'b'], 'in order'],
    ['too many variables', 'Order {{1}} by {{2}} for {{3}} at {{4}} ok', ['a', 'b', 'c', 'd'], 'too many variables'],
    ['promotional wording', 'Your shop received order {{1}} today with a discount, please review it in your dashboard', ['a'], 'promotional or code'],
    ['code wording', 'Your delivery code for order {{1}} is ready, please review it in your dashboard now', ['a'], 'promotional or code'],
    ['two blank lines', 'Your shop received order {{1}} today.\n\n\nPlease review it in your dashboard now', ['a'], 'blank line'],
  ])('%s is caught', (_n, text, example, message) => {
    expect(bad(text, example).join(' | ')).toContain(message);
  });
  it('footer, button and length limits are caught', () => {
    const def: TemplateDefinition = { ...ORDER_ALERT_TEMPLATE_DEFINITION, components: [
      ORDER_ALERT_TEMPLATE_DEFINITION.components[0],
      { type: 'FOOTER', text: 'x'.repeat(61) },
      { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'View orders', url: 'https://www.waaiio.com/o/{{1}}' }] },
    ] };
    const problems = lintTemplateDefinition(def, [1000, 0, 0, 0, 0, 0, 0]).join(' | ');
    expect(problems).toContain('footer');
    expect(problems).toContain('fixed https link');
    expect(problems).toContain('1024');
  });
});

describe('order alert values', () => {
  it('paid delivery order: first name, items, total, paid, delivery area (never the street)', async () => {
    expect(await load()).toEqual(['Mama Put Kitchen', 'WA-OR-5988', 'Ada', '2 × Jollof rice, 1 × Grilled chicken (large)', '₦12,500', 'paid ✅', 'Delivery to Lekki Phase 1']);
    expect((await load())!.join(' ')).not.toContain('Admiralty');
  });
  it.each([
    ['paid, waiting for your approval', { status: 'paid_pending_approval' }],
    ['deposit paid, balance due', { balance_amount: 5000 }],
    ['paid ✅', { balance_amount: 5000, balance_paid_at: '2026-12-10T10:00:00Z' }],
    ['free', { total_amount: 0 }],
  ])('payment reads "%s"', async (words, over) => {
    seed(over);
    expect((await load())![5]).toBe(words);
  });
  it('no successful payment reads "not paid yet"; an older payment row without business_id still counts', async () => {
    tables.payments = [{ id: 'q', order_id: ORDER, business_id: BIZ, status: 'pending' }, { id: 'r', order_id: 'other-order', business_id: BIZ, status: 'success' }];
    expect((await load())![5]).toBe('not paid yet');
    tables.payments = [{ id: 'old', order_id: ORDER, business_id: null, status: 'success' }];
    expect((await load())![5]).toBe('paid ✅');
  });
  it.each([
    ['Pickup at your shop', { notes: 'Pickup order' }],
    ['Pickup at your shop', { payment_due: 'at_pickup' }],
    ['Delivery', { delivery_zone_name: null }],
    ['Delivery details in your dashboard', { delivery_zone_name: null, delivery_address: null }],
  ])('fulfilment reads "%s"', async (words, over) => {
    seed(over);
    expect((await load())![6]).toBe(words);
  });
  it('no items, and products of another business, never leak names', async () => {
    tables.order_items = [];
    expect((await load())![3]).toBe('see your dashboard');
    seed(); tables.products = [{ id: 'p1', business_id: OTHER, name: 'Secret' }, { id: 'p2', business_id: BIZ, name: 'Grilled chicken' }];
    expect((await load())![3]).toBe('2 × item, 1 × Grilled chicken (large)');
  });
  it('a missing quantity shows the item name alone, never "null ×" (reviewer P3)', () => {
    expect(itemsLine([{ quantity: null, name: 'Jollof' }, { quantity: 0, name: 'Chicken' }, { quantity: 2, name: 'Rice' }])).toBe('Jollof, Chicken, 2 × Rice');
  });
  it('WhatsApp markers in the shop name cannot break the bold heading (reviewer P3)', () => {
    expect(shopNameForHeading('Mama *Put* _Kitchen_ ~x~ `y`')).toBe('Mama Put Kitchen x y');
    expect(shopNameForHeading('***')).toBe('your shop');
  });
  it('more than five items: five then "… and N more", always ≤300 characters, emoji never split', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ quantity: 1, name: `Dish ${i + 1}` }));
    expect(itemsLine(many)).toBe('1 × Dish 1, 1 × Dish 2, 1 × Dish 3, 1 × Dish 4, 1 × Dish 5 … and 3 more');
    // More rows than the 50 read: the count from the database wins.
    expect(itemsLine(many, 80)).toBe('1 × Dish 1, 1 × Dish 2, 1 × Dish 3, 1 × Dish 4, 1 × Dish 5 … and 75 more');
    const emoji = itemsLine([{ quantity: 1, name: '🍗'.repeat(100) }]);
    expect(emoji).toBe(`1 × ${'🍗'.repeat(80)}`);
    expect(templateParam('🍗'.repeat(400))).toBe('🍗'.repeat(300));
    const long = Array.from({ length: 8 }, () => ({ quantity: 99, name: 'x'.repeat(200), variant: 'y'.repeat(100) }));
    expect(itemsLine(long).length).toBeLessThanOrEqual(300);
    expect(itemsLine([{ quantity: 1, name: 'Rice\n\tand    beans' }])).toBe('1 × Rice and beans');
  });
  it('customer name: first word of letters only, never links or digits; otherwise "a customer"', () => {
    expect(customerFirstName('Ada Obi')).toBe('Ada');
    expect(customerFirstName('  Ọlá-Jùmọ̀kẹ́ ')).toBe('Ọlá-Jùmọ̀kẹ́');
    expect(customerFirstName('https://evil.example 0801234')).toBe('a customer');
    expect(customerFirstName('Ada123')).toBe('Ada');
    expect(customerFirstName('')).toBe('a customer');
    expect(customerFirstName(null)).toBe('a customer');
  });
  it('an order of another business is never read', async () => {
    expect(await loadOrderAlertParams(makeDb(), OTHER, ORDER, 'Other', 'NG')).toBeNull();
  });
  it('any read error means no rich values', async () => {
    for (const t of ['orders', 'order_items', 'payments', 'profiles', 'products']) {
      seed(); failTable = t;
      expect(await load()).toBeNull();
    }
  });
  it('US business shows dollars', async () => {
    expect((await loadOrderAlertParams(makeDb(), BIZ, ORDER, 'Shop', 'US'))![4]).toBe('$12,500');
  });
});

describe('delivery chooses the template before the dispatch fence', () => {
  const fenceIndex = (db: any) => db.rpc.mock.calls.findIndex((c: unknown[]) => c[0] === 'svc_fence_merchant_alert');
  it('approved order template + readable order: sends the rich alert once, same billing pin', async () => {
    const db = makeDb();
    expect(await deliverMerchantNotification(db, delivery())).toBe('accepted');
    expect(mocks.sendTemplate).toHaveBeenCalledTimes(1);
    expect(mocks.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({
      templateName: 'waaiio_order_alert_v1', languageCode: 'en', messageCategory: 'utility', noRetry: true,
      configVersionId: 'cfg', estimatedCostMinor: 1300, currencyCode: 'NGN',
      templateParams: ['Mama Put Kitchen', 'WA-OR-5988', 'Ada', '2 × Jollof rice, 1 × Grilled chicken (large)', '₦12,500', 'paid ✅', 'Delivery to Lekki Phase 1'],
    }));
    // Every order read happened before the fence.
    const lastRead = Math.max(...db.from.mock.invocationCallOrder);
    expect(lastRead).toBeLessThan(db.rpc.mock.invocationCallOrder[fenceIndex(db)]);
  });
  it('order template not approved: v1 alert, without the double full stop', async () => {
    mocks.getTemplates.mockResolvedValue({ data: [approved('name_waaiio_merchant_alert_v1')] });
    expect(await deliverMerchantNotification(makeDb(), delivery())).toBe('accepted');
    expect(mocks.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ templateName: 'name_waaiio_merchant_alert_v1',
      templateParams: ['Mama Put Kitchen', 'Order received', 'WA-OR-5988', 'A new order is ready to review. Check payment status in your dashboard'] }));
  });
  it('order read fails: v1 alert', async () => {
    failTable = 'order_items';
    expect(await deliverMerchantNotification(makeDb(), delivery())).toBe('accepted');
    expect(mocks.sendTemplate.mock.calls[0][0].templateName).toBe('name_waaiio_merchant_alert_v1');
  });
  it('payment and booking alerts keep v1', async () => {
    await deliverMerchantNotification(makeDb(), delivery({ event: 'payment', source_table: 'payments', payload: { title: 'Payment received', reference: 'X', detail: 'Payment confirmed.' } }));
    expect(mocks.sendTemplate.mock.calls[0][0]).toMatchObject({ templateName: 'name_waaiio_merchant_alert_v1', templateParams: ['Mama Put Kitchen', 'Payment received', 'X', 'Payment confirmed'] });
  });
  it('only the order template approved: rich alert when the order reads, pending (never v1) when it does not', async () => {
    mocks.getTemplates.mockResolvedValue({ data: [approved('waaiio_order_alert_v1')] });
    expect(await deliverMerchantNotification(makeDb(), delivery())).toBe('accepted');
    expect(mocks.sendTemplate.mock.calls[0][0].templateName).toBe('waaiio_order_alert_v1');
    mocks.sendTemplate.mockClear(); failTable = 'orders';
    const db = makeDb();
    expect(await deliverMerchantNotification(db, delivery())).toBe('pending');
    expect(mocks.sendTemplate).not.toHaveBeenCalled();
    expect(fenceIndex(db)).toBe(-1);
  });
  it('a provider failure after the fence is recorded once and never resent as v1', async () => {
    mocks.sendTemplate.mockRejectedValue(new Error('timeout'));
    const db = makeDb();
    expect(await deliverMerchantNotification(db, delivery())).toBe('unknown');
    expect(mocks.sendTemplate).toHaveBeenCalledTimes(1);
  });
  it('the order template is looked for on later template pages', async () => {
    mocks.getTemplates
      .mockResolvedValueOnce({ data: [approved('name_waaiio_merchant_alert_v1')], paging: { next: 'n', cursors: { after: 'p2' } } })
      .mockResolvedValueOnce({ data: [approved('waaiio_order_alert_v1')] });
    await deliverMerchantNotification(makeDb(), delivery());
    expect(mocks.getTemplates).toHaveBeenNthCalledWith(2, { after: 'p2' });
    expect(mocks.sendTemplate.mock.calls[0][0].templateName).toBe('waaiio_order_alert_v1');
  });
  it('payment alerts stop at v1 on the first page (no extra Meta calls)', async () => {
    mocks.getTemplates.mockResolvedValueOnce({ data: [approved('name_waaiio_merchant_alert_v1')], paging: { next: 'n', cursors: { after: 'p2' } } });
    await deliverMerchantNotification(makeDb(), delivery({ event: 'payment', source_table: 'payments' }));
    expect(mocks.getTemplates).toHaveBeenCalledTimes(1);
  });
  it('a failing later template page never blocks a v1 alert already found', async () => {
    mocks.getTemplates
      .mockResolvedValueOnce({ data: [approved('name_waaiio_merchant_alert_v1')], paging: { next: 'n', cursors: { after: 'p2' } } })
      .mockRejectedValueOnce(new Error('meta down'));
    expect(await deliverMerchantNotification(makeDb(), delivery())).toBe('accepted');
    expect(mocks.sendTemplate.mock.calls[0][0].templateName).toBe('name_waaiio_merchant_alert_v1');
  });
  it('v1 strips only trailing full stops from the detail', () => {
    expect(v1TemplateParams('S', { title: 'T.', reference: 'R', detail: 'See dashboard. Now..  ' })).toEqual(['S', 'T.', 'R', 'See dashboard. Now']);
  });
});
