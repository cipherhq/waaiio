/**
 * Late payment part 3 (L3), F19 — the no-second-charge policy (late-payment-guard.ts).
 *
 * findOrderLateBlock is the one place that decides whether an order is blocked.
 * Proves it blocks an unresolved payment_review or closed-order `late`, lets an
 * "already paid" late through (balance link still works), ignores internal_review
 * and resolved records, and fails closed on a read error. Uses the in-memory
 * query builder so the real PostgREST filters run, not a mocked call list.
 */
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createMemoryDb, type MemoryDb } from '../../__tests__/helpers/memory-db';
import { findOrderLateBlock } from '../late-payment-guard';

vi.mock('@/lib/logger', () => ({ logger: { withContext: () => ({ error: vi.fn() }), error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const ORDER = 'order-1';
const OTHER = 'order-2';

function db(rows: Array<Record<string, unknown>>): MemoryDb {
  return createMemoryDb({ late_payments: rows });
}
const as = (d: MemoryDb) => d as unknown as SupabaseClient;

function rec(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `r-${Math.random().toString(36).slice(2)}`,
    order_id: ORDER, kind: 'late', reason: 'order_closed', state: 'open',
    created_at: '2026-12-10T00:00:00Z', ...over,
  };
}

describe('findOrderLateBlock (F19)', () => {
  it('blocks an open closed-order late record', async () => {
    const { block, error } = await findOrderLateBlock(as(db([rec()])), ORDER);
    expect(error).toBe(false);
    expect(block).toMatchObject({ kind: 'late', reason: 'order_closed' });
  });

  it('blocks an open payment_review (any reason)', async () => {
    const { block } = await findOrderLateBlock(as(db([rec({ kind: 'payment_review', reason: 'two_orders' })])), ORDER);
    expect(block).toMatchObject({ kind: 'payment_review', reason: 'two_orders' });
  });

  it('blocks a payment_review that is refund_started', async () => {
    const { block } = await findOrderLateBlock(as(db([rec({ kind: 'payment_review', state: 'refund_started' })])), ORDER);
    expect(block).not.toBeNull();
  });

  it('does NOT block an already-paid late (balance link must still work)', async () => {
    for (const reason of ['paid_online', 'paid_by_transfer']) {
      const { block, error } = await findOrderLateBlock(as(db([rec({ kind: 'late', reason })])), ORDER);
      expect(error).toBe(false);
      expect(block).toBeNull();
    }
  });

  it('never blocks on an internal_review record', async () => {
    const { block } = await findOrderLateBlock(as(db([rec({ kind: 'internal_review', reason: 'business_mismatch' })])), ORDER);
    expect(block).toBeNull();
  });

  it('ignores resolved records (refunded / closed_by_hand)', async () => {
    for (const state of ['refunded', 'closed_by_hand']) {
      const { block } = await findOrderLateBlock(as(db([rec({ state })])), ORDER);
      expect(block).toBeNull();
    }
  });

  it('ignores records for a different order', async () => {
    const { block } = await findOrderLateBlock(as(db([rec({ order_id: OTHER })])), ORDER);
    expect(block).toBeNull();
  });

  it('blocks when a blocking record sits alongside an already-paid one (any blocking row is enough)', async () => {
    const d = db([
      rec({ kind: 'late', reason: 'paid_online', created_at: '2026-12-09T00:00:00Z' }),
      rec({ kind: 'payment_review', reason: 'two_orders', created_at: '2026-12-10T00:00:00Z' }),
    ]);
    const { block } = await findOrderLateBlock(as(d), ORDER);
    expect(block).toMatchObject({ kind: 'payment_review' });
  });

  it('fails closed on a read error', async () => {
    const d = db([rec()]);
    d.failReads.add('late_payments');
    const { block, error } = await findOrderLateBlock(as(d), ORDER);
    expect(error).toBe(true);
    expect(block).toBeNull();
  });
});
