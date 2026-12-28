/**
 * The customer sees the payment fee before paying (6e; F15, F17 of #1598@r6).
 *
 * Three things are proved here, each against the real code it names:
 *  1. The shared display helpers add the fee and total lines only when a payment carries a line,
 *     and otherwise hand back the message they were given byte for byte (every message today).
 *  2. The payment start, `initializePayment`, hands back the three amounts the row it wrote
 *     actually charges, so a message can never show one figure while the link takes another.
 *  3. The saved-card offer shows the fee and the total the card will be charged, and keeps that
 *     total for the charge, which refuses any other (proved in customer-fee-saved-card.test.ts).
 *
 * The fee writer is stubbed in (2) and (3): its eligibility rules and arithmetic are proved in
 * customer-fee-writer.test.ts, and what this file must prove is what the callers do with its
 * answer. Every figure is invented; no country's reading, price or plan rate appears.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;

/** An invented sale and line, both money amounts a numeric(20,2) column holds exactly. */
const SALE = 4_000;
const FEE = 61.5;
const TOTAL = 4_061.5;
const fmt = (n: number) => `$${n.toFixed(2)}`;

describe('the display helpers (no line means no change)', () => {
  let display: typeof import('@/lib/payments/customerFeeDisplay');
  beforeEach(async () => {
    vi.resetModules();
    display = await import('@/lib/payments/customerFeeDisplay');
  });

  const amounts = { goods: SALE, fee: FEE, total: TOTAL };
  const message = `Order ABC\nItem one ${fmt(SALE)}\nTotal: ${fmt(SALE)}\n\nPay here 👇\nhttps://pay.example/x`;

  const BLOCK = [
    `Price: ${fmt(SALE)}`,
    `Fees: ${fmt(FEE)}`,
    `*Total to pay: ${fmt(TOTAL)}*`,
  ];

  it('returns every message untouched, byte for byte, when there is no line', () => {
    expect(display.withCustomerFeeLines(message, 'en', undefined, fmt)).toBe(message);
    expect(display.withCustomerFeePrice(message, 'en', undefined, fmt)).toBe(message);
    expect(display.customerFeeMessageLines('en', undefined, fmt)).toEqual([]);
    expect(display.customerFeeOnlineLines('en', undefined, fmt)).toEqual([]);
    expect(display.customerFeeLinesInstead('💰 Amount: X', 'en', undefined, fmt)).toEqual(['💰 Amount: X']);
    expect(display.customerFeePriceInstead('💰 Amount: X', 'en', undefined, fmt)).toBe('💰 Amount: X');
    expect(display.customerFeeDetailRowsInstead('Amount', 'X', undefined, fmt)).toEqual({ Amount: 'X' });
  });

  it('treats a zero, negative or inconsistent line as no line', () => {
    for (const bad of [
      { goods: SALE, fee: 0, total: SALE },
      { goods: SALE, fee: -1, total: SALE - 1 },
      { goods: 0, fee: FEE, total: FEE },
      { goods: SALE, fee: FEE, total: TOTAL + 0.01 },
    ]) {
      expect(display.hasCustomerFeeLine(bad)).toBe(false);
      expect(display.withCustomerFeeLines(message, 'en', bad, fmt)).toBe(message);
    }
    expect(display.hasCustomerFeeLine(amounts)).toBe(true);
  });

  it('replaces the message\'s own sale line with the block, so the sale shows once (Owner option A)', () => {
    const out = display.withCustomerFeeLines(message, 'en', amounts, fmt).split('\n');
    expect(out).toEqual(['Order ABC', `Item one ${fmt(SALE)}`, ...BLOCK, '', 'Pay here 👇', 'https://pay.example/x']);
    expect(out).not.toContain(`Total: ${fmt(SALE)}`);
  });

  it('a list-built message gets the block in place of its sale line', () => {
    expect(display.customerFeeLinesInstead(`💰 Amount: *${fmt(SALE)}*`, 'en', amounts, fmt)).toEqual(BLOCK);
  });

  it('a two-option message: the sale line reads Price, and the fees and total go under paying online', () => {
    expect(display.customerFeePriceInstead(`💰 ${fmt(SALE)}`, 'en', amounts, fmt)).toBe(`Price: ${fmt(SALE)}`);
    expect(display.customerFeeOnlineLines('en', amounts, fmt)).toEqual(BLOCK.slice(1));
    expect(display.withCustomerFeePrice(message, 'en', amounts, fmt).split('\n'))
      .toEqual(['Order ABC', `Item one ${fmt(SALE)}`, `Price: ${fmt(SALE)}`, '', 'Pay here 👇', 'https://pay.example/x']);
  });

  it('appends the block when no line names the sale amount', () => {
    const out = display.withCustomerFeeLines('Pay here', 'en', amounts, fmt);
    expect(out).toBe(['Pay here', '', ...BLOCK].join('\n'));
  });

  it('email rows: the sale row is replaced by price, fees and total, in that order', () => {
    expect(Object.entries(display.customerFeeDetailRowsInstead('Amount', fmt(SALE), amounts, fmt))).toEqual([
      ['Price', fmt(SALE)],
      ['Fees', fmt(FEE)],
      ['Total to pay', fmt(TOTAL)],
    ]);
  });

  it('says it in the customer\'s language: every bot locale has its own words', async () => {
    const { getFlowCopy } = await import('@/lib/bot/flows/flow-localization');
    for (const lang of ['en', 'pcm', 'yo', 'ig', 'ha', 'tw', 'fr', 'es'] as const) {
      const lines = display.customerFeeMessageLines(lang, amounts, fmt);
      expect(lines).toHaveLength(3);
      expect(lines[0]).toBe(`${getFlowCopy(lang, 'customer_fee.lbl_price')} ${fmt(SALE)}`);
      expect(lines[1]).toBe(`${getFlowCopy(lang, 'customer_fee.lbl_fee')} ${fmt(FEE)}`);
      expect(lines[2]).toBe(`*${getFlowCopy(lang, 'customer_fee.lbl_total')} ${fmt(TOTAL)}*`);
    }
  });

  it('web pages and bot messages use the same English words', async () => {
    const { getFlowCopy, fillFlowCopy } = await import('@/lib/bot/flows/flow-localization');
    const labels = await import('@/lib/payments/customerFeeLabels');
    expect(`${labels.CUSTOMER_FEE_LABELS_EN.price}:`).toBe(getFlowCopy('en', 'customer_fee.lbl_price'));
    expect(`${labels.CUSTOMER_FEE_LABELS_EN.fee}:`).toBe(getFlowCopy('en', 'customer_fee.lbl_fee'));
    expect(`${labels.CUSTOMER_FEE_LABELS_EN.total}:`).toBe(getFlowCopy('en', 'customer_fee.lbl_total'));
    // No note line anywhere (Owner, 2026-12-28: "Leave the note out").
    expect(Object.keys(labels.CUSTOMER_FEE_LABELS_EN)).toEqual(['price', 'fee', 'total']);
    expect(labels.customerFeeTotalChangedEn(fmt(TOTAL)))
      .toBe(fillFlowCopy('en', 'customer_fee.total_changed', { total: fmt(TOTAL) }));
  });
});

// ─── 2. initializePayment hands back what its row charges ─────────────────────────────────────

const writer = vi.hoisted(() => ({
  fee: null as number | null,
  asked: [] as Row[],
}));

function makeSupabase(respond: (table: string, op: 'select' | 'insert' | 'update', terminal: string) => { data: unknown; error: unknown }) {
  const writes: Array<{ table: string; op: string; payload: unknown }> = [];
  const from = vi.fn((table: string) => {
    let op: 'select' | 'insert' | 'update' = 'select';
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq', 'not', 'in', 'is', 'like', 'order', 'limit', 'lte', 'gte', 'lt', 'gt']) {
      chain[m] = vi.fn(() => chain);
    }
    chain.insert = vi.fn((p: unknown) => { op = 'insert'; writes.push({ table, op, payload: p }); return chain; });
    chain.update = vi.fn((p: unknown) => { op = 'update'; writes.push({ table, op, payload: p }); return chain; });
    chain.single = vi.fn(async () => respond(table, op, 'single'));
    chain.maybeSingle = vi.fn(async () => respond(table, op, 'maybeSingle'));
    chain.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve(respond(table, op, 'list')).then(res, rej);
    return chain;
  });
  return { client: { from, rpc: vi.fn(async () => ({ data: null, error: null })) }, writes };
}

function mockPaymentStart(charged: number[]) {
  vi.doMock('@/lib/logger', () => {
    const l: Record<string, unknown> = { error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() };
    l.withContext = () => l;
    return { logger: l };
  });
  vi.doMock('@/lib/payments/factory', () => ({
    getPaymentGatewayByName: vi.fn(() => ({
      name: 'paystack',
      initializePayment: vi.fn(async (o: Row) => {
        charged.push(o.amount as number);
        return { url: 'https://checkout.paystack.test/x', reference: 'REF-6E' };
      }),
    })),
    getPaymentGateway: vi.fn(),
  }));
  vi.doMock('@/lib/payments/gateway-resolver', () => ({
    resolveBusinessGateway: vi.fn().mockResolvedValue({ gateway: 'paystack', currency: 'USD', source: 'country_default' }),
    resolveCountryGateway: vi.fn(),
  }));
  vi.doMock('@/lib/payments/resolve-stripe-routing', () => ({
    resolvePaymentRoutingAuthority: vi.fn().mockResolvedValue({
      classification: 'platform', compatible: true, paymentOrigin: 'platform', stripeAccountId: null,
      platformFeeAmount: 0, providerConnectionId: null, payoutAccountId: null, isByo: false,
      connectAccountId: null, subaccountCode: null, byoSecretKey: null, byoPlatformSubaccount: null,
      byoBusinessId: null, squareMerchantId: null, squareAccessToken: null, feeBasis: null,
    }),
  }));
  vi.doMock('@/lib/trial-status', () => ({ resolveTrialStatus: vi.fn().mockResolvedValue(false) }));
  vi.doMock('@/lib/payments/customerFeeWriter', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/payments/customerFeeWriter')>();
    return {
      ...actual,
      resolveCustomerFeeForPayment: vi.fn(async (_db: unknown, inputs: Row) => {
        writer.asked.push(inputs);
        return writer.fee == null ? { fee: null } : { fee: writer.fee, basis: { customer_fee_amount: writer.fee }, configVersionId: 'cfg-1' };
      }),
    };
  });
}

describe('initializePayment hands back the amounts its payment charges (F15)', () => {
  let charged: number[];
  beforeEach(() => {
    vi.resetModules();
    charged = [];
    writer.fee = null;
    writer.asked = [];
    mockPaymentStart(charged);
  });

  async function start(extra: Row = {}) {
    const { client, writes } = makeSupabase((table, op, terminal) => {
      if (table === 'platform_config_versions') return { data: { id: 'cfg-1', config_snapshot: { fee_policy_enabled: true, pricing_tiers: { free: { feePercentage: 3, feeFlat: 0 } } } }, error: null };
      if (table === 'businesses') return { data: { subscription_tier: 'free', trial_ends_at: null, custom_fee_percentage: null, custom_fee_flat: null, payment_channels: null }, error: null };
      if (table === 'payments' && op === 'insert') return { data: { id: 'pay-v1' }, error: null };
      if (table === 'payments' && op === 'update') return { data: terminal === 'list' ? [{ id: 'pay-v1' }] : { id: 'pay-v1' }, error: null };
      return { data: null, error: null };
    });
    const { initializePayment } = await import('@/lib/bot/flows/shared/payment');
    const result = await initializePayment(client as never, {
      userId: 'u1', amount: SALE, referenceCode: 'REF-6E', businessName: 'Biz', phone: '+15555550100',
      businessId: 'biz-1', transactionCategory: 'ordering', ...extra,
    } as never);
    const row = writes.find(w => w.table === 'payments' && w.op === 'insert')?.payload as Row | undefined;
    return { result, row };
  }

  it('returns no fee amounts when the payment carries no line, which is every payment today', async () => {
    const { result, row } = await start();
    expect(result?.url).toBe('https://checkout.paystack.test/x');
    expect(result).not.toHaveProperty('customerFee');
    expect(row!.amount).toBe(SALE);
    expect(charged).toEqual([SALE]);
  });

  it('returns the sale, the line and the total, and the total is what the row stores and the provider charges', async () => {
    writer.fee = FEE;
    const { result, row } = await start();
    expect(result?.customerFee).toEqual({ goods: SALE, fee: FEE, total: TOTAL });
    expect(row!.amount).toBe(TOTAL);
    expect(row!.customer_fee_amount).toBe(FEE);
    expect(charged).toEqual([TOTAL]);
  });

  it('tells the writer which sale it is, so an invoice or a taxed order gets no line (S29)', async () => {
    await start({ orderId: 'order-1' });
    expect(writer.asked[0].entity).toEqual({ invoiceId: undefined, orderId: 'order-1', bookingId: undefined });
  });
});

// ─── 3. The saved-card offer ─────────────────────────────────────────────────────────────────

describe('the saved-card offer shows the fee and keeps the total it showed (F15, F17)', () => {
  beforeEach(() => {
    vi.resetModules();
    writer.fee = null;
    writer.asked = [];
    vi.doMock('@/lib/payments/customerFeeWriter', () => ({
      resolveCustomerFeeForPayment: vi.fn(async (_db: unknown, inputs: Row) => {
        writer.asked.push(inputs);
        return writer.fee == null ? { fee: null } : { fee: writer.fee, basis: { customer_fee_amount: writer.fee }, configVersionId: 'cfg-1' };
      }),
    }));
    vi.doMock('@/lib/payments/saved-payment-adapter', () => ({
      savedPaymentAdapter: {
        getSavedMethods: vi.fn(async () => [{ id: 'pm-1', displayLabel: 'Visa •••• 4242', last4: '4242' }]),
      },
    }));
  });

  function ctx() {
    return {
      business: { id: 'biz-1', country_code: 'US' },
      from: '+15555550100',
      copyLang: 'en',
      supabase: {},
      session: { session_data: {} as Row },
    };
  }

  it('reads as before when there is no line, and keeps the sale as the agreed total', async () => {
    const { buildSavedCardOffer } = await import('@/lib/bot/flows/shared/saved-card-flow');
    const { fillFlowCopy } = await import('@/lib/bot/flows/flow-localization');
    const { formatCurrency } = await import('@/lib/constants');
    const c = ctx();
    const offer = await buildSavedCardOffer(c as never, SALE, { transactionCategory: 'ordering' });
    expect((offer!.prompt as { body: string }).body).toBe(fillFlowCopy('en', 'savedcard.pay_with_saved', {
      amount: formatCurrency(SALE, 'US'), cardLabel: 'Visa •••• 4242',
    }));
    expect(c.session.session_data._saved_card_total).toBe(SALE);
  });

  it('shows the fee and total above the question, names the total in it, and keeps that total', async () => {
    writer.fee = FEE;
    const { buildSavedCardOffer } = await import('@/lib/bot/flows/shared/saved-card-flow');
    const { formatCurrency } = await import('@/lib/constants');
    const c = ctx();
    const offer = await buildSavedCardOffer(c as never, SALE, { transactionCategory: 'ordering', entity: { orderId: 'order-1' } });
    const body = (offer!.prompt as { body: string }).body;
    expect(body).toContain(`Fees: ${formatCurrency(FEE, 'US')}`);
    expect(body).toContain(`*Total to pay: ${formatCurrency(TOTAL, 'US')}*`);
    expect(body).toContain(`Pay ${formatCurrency(TOTAL, 'US')} with your saved card?`);
    expect(body.indexOf('Fees:')).toBeLessThan(body.indexOf('with your saved card'));
    expect(c.session.session_data._saved_card_total).toBe(TOTAL);
    // The preview asks about the same sale the charge will.
    expect(writer.asked[0]).toMatchObject({ businessId: 'biz-1', goodsMajor: SALE, transactionCategory: 'ordering', entity: { orderId: 'order-1' } });
  });
});

describe('the wording is the Owner\'s of 2026-12-28, in every language', () => {
  // en, pcm, fr, es: the Owner's "Fees" wording. yo, ig, ha, tw keep their approved "payment fee"
  // words until a native speaker supplies the "Fees" word (Owner, 2026-12-28) (Yoruba in the polite form the
  // Owner requires everywhere). No note line in any language (Owner, 2026-12-28).
  const approved: Record<string, [string, string, string]> = {
    en: ['Price:', 'Fees:', 'Total to pay:'],
    pcm: ['Price:', 'Fees:', 'Total wey you go pay:'],
    yo: ['Iye:', 'Owó ìsanwó:', 'Àpapọ̀ tí ẹ máa san:'],
    ig: ['Ọnụahịa:', 'Ụgwọ ịkwụ ụgwọ:', 'Ngụkọta ị ga-akwụ:'],
    ha: ['Farashi:', 'Kuɗin biyan kuɗi:', 'Jimillar da za ka biya:'],
    tw: ['Ɛboɔ:', 'Sika tua ho ka:', 'Nyinaa a wobɛtua:'],
    fr: ['Prix :', 'Frais :', 'Total à payer :'],
    es: ['Precio:', 'Comisiones:', 'Total a pagar:'],
  };
  it('matches the approved table exactly', async () => {
    const { getFlowCopy } = await import('@/lib/bot/flows/flow-localization');
    const { customerFeeMessageLines } = await import('@/lib/payments/customerFeeDisplay');
    // The whole block: three lines, no note.
    const lines = (lang: string) => customerFeeMessageLines(lang, { goods: SALE, fee: FEE, total: TOTAL }, fmt);
    for (const [lang, [price, fee, total]] of Object.entries(approved)) {
      expect([
        getFlowCopy(lang as never, 'customer_fee.lbl_price', { allowUncertified: true }),
        getFlowCopy(lang as never, 'customer_fee.lbl_fee', { allowUncertified: true }),
        getFlowCopy(lang as never, 'customer_fee.lbl_total', { allowUncertified: true }),
      ]).toEqual([price, fee, total]);
      // What is sent uses the language's certified words (an uncertified one falls back to English).
      const sent = (key: string) => getFlowCopy(lang as never, key);
      expect(lines(lang)).toEqual([
        `${sent('customer_fee.lbl_price')} ${fmt(SALE)}`,
        `${sent('customer_fee.lbl_fee')} ${fmt(FEE)}`,
        `*${sent('customer_fee.lbl_total')} ${fmt(TOTAL)}*`,
      ]);
    }
  });
});
