/**
 * Late payment part 4 (L4), F16 / S11: the notice sweep once the customer notice is
 * switched on (CUSTOMER_NOTICE_APPROVED = true; it is false on main until the Owner
 * approves the translations). Runs the real GET handler with the switch forced on and
 * records the exact `.or(...)` filter it builds, then sends that filter through the real
 * PostgREST client (@supabase/postgrest-js) to show the request it becomes.
 *
 * What this proves: the filter text, its 24-hour window, and the client's encoding as
 * one `or=(…, and(…))` logic tree. What it does not prove: the PostgREST server's own
 * parsing (no PostgREST server runs in these CI jobs).
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PostgrestClient } from '@supabase/postgrest-js';

const calls: [string, unknown[]][] = [];
vi.mock('@/lib/payments/late-payment-customer-notice', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/late-payment-customer-notice')>()),
  CUSTOMER_NOTICE_APPROVED: true,
}));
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

const NOW = new Date('2026-12-14T21:30:00.000Z');
const DAY_AGO = '2026-12-13T21:30:00.000Z';
const EXPECTED = `shop_notice_sent_at.is.null,admin_email_sent_at.is.null,and(customer_notice_sent_at.is.null,created_at.gt.${DAY_AGO})`;

afterEach(() => { vi.useRealTimers(); });

async function sweepFilter(): Promise<{ or: string; query: [string, unknown[]][] }> {
  calls.length = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  const { GET } = await import('@/app/api/cron/payment-reconciliation/route');
  const res = await GET(new NextRequest('https://example.test/api/cron/payment-reconciliation'));
  expect(res.status).toBe(200);
  const fromLate = calls.findIndex(([m, args]) => m === 'from' && (args as unknown[])[0] === 'late_payments');
  expect(fromLate).toBeGreaterThanOrEqual(0);
  const fromPayments = calls.findIndex(([m, args], i) => i > fromLate && m === 'from' && (args as unknown[])[0] === 'payments');
  const query = calls.slice(fromLate, fromPayments < 0 ? undefined : fromPayments);
  return { or: query.find(([m]) => m === 'or')![1][0] as string, query };
}

describe('L4: the notice sweep with the customer notice switched on', () => {
  it('adds the customer clause: unsent customer notice AND a case younger than 24 hours, beside the shop/admin clauses', async () => {
    const { or, query } = await sweepFilter();
    expect(or).toBe(EXPECTED);
    // The rest of the sweep is unchanged: kinds, open states, oldest first, 50 rows.
    expect(query).toContainEqual(['in', ['kind', ['late', 'payment_review']]]);
    expect(query).toContainEqual(['in', ['state', ['open', 'refund_started']]]);
    expect(query).toContainEqual(['order', ['created_at', { ascending: true }]]);
    expect(query).toContainEqual(['limit', [50]]);
  }, 30000); // the route's dynamic import pulls a large module graph on a cold run

  it('the real PostgREST client sends it as one or=(…) tree with the nested and(…) intact', async () => {
    const { or } = await sweepFilter();
    let url: URL | null = null;
    const client = new PostgrestClient('https://db.test/rest/v1', {
      fetch: (async (input: RequestInfo | URL) => {
        url = new URL(String(input));
        return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });
    await client.from('late_payments').select('id')
      .in('kind', ['late', 'payment_review'])
      .in('state', ['open', 'refund_started'])
      .or(or)
      .order('created_at', { ascending: true })
      .limit(50);
    expect(url).not.toBeNull();
    const params = (url as unknown as URL).searchParams;
    expect(params.getAll('or')).toEqual([`(${EXPECTED})`]);
    // Balanced parentheses, and the ISO time carries no character that ends a logic-tree value.
    const tree = params.get('or')!;
    let depth = 0;
    for (const ch of tree) { depth += ch === '(' ? 1 : ch === ')' ? -1 : 0; expect(depth).toBeGreaterThanOrEqual(0); }
    expect(depth).toBe(0);
    expect(DAY_AGO).not.toMatch(/[,()]/);
  }, 30000);
});
