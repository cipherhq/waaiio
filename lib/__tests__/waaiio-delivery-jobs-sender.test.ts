// Waaiio Delivery PR-5a (M617): the pool sender gives back the rows it claimed but had no time to start. Run through
// the real drainPoolOutbox with a stubbed database. Proves: each unstarted row's lease is cleared and its attempt
// returned, fenced on (id, attempts, not done), so a backlog never uses up a row's attempts without a send; a row
// someone else already moved (the fence matches nothing) is not counted. A No rider question with no customer phone
// applies the default at once (svc_wdj_customer_unreachable 'no_phone'); other kinds with no phone are just done.
// A rider's job message that can't be sent is retried, and on the last attempt the desk is told (record_send failed).
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/platform-whatsapp', () => ({ sendPlatformMessage: vi.fn() }));
vi.mock('@/lib/rider-dispatch/job-view', () => ({ loadItems: vi.fn(async () => ({ lines: ['1 x Cake'], pkg: null })) }));

import { sendPlatformMessage } from '@/lib/auth/platform-whatsapp';
import { drainPoolOutbox, poolRow } from '@/lib/waaiio-delivery/jobs/sender';

type Update = { values: Record<string, unknown>; filters: [string, string, unknown][] };

function db(rows: Array<{ id: number; attempts: number }>, fenced: Set<number> = new Set()) {
  const updates: Update[] = [];
  const from = (table: string) => {
    expect(table).toBe('delivery_outbox');
    const u: Update = { values: {}, filters: [] };
    const scan: any = { limit: async () => ({ data: [], error: null }) };
    for (const method of ['eq', 'is', 'lt', 'order']) scan[method] = () => scan;
    const q: any = {
      update: (values: Record<string, unknown>) => { u.values = values; updates.push(u); return q; },
      eq: (col: string, v: unknown) => { u.filters.push(['eq', col, v]); return q; },
      is: (col: string, v: unknown) => { u.filters.push(['is', col, v]); return q; },
      select: (columns: string) => {
        if (columns.includes('claimed_until')) return scan;
        const id = u.filters.find(f => f[1] === 'id')?.[2] as number;
        return Promise.resolve({ data: fenced.has(id) ? [] : [{ id }], error: null });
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
    // started, the expired-claim scan, the round check and the claim time are "now"; by the first row the run is out of time.
    let calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (++calls <= 4 ? 1_000 : 1_000_000_000));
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

describe('poolRow: no customer phone', () => {
  const row = (kind: string) => ({ id: 9, kind, attempts: 0, business_id: 'b', order_id: 'o', job_id: 'j', recipient_phone: null, step: 'v1', payload: {} }) as any;
  const client = (kind: string) => {
    const rpc = vi.fn(async (fn: string) => fn === 'svc_wdj_render'
      ? { data: { kind, job_id: 'j', business_id: 'b', still_current: true, recipient_phone: null }, error: null }
      : { data: { ok: true, reply: 'default_applied' }, error: null });
    return { rpc } as any;
  };
  it('No rider: the customer cannot be asked, so the default applies at once', async () => {
    const c = client('wd_customer_no_rider');
    expect(await poolRow(c, {} as any, row('wd_customer_no_rider'))).toEqual({ done: true, note: 'customer_no_phone' });
    expect(c.rpc).toHaveBeenCalledWith('svc_wdj_customer_unreachable', { p_job_id: 'j', p_why: 'no_phone' });
  });
  it('another customer message with no phone is done without calling anything else', async () => {
    const c = client('wd_customer_refund');
    expect((await poolRow(c, {} as any, row('wd_customer_refund'))).done).toBe(true);
    expect(c.rpc).toHaveBeenCalledTimes(1);
  });
});

describe('poolRow: the rider\'s job message cannot be sent', () => {
  const REVEAL = { pickup_address: '12 Allen Avenue', pickup_notes: null, pickup_phone: null, pickup_lat: 0, pickup_lng: 0,
    dropoff_address: '5 Bode Thomas Street', dropoff_notes: null, dropoff_lat: 0, dropoff_lng: 0, customer_phone: '2348011112222', pickup_code: '1234' };
  const row = (attempts: number) => ({ id: 7, kind: 'wd_rider_job', attempts, business_id: 'b', order_id: 'o', job_id: 'j', recipient_phone: '2348000000001', step: 'v1', payload: {} }) as any;
  const client = () => {
    const rpc = vi.fn(async (fn: string) => fn === 'svc_wdj_render'
      ? { data: { kind: 'wd_rider_job', job_id: 'j', order_id: 'o', business_id: 'b', still_current: true, recipient_phone: '2348000000001',
          shop_name: 'Shop', order_ref: 'ORD-1', ready_at: null, reveal: REVEAL }, error: null }
      : { data: null, error: null });
    return { rpc } as any;
  };
  it('retries before the last attempt, then tells the desk on the last one', async () => {
    vi.mocked(sendPlatformMessage).mockResolvedValue(null);
    const early = client();
    expect(await poolRow(early, {} as any, row(3))).toEqual({ done: false, error: 'send_failed' });
    expect(early.rpc).not.toHaveBeenCalledWith('svc_wdj_record_send', expect.anything());
    const last = client();
    expect(await poolRow(last, {} as any, row(5))).toEqual({ done: true, note: 'rider_not_told' });
    expect(last.rpc).toHaveBeenCalledWith('svc_wdj_record_send', { p_outbox_id: 7, p_meta_message_id: null, p_failed: true });
  });
});
