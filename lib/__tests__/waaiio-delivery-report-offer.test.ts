// Waaiio Delivery PR-5b (M688): the "Anything wrong with order {ref}?" follow-up (Owner decision 2026-12-14, option A),
// run through the real poolRow with a stubbed database, channel and window. Proves: inside the customer's 24-hour window
// one message with a single [Report a problem] button goes on the shop's number; outside it nothing is sent and the row
// is finished (no template); it waits while the job's "delivered" message is still unsent.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ open: true, mayMessage: true, deliveredPending: false }));
vi.mock('@/lib/rider-dispatch/recipients', () => ({
  customerMayGetUpdates: vi.fn(async () => h.mayMessage),
  windowEnd: vi.fn(async () => new Date()),
  windowOpen: vi.fn(() => h.open),
}));

import { poolRow } from '@/lib/waaiio-delivery/jobs/sender';

const TOKEN = 'abcdef0123456789abcdef0123456789';
const RENDER = { kind: 'wd_customer_report_offer', job_id: 'job-1', business_id: 'biz-1', recipient_phone: '2348031234567',
  order_ref: 'ORD-42', shop_name: 'Mama Put', customer_token: TOKEN, still_current: true };

function db() {
  const q: any = {};
  for (const k of ['select', 'eq', 'is', 'limit']) q[k] = () => q;
  q.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: h.deliveredPending ? [{ id: 9 }] : [], error: null }).then(r);
  return { rpc: vi.fn(async () => ({ data: RENDER, error: null })), from: () => q } as any;
}
function resolver() {
  const sender = { sendButtons: vi.fn(async (_a: unknown) => ({ success: true })), sendTemplate: vi.fn(async (_a: unknown) => ({ success: true })) };
  return { sender, r: { resolveByBusinessId: vi.fn(async () => ({ sender, channel: { id: 'ch-1' } })) } as any };
}
const ROW = { id: 10, kind: 'wd_customer_report_offer' } as any;

beforeEach(() => { h.open = true; h.mayMessage = true; h.deliveredPending = false; });

describe('the Report a problem follow-up', () => {
  it('inside the window: one message, one button, on the shop number', async () => {
    const { sender, r } = resolver();
    expect(await poolRow(db(), r, ROW)).toMatchObject({ done: true });
    expect(sender.sendButtons).toHaveBeenCalledTimes(1);
    expect(sender.sendButtons.mock.calls[0][0]).toMatchObject({ to: '2348031234567', body: 'Anything wrong with order ORD-42?',
      buttons: [{ id: `wdc:${TOKEN}:r`, title: 'Report a problem' }], messageCategory: 'service' });
    expect(sender.sendTemplate).not.toHaveBeenCalled();
  });

  it('outside the window: nothing is sent and the row is finished', async () => {
    h.open = false;
    const { sender, r } = resolver();
    expect(await poolRow(db(), r, ROW)).toEqual({ done: true, note: 'window_closed' });
    expect(sender.sendButtons).not.toHaveBeenCalled();
    expect(sender.sendTemplate).not.toHaveBeenCalled();
  });

  it('waits while the "delivered" message is still unsent', async () => {
    h.deliveredPending = true;
    const { sender, r } = resolver();
    expect(await poolRow(db(), r, ROW)).toMatchObject({ done: false });
    expect(sender.sendButtons).not.toHaveBeenCalled();
  });

  it('a customer who stopped updates gets nothing', async () => {
    h.mayMessage = false;
    const { sender, r } = resolver();
    expect((await poolRow(db(), r, ROW)).done).toBe(true);
    expect(sender.sendButtons).not.toHaveBeenCalled();
  });
});
