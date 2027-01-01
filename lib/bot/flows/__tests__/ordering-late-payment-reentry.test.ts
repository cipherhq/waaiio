/**
 * Late payment part 3 (L3), F19 — the primary no-second-charge surface: the
 * ordering flow's process_order step. On re-entry into a chat whose order has an
 * unresolved late / payment-review record, the step must tell the customer and
 * stop, before it cancels, re-creates, offers a saved card, makes a link or
 * takes a bank transfer. "Already paid" and internal-review records do not block;
 * a fresh order (no order_id) is never even looked up; a lookup error fails closed.
 *
 * Drives the real step.prompt() with the in-memory query builder as ctx.supabase.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockContext, getStep } from './helpers';
import { orderingFlow } from '../ordering.flow';
import { createMemoryDb, type MemoryDb } from '../../../__tests__/helpers/memory-db';

vi.mock('@/lib/logger', () => ({ logger: { withContext: () => ({ error: vi.fn(), warn: vi.fn() }), error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const step = getStep(orderingFlow, 'process_order');
const ORDER = 'order-1';

/** A memory DB that records which tables were read, used as ctx.supabase. */
function dbWithLate(rows: Array<Record<string, unknown>>): { db: MemoryDb; tablesRead: string[] } {
  const db = createMemoryDb({ late_payments: rows });
  const tablesRead: string[] = [];
  const realFrom = db.from.bind(db);
  (db as unknown as { from: (t: string) => unknown }).from = (t: string) => { tablesRead.push(t); return realFrom(t); };
  return { db, tablesRead };
}

function rec(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'r1', order_id: ORDER, kind: 'late', reason: 'order_closed', state: 'open', created_at: '2026-12-10T00:00:00Z', ...over };
}

function ctxWith(db: MemoryDb, data: Record<string, unknown>) {
  return createMockContext({
    supabase: db as unknown as never,
    session: { id: 's1', user_id: 'u1', business_id: 'b1', current_step: 'process_order', version: 0, session_data: data },
    business: { id: 'b1', name: 'Mama Put', slug: 'mama-put', category: 'other' as never, flow_type: 'ordering' as never, subscription_tier: 'starter', trial_ends_at: new Date(Date.now() + 86400000).toISOString(), metadata: {} },
  });
}

function textOf(messages: Array<Record<string, unknown>>): string {
  return messages.map(m => ('text' in m ? m.text : 'body' in m ? m.body : '')).join(' ');
}

beforeEach(() => vi.clearAllMocks());

describe('process_order F19 re-entry guard', () => {
  it('payment_review → tells the customer it is being checked (LW18), no link/cancel', async () => {
    const { db } = dbWithLate([rec({ kind: 'payment_review', reason: 'two_orders' })]);
    const msgs = await step.prompt(ctxWith(db, { order_id: ORDER, reference_code: 'WA-OR-7777', cart: [{ product_id: 'p1', name: 'X', quantity: 1, price: 1000 }] }));
    const t = textOf(msgs as unknown as Array<Record<string, unknown>>);
    expect(t).toContain('being checked by a person');
    expect(t).toContain('*WA-OR-7777*');
    expect(t).not.toContain('Continue');
    expect(t).not.toContain('bank transfer');
  });

  it('late closed order → LW3 closed text, stops', async () => {
    const { db } = dbWithLate([rec({ kind: 'late', reason: 'order_closed' })]);
    const msgs = await step.prompt(ctxWith(db, { order_id: ORDER, reference_code: 'WA-OR-7777', cart: [{ product_id: 'p1', name: 'X', quantity: 1, price: 1000 }] }));
    const t = textOf(msgs as unknown as Array<Record<string, unknown>>);
    expect(t).toContain('this order is closed');
    expect(t).toContain('Order *WA-OR-7777* was not confirmed.');
    expect(t).toContain('Thursday 17 December'); // B13 due date
  });

  it('lookup error fails closed with a retry message', async () => {
    const { db } = dbWithLate([rec()]);
    db.failReads.add('late_payments');
    const msgs = await step.prompt(ctxWith(db, { order_id: ORDER, reference_code: 'WA-OR-7777', cart: [{ product_id: 'p1', name: 'X', quantity: 1, price: 1000 }] }));
    expect(textOf(msgs as unknown as Array<Record<string, unknown>>)).toContain('⚠️ Something went wrong.\n👉 Please try again.');
  });

  it('a fresh order (no order_id) is never looked up in late_payments', async () => {
    const { db, tablesRead } = dbWithLate([rec()]);
    // No order_id → guard skipped. Downstream may do its own work; we only assert
    // the late-payment lookup never ran (the guard did not block a fresh order).
    try {
      await step.prompt(ctxWith(db, { cart: [{ product_id: 'p1', name: 'X', quantity: 1, price: 1000 }] }));
    } catch {
      /* downstream order-creation needs more seed than this test provides; irrelevant to F19 */
    }
    expect(tablesRead).not.toContain('late_payments');
  });
});

/**
 * The full F19 decision matrix from the contract (r6.1 §11 rows 17–18): which
 * records block a re-entry and which let it through. BLOCK_PHRASES are the only
 * two early-stop texts the guard can emit (LW3 closed / LW18). A non-blocking
 * record must leave none of them AND must still have been looked up (so the
 * guard genuinely consulted it and chose not to block — not merely skipped it).
 */
describe('process_order F19 re-entry matrix (r6.1 §11)', () => {
  const BLOCK_PHRASES = ['this order is closed', 'being checked by a person'];
  const DATA = { order_id: ORDER, reference_code: 'WA-OR-7777', cart: [{ product_id: 'p1', name: 'X', quantity: 1, price: 1000 }] };

  async function run(records: Array<Record<string, unknown>>) {
    const { db, tablesRead } = dbWithLate(records);
    let text = '';
    try { text = textOf(await step.prompt(ctxWith(db, DATA)) as unknown as Array<Record<string, unknown>>); }
    catch { /* a non-blocking re-entry falls through to order processing, which needs more seed */ }
    return { tablesRead, text };
  }
  const blocks = (t: string) => BLOCK_PHRASES.some(p => t.includes(p));

  it('blocks: late order_closed, open', async () => {
    expect(blocks((await run([rec({ reason: 'order_closed', state: 'open' })])).text)).toBe(true);
  });

  it('blocks: late order_closed still open while a refund has started (state refund_started)', async () => {
    expect(blocks((await run([rec({ reason: 'order_closed', state: 'refund_started' })])).text)).toBe(true);
  });

  it('blocks: any payment_review reason (business_mismatch)', async () => {
    expect(blocks((await run([rec({ kind: 'payment_review', reason: 'business_mismatch', state: 'open' })])).text)).toBe(true);
  });

  it('blocks: a blocking record wins over an "already paid" one on the same order', async () => {
    const { text } = await run([rec({ reason: 'paid_online', state: 'open' }), rec({ id: 'r2', reason: 'order_closed', state: 'open' })]);
    expect(blocks(text)).toBe(true);
  });

  for (const reason of ['paid_online', 'paid_by_transfer']) {
    it(`does not block: an "already paid" late record (${reason}) — a balance link may still go out`, async () => {
      const { tablesRead, text } = await run([rec({ reason, state: 'open' })]);
      expect(tablesRead).toContain('late_payments'); // the guard consulted it
      expect(blocks(text)).toBe(false);              // and chose not to block
    });
  }

  it('does not block: internal_review (admin-list-only; excluded by the kind filter)', async () => {
    const { tablesRead, text } = await run([rec({ kind: 'internal_review', reason: 'two_orders', state: 'open' })]);
    expect(tablesRead).toContain('late_payments');
    expect(blocks(text)).toBe(false);
  });

  for (const state of ['refunded', 'closed_by_hand']) {
    it(`does not block: a resolved record (state ${state}) is out of the guard's state filter`, async () => {
      const { tablesRead, text } = await run([rec({ reason: 'order_closed', state })]);
      expect(tablesRead).toContain('late_payments');
      expect(blocks(text)).toBe(false);
    });
  }
});
