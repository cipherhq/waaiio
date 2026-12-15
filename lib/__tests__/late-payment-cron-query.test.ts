/**
 * Late payment part 2 (S15d): the reconciliation job's query leaves out every payment that has a
 * late, payment-review or internal-review record. Runs the real GET handler and records the exact
 * query it builds. The relationship the embed relies on is proven on real PostgreSQL in
 * late-payments-607-db.test.ts; real PostgREST execution is checked on staging after M607.
 */
import { describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

const calls: [string, unknown[]][] = [];
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@/lib/observability/cron', () => ({
  createCronLogger: () => ({ started: vi.fn(), completed: vi.fn(), failed: vi.fn(), item: vi.fn(), warn: vi.fn() }),
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/payments/process-success', () => ({ processSuccessfulPayment: vi.fn() }));
vi.mock('@/lib/payments/send-confirmation', () => ({ sendProactiveConfirmation: vi.fn() }));
vi.mock('@/lib/payments/tax-authority', () => ({ confirmTaxPaymentFailure: vi.fn() }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => {
    const chain: Record<string, unknown> = {};
    for (const m of ['from', 'select', 'or', 'is', 'lt', 'eq', 'in', 'order']) {
      chain[m] = (...args: unknown[]) => { calls.push([m, args]); return chain; };
    }
    chain.limit = (...args: unknown[]) => { calls.push(['limit', args]); return Promise.resolve({ data: [], error: null }); };
    return chain;
  },
}));

describe('S15d: reconciliation job query', () => {
  it('embeds late_payments as a left join and keeps only payments with no record, before the 50-row limit', async () => {
    const { GET } = await import('@/app/api/cron/payment-reconciliation/route');
    const res = await GET(new NextRequest('https://example.test/api/cron/payment-reconciliation'));
    expect(res.status).toBe(200);
    // The L3 notice sweep (from 'late_payments') runs first; scope to the reconciliation
    // query, which reads 'payments'.
    const fromPayments = calls.findIndex(([m, args]) => m === 'from' && (args as unknown[])[0] === 'payments');
    expect(fromPayments).toBeGreaterThanOrEqual(0);
    const q = calls.slice(fromPayments);
    const select = q.find(([m]) => m === 'select')![1][0] as string;
    expect(select.split(',').map(s => s.trim())).toContain('late_payments!left(id)');
    const names = q.map(([m]) => m);
    expect(q).toContainEqual(['is', ['late_payments', null]]);
    expect(names.indexOf('is')).toBeLessThan(names.indexOf('limit'));
    expect(calls.at(-1)).toEqual(['limit', [50]]);
  }, 30000); // the route's dynamic import pulls a large module graph on a cold run
});

describe('L4: the notice sweep while the customer notice is held', () => {
  it('asks only for an unsent shop or admin notice (no customer clause), so held cases never crowd the sweep', async () => {
    calls.length = 0;
    const { GET } = await import('@/app/api/cron/payment-reconciliation/route');
    await GET(new NextRequest('https://example.test/api/cron/payment-reconciliation'));
    const fromLate = calls.findIndex(([m, args]) => m === 'from' && (args as unknown[])[0] === 'late_payments');
    expect(fromLate).toBeGreaterThanOrEqual(0);
    const orCall = calls.slice(fromLate).find(([m]) => m === 'or')!;
    expect(orCall[1][0]).toBe('shop_notice_sent_at.is.null,admin_email_sent_at.is.null');
  }, 30000);
});

