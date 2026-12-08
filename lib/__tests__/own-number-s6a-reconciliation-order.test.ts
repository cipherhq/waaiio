/**
 * Own number S6a §2.4: payment reconciliation reads its 50 rows oldest first, with the filter and the limit
 * unchanged. The route runs for real; its database client records the query it is given.
 */
import { describe, expect, it, vi } from 'vitest';

const { queries } = vi.hoisted(() => ({ queries: [] as { table: string; calls: [string, unknown[]][] }[] }));

vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@/lib/logger', () => {
  const log: Record<string, unknown> = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  log.withContext = () => log;
  return { logger: log, generateRequestId: () => 'req-1' };
});
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/payments/process-success', () => ({ processSuccessfulPayment: vi.fn() }));
vi.mock('@/lib/payments/send-confirmation', () => ({ sendProactiveConfirmation: vi.fn() }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      const q = { table, calls: [] as [string, unknown[]][] };
      queries.push(q);
      const b: Record<string, unknown> = {};
      for (const m of ['select', 'or', 'lt', 'eq', 'is', 'in', 'not', 'order', 'limit']) {
        b[m] = (...a: unknown[]) => { q.calls.push([m, a]); return b; };
      }
      b.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(ok);
      return b;
    },
    rpc: vi.fn(async () => ({ data: null, error: null })),
  }),
}));

describe('S6a payment reconciliation order', () => {
  it('oldest first, then the same limit of 50, same filter', async () => {
    const { GET } = await import('@/app/api/cron/payment-reconciliation/route');
    const res = await GET(new Request('http://x/api/cron/payment-reconciliation') as never);
    expect(await res.json()).toEqual({ ok: true, processed: 0 });
    const stale = queries[0];
    expect(stale.table).toBe('payments');
    expect(stale.calls.map(([m]) => m)).toEqual(['select', 'or', 'lt', 'order', 'limit']);
    expect(stale.calls.find(([m]) => m === 'order')?.[1]).toEqual(['created_at', { ascending: true }]);
    expect(stale.calls.find(([m]) => m === 'limit')?.[1]).toEqual([50]);
    expect(String(stale.calls.find(([m]) => m === 'or')?.[1][0])).toContain('confirmation_terminal_reason.is.null');
  });
});
