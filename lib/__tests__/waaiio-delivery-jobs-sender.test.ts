// Waaiio Delivery PR-5a (M617): the pool sender gives back the rows it claimed but had no time to start. Run through
// the real drainPoolOutbox with a stubbed database. Proves: each unstarted row's lease is cleared and its attempt
// returned, fenced on (id, attempts, not done), so a backlog never uses up a row's attempts without a send; a row
// someone else already moved (the fence matches nothing) is not counted.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/platform-whatsapp', () => ({ sendPlatformMessage: vi.fn() }));

import { drainPoolOutbox } from '@/lib/waaiio-delivery/jobs/sender';

type Update = { values: Record<string, unknown>; filters: [string, string, unknown][] };

function db(rows: Array<{ id: number; attempts: number }>, fenced: Set<number> = new Set()) {
  const updates: Update[] = [];
  const from = (table: string) => {
    expect(table).toBe('delivery_outbox');
    const u: Update = { values: {}, filters: [] };
    const q: any = {
      update: (values: Record<string, unknown>) => { u.values = values; updates.push(u); return q; },
      eq: (col: string, v: unknown) => { u.filters.push(['eq', col, v]); return q; },
      is: (col: string, v: unknown) => { u.filters.push(['is', col, v]); return q; },
      select: async () => {
        const id = u.filters.find(f => f[1] === 'id')?.[2] as number;
        return { data: fenced.has(id) ? [] : [{ id }], error: null };
      },
    };
    return q;
  };
  const rpc = vi.fn(async () => ({
    data: rows.map(r => ({ ...r, business_id: 'b', order_id: 'o', job_id: 'j', kind: 'wd_rider_job', recipient_phone: '234', step: 'v1', payload: {} })),
    error: null,
  }));
  return { client: { rpc, from } as any, updates, rpc };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('drainPoolOutbox: out of time', () => {
  it('gives every unstarted row back with its attempt, fenced on id, attempts and not done', async () => {
    // started, the round check and the claim time are "now"; by the first row the run is out of time.
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (++calls <= 3 ? 1_000 : 1_000_000_000));
    const d = db([{ id: 1, attempts: 1 }, { id: 2, attempts: 3 }, { id: 3, attempts: 0 }], new Set([3]));
    const out = await drainPoolOutbox(d.client, { resolver: {} as any });
    expect(out).toEqual({ claimed: 3, done: 0, retried: 0, released: 2 });
    expect(d.updates.map(u => u.values)).toEqual([
      { claimed_until: null, attempts: 0 },
      { claimed_until: null, attempts: 2 },
      { claimed_until: null, attempts: 0 },
    ]);
    expect(d.updates[1].filters).toEqual([['eq', 'id', 2], ['eq', 'attempts', 3], ['is', 'done_at', null]]);
  });
});
