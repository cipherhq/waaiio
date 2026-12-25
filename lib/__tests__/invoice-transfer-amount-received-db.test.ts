/**
 * M700: an invoice paid by a confirmed bank transfer shows the money received.
 *
 * Real PostgreSQL with every repo migration applied. Transfers are confirmed by the real database function the
 * dashboard route calls (and through the route itself where the answer to the shop matters); online payments go
 * through the real processInvoicePayment. The last block checks the migration itself.
 *
 * Runs in CI in "Invoice transfer amount received M700 (full replay, real PostgreSQL 17)".
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Pool, PoolClient } from 'pg';
import PDFDocument from 'pdfkit';
import { supabaseOverPg } from './helpers/supabase-over-pg';
import { as, pool, q, user } from './fixtures/late-payment-world';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}

const { signedIn, overPg } = vi.hoisted(() => ({
  signedIn: { id: '' },
  // Every client the app creates reads and writes the same database.
  overPg: async () => (await import('./helpers/supabase-over-pg')).supabaseOverPg((await import('./fixtures/late-payment-world')).pool),
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const quiet = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...quiet, withContext: () => quiet } };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
vi.mock('@/lib/supabase/client', async () => { const client = await overPg(); return { createClient: () => client }; });
vi.mock('@/lib/supabase/service', async () => { const client = await overPg(); return { createServiceClient: () => client }; });
vi.mock('@/lib/supabase/server', async () => {
  const client = await overPg();
  return { createClient: async () => ({ from: client.from, auth: { getUser: async () => ({ data: { user: { id: signedIn.id } } }) } }) };
});
// Messages to the customer and the shop are not under test.
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { resolveByBusinessId = async () => null; } }));
vi.mock('@/lib/bot/flows/shared/notifications', () => ({ createNotification: async () => undefined }));

import { PATCH } from '@/app/api/dashboard/pending-transfers/[id]/route';
import { loadCountries } from '@/lib/countries';
import { summarizeRecordedFees } from '@/lib/payments/merchant-recorded-report';
import { processInvoicePayment } from '@/lib/payments/process-success';
import { generateInvoicePdf } from '@/lib/pdf/invoice-pdf-generator';

type Row = Record<string, any>;
type Db = Pick<Pool | PoolClient, 'query'>;
type Invoice = { biz: string; id: string };
const TOTAL = 5000;
let owner = '';
beforeAll(async () => { owner = await user(); signedIn.id = owner; await loadCountries(); });
afterAll(async () => { await pool.end(); });

const rowsOf = async (db: Db, text: string, values: unknown[] = []): Promise<Row[]> => (await db.query(text, values)).rows;
/** Everything `work` does is undone, whatever happens. */
async function undone<T>(work: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { await c.query('BEGIN'); return await work(c); } finally { await c.query('ROLLBACK'); c.release(); }
}

async function shop(country = 'NG', db: Db = pool): Promise<string> {
  const biz = randomUUID();
  await rowsOf(db, `INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code)
    VALUES ($1::uuid, $2, 'Invoice shop', 'm700-' || $1::text, '1 St', 'Lagos', '+2348000000700', 'active', 'growth', $3)`, [biz, owner, country]);
  return biz;
}
/** A sent invoice with no stored tax record. */
async function plainInvoice(db: Db = pool): Promise<Invoice> {
  const [biz, id] = [await shop('NG', db), randomUUID()];
  await rowsOf(db, `INSERT INTO public.invoices (id, business_id, customer_name, status, subtotal, tax_rate, tax_amount, discount_value, discount_amount, total_amount, currency, issue_date, due_date)
    VALUES ($1, $2, 'Ada', 'sent', $3, 0, 0, 0, 0, $3, 'NGN', now(), now() + interval '30 days')`, [id, biz, TOTAL]);
  return { biz, id };
}
/** An invoice saved by the function the dashboard uses, as the signed-in owner, then locked and sent. */
async function savedInvoice(country: 'NG' | 'GH'): Promise<Invoice & { taxed: boolean }> {
  const biz = await shop(country);
  const input = { tax_version: '1', customer_name: 'Ada', customer_phone: '+2348012345678', items: [{ description: 'Hair', quantity: 1, unit_price: TOTAL }] };
  const out = await as('authenticated', `SELECT public.save_invoice_tax_980($1, NULL, $2::jsonb) AS inv`, [biz, JSON.stringify(input)], { sub: owner, role: 'authenticated' });
  if (!out.ok) throw new Error(out.message);
  const inv = out.rows[0].inv as Row;
  await q('SELECT public.freeze_invoice_tax_terms_980($1, $2, $3::jsonb)', [biz, inv.id, inv.tax_snapshot && JSON.stringify(inv.tax_snapshot)]);
  await q(`UPDATE public.invoices SET status = 'sent' WHERE id = $1`, [inv.id]);
  return { biz, id: inv.id, taxed: inv.tax_snapshot !== null };
}
async function transfer(x: Invoice, amount = TOTAL, currency = 'NGN', db: Db = pool): Promise<string> {
  const id = randomUUID();
  await rowsOf(db, `INSERT INTO public.pending_transfers (id, business_id, invoice_id, customer_phone, customer_name, expected_amount, currency, reference_code, status, expires_at)
    VALUES ($1::uuid, $2, $3, '+2348012345678', 'Ada', $4, $5, 'T-' || left($1::text, 8), 'pending', now() + interval '1 day')`, [id, x.biz, x.id, amount * 100, currency]);
  return id;
}
const confirm = async (biz: string, transferId: string, db: Db = pool): Promise<Row> =>
  (await rowsOf(db, 'SELECT public.confirm_nonorder_transfer_atomic($1, $2, $3, true) AS r', [transferId, biz, owner]))[0].r;
/** A successful Paystack payment with its provider fee recorded: through Waaiio's account (platform) or the shop's own (byo). */
async function payOnline(x: Invoice, amount: number, db: Db = pool, paymentRouting: 'platform' | 'byo' = 'platform'): Promise<void> {
  const [id, gatewayFee] = [randomUUID(), 30];
  await rowsOf(db, `INSERT INTO public.payments (id, business_id, invoice_id, amount, currency, gateway, gateway_reference, status, paid_at, payment_authority_version, fee_policy_version, gateway_fee, gateway_fee_contract_version, metadata)
    VALUES ($1::uuid, $2, $3, $4, 'NGN', 'paystack', 'ONLINE-' || $1::text, 'success', now(), 1, 0, $5, NULL, jsonb_build_object('payment_origin', $6::text))`, [id, x.biz, x.id, amount, gatewayFee, paymentRouting]);
  await processInvoicePayment(supabaseOverPg(db as Pool), x.id, id, amount, gatewayFee, { paymentRouting });
}
/** The invoice, and what each of its successful payments added to it. */
async function shows(x: Invoice, db: Db = pool) {
  const [inv] = await rowsOf(db, 'SELECT status, amount_paid::float AS received, paid_at IS NOT NULL AS dated FROM public.invoices WHERE id = $1', [x.id]);
  const counted = await rowsOf(db, `SELECT a.amount_applied::float AS amount FROM public.payments p
    LEFT JOIN public.invoice_payment_applications a ON a.payment_id = p.id AND a.invoice_id = p.invoice_id
    WHERE p.invoice_id = $1 AND p.status = 'success' ORDER BY 1`, [x.id]);
  return { ...inv, counted: counted.map(row => row.amount) };
}
const paid = (...counted: number[]) => ({ status: 'paid', received: counted.reduce((a, b) => a + b, 0), dated: true, counted });
const UNPAID = { status: 'sent', received: 0, dated: false, counted: [] };

/** What the Financials page reads, as the signed-in owner. */
async function financials(x: Invoice, currency = 'NGN') {
  const read = async (sql: string) => {
    const out = await as('authenticated', sql, [x.biz], { sub: owner, role: 'authenticated' });
    if (!out.ok) throw new Error(out.message);
    return out.rows as Row[];
  };
  const [totals] = await read('SELECT invoice_revenue::float AS invoices FROM public.get_business_revenue_totals($1)');
  const lines = await read('SELECT txn_id, amount::float AS amount FROM public.get_business_transactions($1, 50, 0)');
  const all = (table: string) => q(`SELECT * FROM public.${table} WHERE business_id = $1`, [x.biz]) as Promise<never>;
  const summary = summarizeRecordedFees({
    currency, directMode: false, payments: await all('payments'), fees: await all('platform_fees'), invoices: await all('invoices'),
    bookings: [], orders: [], refunds: [], deliveries: [],
  });
  return { revenue: totals.invoices, line: lines.find(row => row.txn_id === x.id)?.amount, feeSummaryComplete: summary.matchedComplete };
}
/** The money lines the invoice PDF prints for this invoice. */
async function pdfLines(x: Invoice): Promise<string[]> {
  const [inv] = await q('SELECT * FROM public.invoices WHERE id = $1', [x.id]) as Row[];
  const text = vi.spyOn(PDFDocument.prototype, 'text');
  await generateInvoicePdf({
    businessName: 'Invoice shop', referenceCode: inv.reference_code, issueDate: '2026-12-25', dueDate: null, customerName: inv.customer_name,
    customerPhone: null, customerEmail: null, customerAddress: null, items: [{ description: 'Hair', quantity: 1, unitPrice: TOTAL, amount: TOTAL }],
    subtotal: inv.subtotal, taxRate: 0, taxAmount: 0, discountType: null, discountValue: 0, discountAmount: 0, totalAmount: inv.total_amount,
    amountPaid: inv.amount_paid, currency: inv.currency, notes: null, terms: null, status: inv.status, countryCode: 'NG',
  });
  const printed = text.mock.calls.map(call => String(call[0]));
  text.mockRestore();
  return printed.slice(printed.findIndex(line => line.startsWith('Total')));
}
const pressButton = async (biz: string, transferId: string, action: 'confirm' | 'reject') => {
  const res = await PATCH(new Request(`http://x/api/dashboard/pending-transfers/${transferId}`, {
    method: 'PATCH', body: JSON.stringify({ action, business_id: biz, approve_fulfillment: true }),
  }) as never, { params: Promise.resolve({ id: transferId }) });
  return { status: res.status, body: await res.json() };
};
const transferStatus = async (id: string) => (await q('SELECT status FROM public.pending_transfers WHERE id = $1', [id]))[0].status;
const moneyRows = async (biz: string) => (await q(`SELECT (SELECT count(*) FROM public.payments WHERE business_id = $1)::int AS payments,
  (SELECT count(*) FROM public.platform_fees WHERE business_id = $1)::int AS fees`, [biz]))[0];

describe('an invoice paid by a confirmed bank transfer', () => {
  it('is Paid with the money received, and Financials counts it', async () => {
    const x = await plainInvoice();
    expect(await confirm(x.biz, await transfer(x))).toMatchObject({ confirmed: true, entity_type: 'invoice', amount_major: TOTAL });
    expect(await shows(x)).toEqual(paid(TOTAL));
    expect(await financials(x)).toEqual({ revenue: TOTAL, line: TOTAL, feeSummaryComplete: true });
  });

  it('works the same for a Ghana invoice saved and sent from the dashboard', async () => {
    const x = await savedInvoice('GH');
    expect(x.taxed).toBe(false);
    expect(await confirm(x.biz, await transfer(x, TOTAL, 'GHS'))).toMatchObject({ confirmed: true });
    expect(await shows(x)).toEqual(paid(TOTAL));
    expect(await financials(x, 'GHS')).toEqual({ revenue: TOTAL, line: TOTAL, feeSummaryComplete: true });
  });

  for (const [route, account, direct] of [['platform', "Waaiio's account", false], ['byo', "the shop's own account", true]] as const) {
    it(`adds to what was already paid online through ${account}, and the PDF has nothing left to pay`, async () => {
      const x = await plainInvoice();
      const onlineFee = () => q(`SELECT * FROM public.platform_fees WHERE business_id = $1 AND gateway_fee > 0`, [x.biz]) as Promise<Row[]>;
      await payOnline(x, 2000, pool, route);
      expect(await shows(x)).toEqual({ status: 'sent', received: 2000, dated: false, counted: [2000] });
      const feeBefore = await onlineFee();
      expect(feeBefore).toMatchObject([{ transaction_amount: 2000, gateway_fee: 30, is_direct_transfer: direct }]);

      await confirm(x.biz, await transfer(x, 3000));
      expect(await shows(x)).toEqual(paid(2000, 3000));
      expect(await financials(x)).toEqual({ revenue: TOTAL, line: TOTAL, feeSummaryComplete: true });
      expect(await onlineFee()).toEqual(feeBefore);
      const lines = await pdfLines(x);
      expect(lines[lines.indexOf('Amount Paid') + 1]).toMatch(/5,000/);
      expect(lines[lines.indexOf('Balance Due') + 1]).toMatch(/^\D*0(\.00)?$/);
    });
  }

  it('is still marked Paid by a smaller transfer, and shows what really came in', async () => {
    const x = await plainInvoice();
    await confirm(x.biz, await transfer(x, 3000));
    expect(await shows(x)).toEqual(paid(3000));
  });

  it('records the money on a sent invoice whose tax terms are locked', async () => {
    // trg_guard_fee_policy_immutability is switched off inside this rolled-back transaction: until M701 it stopped a taxed
    // confirmation before the invoice step. This proves the locked invoice accepts the amount. Taxed transfers are
    // confirmed end to end in taxed-transfer-confirm-db.test.ts.
    const x = await savedInvoice('NG');
    const [locked] = await q('SELECT tax_terms_locked_at IS NOT NULL AS yes FROM public.invoices WHERE id = $1', [x.id]);
    expect([x.taxed, locked.yes]).toEqual([true, true]);
    const id = await transfer(x);
    await undone(async c => {
      await c.query('ALTER TABLE public.payments DISABLE TRIGGER trg_guard_fee_policy_immutability');
      expect(await confirm(x.biz, id, c)).toMatchObject({ confirmed: true });
      expect(await shows(x, c)).toEqual(paid(TOTAL));
    });
  });
});

describe('the money is counted once, for the right shop', () => {
  it('Confirm pressed twice at the same moment', async () => {
    const x = await plainInvoice();
    const id = await transfer(x);
    const answers = await Promise.all([confirm(x.biz, id), confirm(x.biz, id)]);
    expect(answers.filter(a => a.confirmed)).toHaveLength(1);
    expect(answers.find(a => !a.confirmed)).toEqual({ confirmed: false, reason: 'status_confirmed' });
    expect(await shows(x)).toEqual(paid(TOTAL));
  });

  it('two transfers for one invoice confirmed at the same moment, 10 rounds', async () => {
    for (let round = 0; round < 10; round++) {
      const x = await plainInvoice();
      const ids = [await transfer(x), await transfer(x)];
      const answers = await Promise.all(ids.map(id => confirm(x.biz, id)));
      expect(answers.filter(a => a.confirmed)).toHaveLength(1);
      expect(answers.find(a => !a.confirmed)).toEqual({ confirmed: false, reason: 'invoice_not_payable_or_mismatch' });
      expect(await shows(x)).toEqual(paid(TOTAL));
    }
  });

  it('an invoice already paid online refuses the transfer', async () => {
    const x = await plainInvoice();
    const id = await transfer(x);
    await payOnline(x, TOTAL);
    expect(await confirm(x.biz, id)).toEqual({ confirmed: false, reason: 'invoice_not_payable_or_mismatch' });
    expect(await shows(x)).toEqual(paid(TOTAL));
  });

  it('a customer who pays both ways has both payments counted, as two online payments already are', async () => {
    const [both, online] = [await plainInvoice(), await plainInvoice()];
    await confirm(both.biz, await transfer(both));
    await payOnline(both, TOTAL);
    await payOnline(online, TOTAL);
    await payOnline(online, TOTAL);
    expect(await shows(both)).toEqual(paid(TOTAL, TOTAL));
    expect(await shows(online)).toEqual(paid(TOTAL, TOTAL));
    const lines = await pdfLines(both);
    expect(lines[lines.indexOf('Balance Due') + 1]).toMatch(/-.*5,000/); // paid 5,000 too much
    expect(lines).toEqual(await pdfLines(online));
  });

  it('Confirm and an online payment at the same moment never lose or repeat a payment, 20 rounds', async () => {
    for (let round = 0; round < 20; round++) {
      const x = await plainInvoice();
      const id = await transfer(x);
      const [answer] = await Promise.all([confirm(x.biz, id), payOnline(x, TOTAL)]);
      expect(await shows(x)).toEqual(answer.confirmed ? paid(TOTAL, TOTAL) : paid(TOTAL));
    }
  });

  it('one shop cannot confirm another shop\'s transfer, or a transfer pointing at another shop\'s invoice', async () => {
    const [mine, theirs] = [await plainInvoice(), await plainInvoice()];
    expect(await confirm(mine.biz, await transfer(theirs))).toEqual({ confirmed: false, reason: 'business_mismatch' });
    expect(await confirm(mine.biz, await transfer({ biz: mine.biz, id: theirs.id }))).toEqual({ confirmed: false, reason: 'invoice_not_payable_or_mismatch' });
    expect([await shows(mine), await shows(theirs)]).toEqual([UNPAID, UNPAID]);
  });
});

describe('the buttons on the shop\'s transfer page', () => {
  it('Confirm keeps nothing when the money cannot be recorded, and works when pressed again', async () => {
    const x = await plainInvoice();
    const id = await transfer(x);
    await q(`CREATE FUNCTION public.m700_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'planted failure'; END $$;
      CREATE TRIGGER m700_refuse BEFORE INSERT ON public.invoice_payment_applications FOR EACH ROW EXECUTE FUNCTION public.m700_refuse()`);
    try {
      expect(await pressButton(x.biz, id, 'confirm')).toEqual({ status: 500, body: { error: 'Failed to confirm transfer' } });
    } finally { await q('DROP FUNCTION public.m700_refuse() CASCADE'); }
    expect([await transferStatus(id), await shows(x), await moneyRows(x.biz)]).toEqual(['pending', UNPAID, { payments: 0, fees: 0 }]);

    expect(await pressButton(x.biz, id, 'confirm')).toMatchObject({ status: 200, body: { success: true, status: 'confirmed' } });
    expect([await transferStatus(id), await shows(x), await moneyRows(x.biz)]).toEqual(['confirmed', paid(TOTAL), { payments: 1, fees: 1 }]);
  });

  it('Confirm is refused whenever the invoice step answers that it did not count the payment', async () => {
    const x = await plainInvoice();
    const id = await transfer(x);
    await expect(undone(async c => {
      await c.query(`CREATE OR REPLACE FUNCTION public.apply_invoice_payment(p_invoice_id uuid, p_payment_id uuid) RETURNS jsonb
        LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$ SELECT '{"applied":false,"reason":"planted"}'::jsonb $$`);
      await confirm(x.biz, id, c);
    })).rejects.toThrow('invoice_payment_apply_failed: planted');
  });

  it('Reject leaves the invoice as it was', async () => {
    const x = await plainInvoice();
    const id = await transfer(x);
    expect(await pressButton(x.biz, id, 'reject')).toMatchObject({ status: 200, body: { status: 'rejected' } });
    expect([await transferStatus(id), await shows(x), await moneyRows(x.biz)]).toEqual(['rejected', UNPAID, { payments: 0, fees: 0 }]);
  });
});

const SIG = 'public.confirm_nonorder_transfer_atomic(uuid,uuid,uuid,boolean)';
const M694_MD5 = '882cc64310addc5340514f4a247ebf6b';
const m700 = readFileSync('supabase/migrations/700_invoice_transfer_amount_received.sql', 'utf8');
const rollback = readFileSync('docs/ops/700-invoice-transfer-amount-received-rollback.sql', 'utf8');
const rollbackInTransaction = rollback.replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
const definition = async (db: Db): Promise<string> => (await rowsOf(db, `SELECT pg_get_functiondef('${SIG}'::regprocedure) AS d`))[0].d;
/** Definition fingerprint, SECURITY DEFINER, search_path, owner and exact grants. */
const attributes = async (db: Db) => (await rowsOf(db, `SELECT md5(pg_get_functiondef(oid)) AS md5, prosecdef AS definer,
  proconfig::text AS config, pg_get_userbyid(proowner) AS owner, proacl::text AS acl FROM pg_proc WHERE oid = '${SIG}'::regprocedure`))[0];
const KEPT = { definer: true, config: '{search_path=public}', owner: 'postgres', acl: '{postgres=X/postgres,service_role=X/postgres}' };

describe('invoices confirmed before migration 700', () => {
  it('can be found by their missing payment record, and no new ones appear after it', async () => {
    await undone(async c => {
      const invoices: Invoice[] = [];
      const add = async (...steps: ((x: Invoice) => Promise<unknown>)[]) => {
        const x = await plainInvoice(c);
        invoices.push(x);
        for (const step of steps) await step(x);
      };
      const byTransfer = (amount: number) => async (x: Invoice) => confirm(x.biz, await transfer(x, amount, 'NGN', c), c);
      const online = (amount: number) => (x: Invoice) => payOnline(x, amount, c);
      const missing = async () => (await rowsOf(c, `SELECT i.id, i.amount_paid::float AS received FROM public.invoices i JOIN public.payments p ON p.invoice_id = i.id
        WHERE i.business_id = ANY($1) AND i.status = 'paid' AND p.gateway = 'direct' AND p.payment_method = 'bank_transfer' AND p.status IN ('success', 'refunded')
          AND NOT EXISTS (SELECT 1 FROM public.invoice_payment_applications a WHERE a.invoice_id = i.id AND a.payment_id = p.id)`,
      [invoices.map(x => x.biz)])).sort((a, b) => a.received - b.received).map(row => row.received);

      await c.query(rollbackInTransaction);
      await add(byTransfer(TOTAL));                  // the defect: Paid, 0 received
      await add(online(2000), byTransfer(3000));     // the transfer is missing from the amount
      await add(online(3000), byTransfer(2000));
      await add(byTransfer(TOTAL), online(TOTAL));   // looks right, but the transfer was never counted
      await add(online(TOTAL));                      // online only: not affected
      expect(await missing()).toEqual([0, 2000, 3000, 5000]);

      await c.query(m700);
      await add(byTransfer(TOTAL));
      await add(online(2000), byTransfer(3000));
      expect(await missing()).toEqual([0, 2000, 3000, 5000]);
    });
  });
});

describe('migration 700', () => {
  it('adds five lines to the M694 function, after the invoice is marked paid, and keeps its attributes and grants', async () => {
    const after = (await definition(pool)).split('\n');
    const before = (await undone(async c => { await c.query(rollbackInTransaction); return definition(c); })).split('\n');
    const at = after.findIndex((line, i) => line !== before[i]);
    expect([...after.slice(0, at), ...after.slice(at + 5)]).toEqual(before);
    expect(after.slice(at - 2, at + 5).map(line => line.trim())).toEqual([
      "RAISE EXCEPTION 'invoice_update_failed: invoice % not payable', v_transfer.invoice_id;",
      'END IF;',
      '-- M700: count the money on the same once-only ledger as an online invoice payment.',
      'v_apply := public.apply_invoice_payment(v_transfer.invoice_id, v_payment_id);',
      "IF COALESCE((v_apply->>'applied')::boolean, false) IS NOT TRUE THEN",
      "RAISE EXCEPTION 'invoice_payment_apply_failed: %', v_apply->>'reason';",
      'END IF;',
    ]);
    expect(await attributes(pool)).toMatchObject(KEPT);
  });

  it('writes the same payment row and the same 0% fee row as M694', async () => {
    const x = await plainInvoice();
    const id = await transfer(x);
    const written = (version: 'M694' | 'M700') => undone(async c => {
      if (version === 'M694') await c.query(rollbackInTransaction);
      await confirm(x.biz, id, c);
      const [row] = await rowsOf(c, `SELECT to_jsonb(p) - ARRAY['id','created_at','updated_at','paid_at','finalization_completed_at'] AS payment,
        to_jsonb(f) - ARRAY['id','payment_id','created_at','updated_at'] AS fee, i.amount_paid::float AS received
        FROM public.payments p JOIN public.platform_fees f ON f.payment_id = p.id JOIN public.invoices i ON i.id = p.invoice_id WHERE p.business_id = $1`, [x.biz]);
      return row;
    });
    const [before, after] = [await written('M694'), await written('M700')];
    expect(after.payment).toEqual(before.payment);
    expect(after.fee).toEqual(before.fee);
    expect(after.fee).toMatchObject({ transaction_amount: TOTAL, fee_total: 0, fee_percentage: 0, is_direct_transfer: true });
    expect([before.received, after.received]).toEqual([0, TOTAL]); // the only difference
  });

  it('refuses to replace any other definition, itself included', async () => {
    await expect(undone(c => c.query(m700))).rejects.toThrow('M700 confirm_nonorder_transfer_atomic source drift');
    await expect(undone(async c => {
      await c.query(rollbackInTransaction);
      await c.query((await definition(c)).replace('-- 1. Lock + validate transfer', '-- 1. Lock and validate transfer'));
      await c.query(m700);
    })).rejects.toThrow('M700 confirm_nonorder_transfer_atomic source drift');
  });

  it('the rollback file restores the exact M694 function, refuses a second run, and the migration reapplies', async () => {
    const live = await attributes(pool);
    const c = await pool.connect();
    try {
      await c.query(rollback); // as shipped, with its own BEGIN and COMMIT
      expect(await attributes(c)).toEqual({ md5: M694_MD5, ...KEPT });
      await expect(c.query(rollback)).rejects.toThrow('M700 rollback: confirm_nonorder_transfer_atomic is not the M700 definition');
      await c.query('ROLLBACK');
      await c.query(m700);
      expect(await attributes(c)).toEqual(live);
    } finally { c.release(); }
  });
});
