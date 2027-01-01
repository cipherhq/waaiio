/**
 * #1710 follow-ups (reviewers A and B on #1751): waitlist Notify
 * - claims each entry (waiting → notified, only while still waiting) BEFORE sending, so two Notify
 *   requests at once can't both message the same customer; a failed send puts the entry back;
 * - takes `count` only as a whole number from 1 to 50.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryDb } from './helpers/memory-db';

const h = vi.hoisted(() => ({
  sent: [] as Array<Record<string, unknown>>,
  failTo: new Set<string>(),
  onSend: null as null | (() => void),
  db: null as any,
}));

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/channels/send-with-template', () => ({ templateCategory: async () => null }));
const sender = {
  sendText: async (m: Record<string, unknown>) => {
    h.onSend?.();
    h.sent.push(m);
    if (h.failTo.has(String(m.to))) throw new Error('send refused');
    return { success: true };
  },
};
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class { async resolveByBusinessId() { return { channel: { id: 'ch-1' }, sender }; } },
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/api-auth', () => ({ authenticateRequest: async () => ({ user: { id: 'owner-1' }, service: h.db }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/channels/send-or-email', () => ({
  findCustomerEmail: async () => null,
  sendOrEmail: async (o: { sender: typeof sender; to: string; text: string }) => {
    try { await o.sender.sendText({ to: o.to, text: o.text }); return { whatsapp: 'sent', email: 'no_address' }; }
    catch { return { whatsapp: 'failed', email: 'no_address' }; }
  },
}));

const BIZ = '11111111-1111-4111-8111-111111111111';
const entry = (n: number) => ({ id: `w${n}`, business_id: BIZ, customer_phone: `+234800000000${n}`, customer_name: `C${n}`, status: 'waiting', notified_at: null, created_at: `2026-11-0${n}T00:00:00Z` });

async function notify(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/waitlist/notify/route');
  const { NextRequest } = await import('next/server');
  const res = await POST(new NextRequest('https://app.test/api/waitlist/notify', { method: 'POST', body: JSON.stringify({ businessId: BIZ, ...body }) }));
  return { status: res.status, body: await res.json() };
}
const statuses = () => Object.fromEntries((h.db.tables.waitlist_entries as Array<{ id: string; status: string }>).map(r => [r.id, r.status]));

beforeEach(() => {
  h.sent.length = 0; h.failTo.clear(); h.onSend = null;
  h.db = createMemoryDb({ businesses: [{ id: BIZ, name: 'Biz' }], waitlist_entries: [entry(1), entry(2), entry(3)] });
});

describe('#1710 waitlist Notify claims the entry before sending', () => {
  it('an entry another request already notified is not messaged again', async () => {
    // The other request claims w1 after this one read the list but before it sends.
    let raced = false;
    const rows = h.db.tables.waitlist_entries as Array<{ id: string; status: string }>;
    const origFrom = h.db.from.bind(h.db);
    h.db.from = (t: string) => {
      const q = origFrom(t);
      if (t === 'waitlist_entries' && !raced) {
        const origUpdate = q.update.bind(q);
        q.update = (row: Record<string, unknown>) => {
          if (!raced && row.status === 'notified') { raced = true; rows[0].status = 'notified'; }
          return origUpdate(row);
        };
      }
      return q;
    };
    const { body } = await notify({ entryId: 'w1' });
    expect(h.sent).toEqual([]);
    expect(body.notified_count).toBe(0);
  });

  it('the entry is already notified when the message goes out', async () => {
    let statusAtSend: string | undefined;
    h.onSend = () => { statusAtSend = statuses().w1; };
    await notify({ entryId: 'w1' });
    expect(statusAtSend).toBe('notified');
    expect(statuses().w1).toBe('notified');
  });

  it('a send that reaches no one puts the entry back to waiting', async () => {
    h.failTo.add('2348000000001');
    const { body } = await notify({ entryId: 'w1' });
    expect(body.notified_count).toBe(0);
    expect(statuses().w1).toBe('waiting');
    expect((h.db.tables.waitlist_entries as Array<{ notified_at: unknown }>)[0].notified_at).toBeNull();
  });

  it('a "no" reply during a send that then reaches no one still puts the entry back to waiting', async () => {
    // The bot's yes/no handler sees the claimed (notified) entry and marks it expired before the send fails.
    h.failTo.add('2348000000001');
    h.onSend = () => { (h.db.tables.waitlist_entries as Array<{ id: string; status: string }>)[0].status = 'expired'; };
    const { body } = await notify({ entryId: 'w1' });
    expect(body.notified_count).toBe(0);
    expect(statuses().w1).toBe('waiting');
  });

  it('bulk: unreachable first customer goes back to waiting, the next is told', async () => {
    h.failTo.add('2348000000001');
    const { body } = await notify({ count: 1 });
    expect(body.notified_count).toBe(1);
    expect(statuses()).toEqual({ w1: 'waiting', w2: 'notified', w3: 'waiting' });
  });
});

describe('#1710 waitlist Notify count', () => {
  it.each([0, -1, 2.5, 51, '5', 'abc', null, true])('rejects count %j with 400 and sends nothing', async count => {
    const { status } = await notify({ count });
    expect(status).toBe(400);
    expect(h.sent).toEqual([]);
    expect(Object.values(statuses())).toEqual(['waiting', 'waiting', 'waiting']);
  });

  it.each([1, 50])('accepts count %j', async count => {
    const { status } = await notify({ count });
    expect(status).toBe(200);
  });

  it('no count: the first 5 (unchanged default)', async () => {
    h.db = createMemoryDb({ businesses: [{ id: BIZ, name: 'Biz' }], waitlist_entries: [1, 2, 3, 4, 5, 6, 7].map(entry) });
    const { status, body } = await notify({});
    expect(status).toBe(200);
    expect(body.notified_count).toBe(5);
    expect(statuses()).toEqual({ w1: 'notified', w2: 'notified', w3: 'notified', w4: 'notified', w5: 'notified', w6: 'waiting', w7: 'waiting' });
  });
});

describe('#1710 waitlist Notify: an error after the claim', () => {
  it('puts the entry back to waiting', async () => {
    const mod = await import('@/lib/channels/send-or-email');
    const spy = vi.spyOn(mod, 'findCustomerEmail').mockRejectedValueOnce(new Error('lookup failed'));
    const { body } = await notify({ entryId: 'w1' });
    expect(body.notified_count).toBe(0);
    expect(statuses().w1).toBe('waiting');
    spy.mockRestore();
  });
});

describe('#1710 waitlist Notify: a put-back that fails', () => {
  function failPutBacks(times: number) {
    let left = times;
    const origFrom = h.db.from.bind(h.db);
    h.db.from = (t: string) => {
      const q = origFrom(t);
      if (t !== 'waitlist_entries') return q;
      const origUpdate = q.update.bind(q);
      q.update = (row: Record<string, unknown>) => {
        if (row.status === 'waiting' && left > 0) {
          left--;
          const failed: Record<string, unknown> = {};
          for (const m of ['eq', 'in', 'select']) failed[m] = () => failed;
          failed.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'write failed' } }).then(r);
          return failed;
        }
        return origUpdate(row);
      };
      return q;
    };
  }

  it('is tried again, so the customer goes back to waiting', async () => {
    h.failTo.add('2348000000001');
    failPutBacks(1);
    await notify({ entryId: 'w1' });
    expect(statuses().w1).toBe('waiting');
  });

  it('that keeps failing is logged as an error naming the entry', async () => {
    const { logger } = await import('@/lib/logger');
    h.failTo.add('2348000000001');
    failPutBacks(5);
    await notify({ entryId: 'w1' });
    expect(vi.mocked(logger.error).mock.calls.some(c => String(c[0]).includes('put back') && c.includes('w1'))).toBe(true);
  });
});

describe('#1710 Owner 2026-12-31 "Try them last": bulk Notify tries never-failed customers first', () => {
  // created_at day n; a failed send stamped updated_at later than created_at.
  const waiting = (n: number, failedAt?: string) => ({
    id: `w${n}`, business_id: BIZ, customer_phone: `+2348000${String(n).padStart(5, '0')}`, customer_name: `C${n}`,
    status: 'waiting', notified_at: null,
    created_at: new Date(Date.UTC(2026, 10, n)).toISOString(),
    updated_at: failedAt ?? new Date(Date.UTC(2026, 10, n)).toISOString(),
  });
  const seed = (rows: ReturnType<typeof waiting>[]) => { h.db = createMemoryDb({ businesses: [{ id: BIZ, name: 'Biz' }], waitlist_entries: rows }); };

  it('25 customers who failed before sit at the front: the first never-failed customer behind them is told', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => waiting(i + 1, '2026-12-30T10:00:00.000Z'));
    rows.push(waiting(26));
    seed(rows);
    const { body } = await notify({ count: 1 });
    expect(body.notified_count).toBe(1);
    expect(statuses().w26).toBe('notified');
    expect(h.sent.map(s => s.to)).toEqual(['234800000026']);
  });

  it('never-failed go oldest first, then failed ones, the longest-ago failure first', async () => {
    seed([waiting(1, '2026-12-30T12:00:00.000Z'), waiting(2, '2026-12-29T12:00:00.000Z'), waiting(3), waiting(4)]);
    const { body } = await notify({ count: 4 });
    expect(body.notified_count).toBe(4);
    expect(h.sent.map(s => s.to)).toEqual(['234800000003', '234800000004', '234800000002', '234800000001']);
  });

  it('nobody is removed: a failed customer stays waiting, stamped, and is still tried after the others', async () => {
    seed([waiting(1), waiting(2)]);
    h.failTo.add('234800000001');
    const before = Date.now();
    await notify({ count: 1 });
    const row = (h.db.tables.waitlist_entries as Array<{ id: string; status: string; updated_at: string }>).find(r => r.id === 'w1')!;
    expect(row.status).toBe('waiting');
    expect(new Date(row.updated_at).getTime()).toBeGreaterThanOrEqual(before);
    h.sent.length = 0; h.failTo.clear();
    await notify({ count: 1 });
    expect(h.sent.map(s => s.to)).toEqual(['234800000001']);
  });
});

describe('#1710 "Try them last" past the first page of the waiting list (Graphify on #1753)', () => {
  it('1,000 failed customers first, one never-failed customer after them: that customer is told', async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      id: `f${i}`, business_id: BIZ, customer_phone: `+2347${String(i).padStart(9, '0')}`, customer_name: `F${i}`,
      status: 'waiting', notified_at: null,
      created_at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
      updated_at: '2026-12-30T10:00:00.000Z',
    }));
    rows.push({ id: 'fresh', business_id: BIZ, customer_phone: '+2348999999999', customer_name: 'New', status: 'waiting', notified_at: null,
      created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z' });
    h.db = createMemoryDb({ businesses: [{ id: BIZ, name: 'Biz' }], waitlist_entries: rows });
    const { body } = await notify({ count: 1 });
    expect(body.notified_count).toBe(1);
    expect(h.sent.map(s => s.to)).toEqual(['2348999999999']);
  });
});

describe('#1710 waitlist Notify: the waiting list cannot be read (Graphify on #1753)', () => {
  it('fails with a server error and sends nothing, instead of reporting nobody waiting', async () => {
    const origFrom = h.db.from.bind(h.db);
    h.db.from = (t: string) => {
      const q = origFrom(t);
      if (t !== 'waitlist_entries') return q;
      const failing: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'order', 'range', 'limit']) failing[m] = () => failing;
      failing.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'read failed' } }).then(r);
      return failing;
    };
    const { status } = await notify({ count: 2 });
    expect(status).toBe(500);
    expect(h.sent).toEqual([]);
  });
});

describe('#1710 waitlist Notify reads only as much of the list as it needs (Graphify on #1753)', () => {
  it('1,500 never-failed customers, count 1: one page is read, and the oldest is told', async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => {
      const at = new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString();
      return { id: `n${i}`, business_id: BIZ, customer_phone: `+2347${String(i).padStart(9, '0')}`, customer_name: `N${i}`,
        status: 'waiting', notified_at: null, created_at: at, updated_at: at };
    });
    h.db = createMemoryDb({ businesses: [{ id: BIZ, name: 'Biz' }], waitlist_entries: rows });
    let pagesRead = 0;
    const origFrom = h.db.from.bind(h.db);
    h.db.from = (t: string) => {
      const q = origFrom(t);
      if (t === 'waitlist_entries') {
        const origRange = q.range.bind(q);
        q.range = (a: number, b: number) => { pagesRead++; return origRange(a, b); };
      }
      return q;
    };
    const { body } = await notify({ count: 1 });
    expect(body.notified_count).toBe(1);
    expect(h.sent.map(s => s.to)).toEqual(['2347000000000']);
    expect(pagesRead).toBe(1);
  });
});
