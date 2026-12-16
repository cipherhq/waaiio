/**
 * Late payment part 3 (L3): the shop alert and email (F20) and the admin email (LU1),
 * driven by sendLatePaymentNotices through the M616 claim/stamp marks (S11).
 *
 * Proves: one critical shop alert per case (LW10 / LW10r by reason + custody); the
 * shop email carries the matching words; LU1 to the Q8a address carries the shop
 * name, order reference and amount only (R9), with no link or token; internal review
 * is admin-list-only (no shop notice and no admin email); a reclaim after a failed
 * send does not duplicate the alert; an already-sent claim sends nothing; a read error
 * sends nothing (fail closed). R10 is structural: the module never reads a payouts
 * switch, so these go out regardless.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const emails: Array<{ to: string; subject: string; html: string; idempotencyKey?: string }> = [];
const alerts: Array<Record<string, unknown>> = [];
let sendOk = true;
let alertInsertOk = true;

vi.mock('@/lib/email/client', () => ({
  sendEmail: vi.fn(async (o: { to: string; subject: string; html: string; idempotencyKey?: string }) => {
    emails.push(o);
    return sendOk ? { success: true } : { success: false, error: 'boom' };
  }),
}));
vi.mock('@/lib/alerts/create-alert', () => ({
  // Mirrors the real contract: returns the insert error (null on success).
  createAlert: vi.fn(async (_s: unknown, a: Record<string, unknown>) => {
    alerts.push(a);
    return { error: alertInsertOk ? null : { message: 'alert insert failed' } };
  }),
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import { sendLatePaymentNotices } from '@/lib/payments/late-payment-notices';

type Rec = {
  id: string; business_id: string; order_id: string | null;
  kind: string; reason: string; custody: string; amount: number; currency: string;
};

type Opts = {
  record: Rec | null;
  shop?: { name: string | null; owner_id: string | null } | null;
  owner?: { email: string | null } | null;
  order?: { reference_code: string } | null;
  claim?: (which: string) => { status: string; which: string; retry?: boolean };
  readError?: Partial<Record<string, string>>;
  /** Rows the alerts existence check (dedup on metadata.late_payment_id) finds. */
  existingAlerts?: Array<{ id: string }>;
};

function makeService(opts: Opts) {
  const claims: Array<{ which: string }> = [];
  const stamps: Array<{ which: string }> = [];
  const rpcNames: string[] = [];
  const alertFilters: Record<string, unknown> = {};
  const rows: Record<string, unknown> = {
    late_payments: opts.record,
    businesses: opts.shop ?? { name: 'Jollof Palace', owner_id: 'owner-1' },
    orders: opts.order ?? { reference_code: 'ORD-77' },
    profiles: opts.owner ?? { email: 'owner@shop.test' },
  };
  const claim = opts.claim ?? (() => ({ status: 'claimed', which: 'x', retry: false }));
  const builder = (table: string) => {
    const b: Record<string, unknown> = {};
    for (const m of ['select', 'in', 'order', 'limit']) b[m] = () => b;
    // Capture the alerts-table filters so a test can assert the dedup key.
    b.eq = (col: string, val: unknown) => { if (table === 'alerts') alertFilters[`eq:${col}`] = val; return b; };
    b.contains = (col: string, val: unknown) => { if (table === 'alerts') alertFilters[`contains:${col}`] = val; return b; };
    const single = async () => ({
      data: opts.readError?.[table] ? null : (rows[table] ?? null),
      error: opts.readError?.[table] ? { message: opts.readError[table] } : null,
    });
    b.maybeSingle = single;
    b.single = single;
    // A list read (the alerts existence check) awaits the builder directly.
    b.then = (resolve: (v: unknown) => void) => resolve({
      data: table === 'alerts' ? (opts.existingAlerts ?? []) : (rows[table] ?? null),
      error: opts.readError?.[table] ? { message: opts.readError[table] } : null,
    });
    return b;
  };
  const service = {
    from: (t: string) => builder(t),
    rpc: async (fn: string, args: { p_which: string }) => {
      rpcNames.push(fn);
      if (fn === 'svc_late_payment_claim_notice') { claims.push({ which: args.p_which }); return { data: claim(args.p_which), error: null }; }
      if (fn === 'svc_late_payment_stamp_notice') { stamps.push({ which: args.p_which }); return { data: true, error: null }; }
      return { data: null, error: null };
    },
  };
  return { service: service as unknown as Parameters<typeof sendLatePaymentNotices>[0], claims, stamps, alertFilters, rpcNames };
}

const baseRec: Rec = {
  id: 'lp-1', business_id: 'biz-1', order_id: 'ord-1',
  kind: 'late', reason: 'order_closed', custody: 'merchant_own', amount: 10000, currency: 'NGN',
};

beforeEach(() => { emails.length = 0; alerts.length = 0; sendOk = true; alertInsertOk = true; });

describe('L3 notices — shop alert + email (F20) and admin email (LU1)', () => {
  it('a closed-order own-account case: one critical alert, LW10 shop email with the Paystack sentence, LU1 admin email', async () => {
    const { service, claims, stamps } = makeService({ record: baseRec });
    const r = await sendLatePaymentNotices(service, 'lp-1');

    expect(r).toMatchObject({ shop: 'sent', admin: 'sent' });
    // One shop alert, critical, LW10 closed title + body + own-account sentence.
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ businessId: 'biz-1', type: 'late_payment', severity: 'critical', title: 'Payment for a closed order' });
    expect(alerts[0].message).toContain('after it was closed');
    expect(alerts[0].message).toContain('Please refund it in your Paystack dashboard');
    // Shop email to the owner (amount asserted by its stable digit grouping).
    const shopEmail = emails.find((e) => e.to === 'owner@shop.test')!;
    expect(shopEmail.subject).toBe('Payment for a closed order');
    expect(shopEmail.html).toContain('ORD-77');
    expect(shopEmail.html).toContain('10,000');
    expect(shopEmail.idempotencyKey).toBe('late-payment-shop/lp-1');
    // LU1 admin email (R9: shop, order, amount only; no link/token).
    const adminEmail = emails.find((e) => e.to === 'hello@waaiio.com')!;
    expect(adminEmail.subject).toBe('Payment for a closed order: Jollof Palace');
    expect(adminEmail.html).toContain('Jollof Palace');
    expect(adminEmail.html).toContain('ORD-77');
    expect(adminEmail.html).toContain('10,000');
    // R9: no action link, no token in the notice content.
    expect(adminEmail.html).not.toContain('token');
    expect(adminEmail.html).toContain('See Admin, Late payments.');
    expect(adminEmail.idempotencyKey).toBe('late-payment-admin/lp-1');
    expect(claims.map((c) => c.which).sort()).toEqual(['admin', 'shop']);
    expect(stamps.map((c) => c.which).sort()).toEqual(['admin', 'shop']);
  });

  it('a payment-review case: LW10r alert/email (no custody sentence), admin email still sent', async () => {
    const { service } = makeService({ record: { ...baseRec, kind: 'payment_review', reason: 'order_closed', custody: 'unknown' } });
    const r = await sendLatePaymentNotices(service, 'lp-1');
    expect(r).toMatchObject({ shop: 'sent', admin: 'sent' });
    expect(alerts[0].title).toBe('Payment to check');
    expect(alerts[0].message).toContain('could not match it safely');
    expect(alerts[0].message).not.toContain('Paystack');
    expect(emails.some((e) => e.to === 'hello@waaiio.com')).toBe(true);
  });

  it('internal review is admin-list-only: no shop notice and no admin email (r6.1 §4)', async () => {
    const { service, claims } = makeService({ record: { ...baseRec, kind: 'internal_review', reason: 'two_orders', custody: 'unknown' } });
    const r = await sendLatePaymentNotices(service, 'lp-1');
    expect(r).toMatchObject({ shop: 'n/a', admin: 'n/a' });
    expect(alerts).toHaveLength(0);
    expect(emails).toHaveLength(0);
    expect(claims).toHaveLength(0);
  });

  it('split custody says Waaiio will contact; held custody says Waaiio holds it', async () => {
    const split = makeService({ record: { ...baseRec, custody: 'merchant_split' } });
    await sendLatePaymentNotices(split.service, 'lp-1');
    expect(alerts[0].message).toContain('Waaiio will contact you to arrange the refund.');

    alerts.length = 0; emails.length = 0;
    const held = makeService({ record: { ...baseRec, custody: 'waaiio_held' } });
    await sendLatePaymentNotices(held.service, 'lp-1');
    expect(alerts[0].message).toContain('Waaiio holds this payment and will arrange the refund.');
  });

  it('a transfer second-payment case uses the "already paid by bank transfer" wording', async () => {
    const { service } = makeService({ record: { ...baseRec, reason: 'paid_by_transfer' } });
    await sendLatePaymentNotices(service, 'lp-1');
    expect(alerts[0].title).toBe('Second payment for a paid order');
    expect(alerts[0].message).toContain('already paid by bank transfer');
  });

  it('a reclaim whose alert already exists does not create a second one; the email still retries', async () => {
    const { service } = makeService({
      record: baseRec,
      claim: (which) => ({ status: 'claimed', which, retry: true }),
      existingAlerts: [{ id: 'alert-1' }], // created on an earlier claim
    });
    await sendLatePaymentNotices(service, 'lp-1');
    expect(alerts).toHaveLength(0); // deduped on metadata.late_payment_id
    expect(emails.some((e) => e.to === 'owner@shop.test')).toBe(true); // the email still retries
  });

  it('a reclaim recreates the alert when the first claim never created it (not lost for good)', async () => {
    const { service } = makeService({
      record: baseRec,
      claim: (which) => ({ status: 'claimed', which, retry: true }),
      existingAlerts: [], // a crash on the first claim left no alert
    });
    await sendLatePaymentNotices(service, 'lp-1');
    expect(alerts).toHaveLength(1); // attempted on every claim until it exists
  });

  it('the alert dedup is keyed on this case: business_id + type + metadata.late_payment_id', async () => {
    const { service, alertFilters } = makeService({ record: baseRec });
    await sendLatePaymentNotices(service, 'lp-1');
    expect(alertFilters['eq:business_id']).toBe('biz-1');
    expect(alertFilters['eq:type']).toBe('late_payment');
    expect(alertFilters['contains:metadata']).toEqual({ late_payment_id: 'lp-1' });
  });

  it('an already-sent claim sends nothing', async () => {
    const { service, stamps } = makeService({ record: baseRec, claim: (which) => ({ status: 'already_sent', which }) });
    const r = await sendLatePaymentNotices(service, 'lp-1');
    expect(r).toMatchObject({ shop: 'skipped', admin: 'skipped' });
    expect(emails).toHaveLength(0);
    expect(alerts).toHaveLength(0);
    expect(stamps).toHaveLength(0);
  });

  it('a failed shop send leaves the shop mark unstamped (retried later), admin still sent', async () => {
    sendOk = false;
    const { service, stamps } = makeService({ record: baseRec });
    const r = await sendLatePaymentNotices(service, 'lp-1');
    expect(r.shop).toBe('failed');
    // No stamp for a failed send, so the hourly sweep reclaims and resends it.
    expect(stamps.some((s) => s.which === 'shop')).toBe(false);
  });

  it('a failed alert leaves the shop mark unstamped even though the email was sent (the alert is not lost)', async () => {
    alertInsertOk = false; // the alert row never lands
    const { service, stamps } = makeService({ record: baseRec, existingAlerts: [] });
    const r = await sendLatePaymentNotices(service, 'lp-1');
    // The email went out, but the shop notice is NOT marked sent, so the cron
    // reclaims after the hour and retries the alert (the email is idempotency-keyed).
    expect(emails.some((e) => e.to === 'owner@shop.test')).toBe(true);
    expect(r.shop).toBe('failed');
    expect(stamps.some((s) => s.which === 'shop')).toBe(false);
    // The admin notice is independent and still completes.
    expect(r.admin).toBe('sent');
    expect(stamps.some((s) => s.which === 'admin')).toBe(true);
  });

  it('a read error on the record sends nothing (fail closed)', async () => {
    const { service, claims } = makeService({ record: baseRec, readError: { late_payments: 'db down' } });
    const r = await sendLatePaymentNotices(service, 'lp-1');
    expect(r).toMatchObject({ shop: 'n/a', admin: 'n/a' });
    expect(emails).toHaveLength(0);
    expect(alerts).toHaveLength(0);
    expect(claims).toHaveLength(0);
  });
});

describe('L4 customer notice is held until the Owner approves the translated words (card 1, 2026-12-14)', () => {
  it('the gate ships off', async () => {
    const { CUSTOMER_NOTICE_APPROVED } = await import('@/lib/payments/late-payment-customer-notice');
    expect(CUSTOMER_NOTICE_APPROVED).toBe(false);
  });

  it('a late case: the shop and admin are told; the customer is not, and nothing is claimed for them', async () => {
    const { service, rpcNames } = makeService({ record: baseRec });
    const r = await sendLatePaymentNotices(service, 'lp-1');
    expect(r).toMatchObject({ shop: 'sent', admin: 'sent' });
    expect(r.customer).toBe('n/a');
    expect(rpcNames).not.toContain('svc_late_payment_claim_customer_notice');
    expect(rpcNames).not.toContain('svc_late_payment_stamp_customer_notice');
    expect(emails.map(e => e.subject)).not.toContain('About your payment for order ORD-77');
  });
});
