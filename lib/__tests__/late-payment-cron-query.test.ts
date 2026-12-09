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
    expect(calls[0]).toEqual(['from', ['payments']]);
    const select = calls.find(([m]) => m === 'select')![1][0] as string;
    expect(select.split(',').map(s => s.trim())).toContain('late_payments!left(id)');
    const names = calls.map(([m]) => m);
    expect(calls).toContainEqual(['is', ['late_payments', null]]);
    expect(names.indexOf('is')).toBeLessThan(names.indexOf('limit'));
    expect(calls.at(-1)).toEqual(['limit', [50]]);
  });
});
