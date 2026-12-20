/**
 * Late payment part 3 (L3), F21/F24/F22 — the admin read-only "Late payments"
 * route (app/api/admin/late-payments). Runs the real handler on an in-memory DB.
 *
 * Proves: admin + finance only (support/operations refused); labels rendered on
 * the server — custody (LU2) and kind (LU5) — with the raw custody enum never
 * returned; the due date (B13); who was told; F22 (late/payment_review never a
 * sale, internal_review flagged as one); F24 (Waaiio-held total per currency,
 * over every open/refund_started held case, not the page); a read failure is a
 * 500, not an empty list.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';

type Role = 'admin' | 'support' | 'finance' | 'operations';
const m = vi.hoisted(() => ({ admin: null as null | { role: Role }, requiredRoles: [] as unknown[], db: null as unknown as MemoryDb }));

vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: async (_req: unknown, opts?: { requiredRole?: Role | Role[] }) => {
    m.requiredRoles.push(opts?.requiredRole);
    if (!m.admin) return null;
    const required = opts?.requiredRole ? ([] as Role[]).concat(opts.requiredRole) : null;
    return required && !required.includes(m.admin.role) ? null : { role: m.admin.role, id: 'u1', email: 'a@test' };
  },
}));
vi.mock('@/lib/admin-cors', () => ({ adminCorsHeaders: () => ({}) }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.db }));

import { GET } from '@/app/api/admin/late-payments/route';

const req = (query = '') => new NextRequest(`https://staging.waaiio.com/api/admin/late-payments${query}`, { method: 'GET' });

function seed(): MemoryDb {
  return createMemoryDb({
    late_payments: [
      { id: 'r1', payment_id: 'p1', business_id: 'b1', order_id: 'o1', kind: 'late', reason: 'order_closed', custody: 'waaiio_held', provider: 'paystack', provider_fee: '75.00', waaiio_share_taken: '150.00', amount: '5000.00', currency: 'NGN', state: 'open', close_result: null, closed_at: null, created_at: '2026-12-10T00:00:00Z', shop_notice_sent_at: '2026-12-10T01:00:00Z', customer_notice_sent_at: null, admin_email_sent_at: null },
      { id: 'r2', payment_id: 'p2', business_id: 'b2', order_id: null, kind: 'payment_review', reason: 'two_orders', custody: 'unknown', provider: 'stripe', provider_fee: null, waaiio_share_taken: null, amount: '20.00', currency: 'USD', state: 'open', close_result: null, closed_at: null, created_at: '2026-12-11T00:00:00Z', shop_notice_sent_at: null, customer_notice_sent_at: null, admin_email_sent_at: null },
      { id: 'r3', payment_id: 'p3', business_id: 'b1', order_id: 'o3', kind: 'internal_review', reason: 'business_mismatch', custody: 'merchant_own', provider: 'paystack', provider_fee: null, waaiio_share_taken: null, amount: '3000.00', currency: 'NGN', state: 'open', close_result: null, closed_at: null, created_at: '2026-12-12T00:00:00Z', shop_notice_sent_at: null, customer_notice_sent_at: null, admin_email_sent_at: null },
      // Another Waaiio-held NGN case → adds to the F24 total.
      { id: 'r4', payment_id: 'p4', business_id: 'b2', order_id: 'o4', kind: 'late', reason: 'order_closed', custody: 'waaiio_held', provider: 'paystack', provider_fee: null, waaiio_share_taken: null, amount: '1000.00', currency: 'NGN', state: 'refund_started', close_result: null, closed_at: null, created_at: '2026-12-09T00:00:00Z', shop_notice_sent_at: null, customer_notice_sent_at: null, admin_email_sent_at: null },
      // Held but already refunded → NOT in the F24 total.
      { id: 'r5', payment_id: 'p5', business_id: 'b2', order_id: 'o5', kind: 'late', reason: 'order_closed', custody: 'waaiio_held', provider: 'paystack', provider_fee: null, waaiio_share_taken: null, amount: '999.00', currency: 'NGN', state: 'refunded', close_result: null, closed_at: null, created_at: '2026-12-08T00:00:00Z', shop_notice_sent_at: null, customer_notice_sent_at: null, admin_email_sent_at: null },
    ],
    businesses: [{ id: 'b1', name: 'Mama Put' }, { id: 'b2', name: 'Detty Events' }],
    orders: [{ id: 'o1', reference_code: 'WA-OR-7777' }, { id: 'o3', reference_code: 'WA-OR-3333' }, { id: 'o4', reference_code: 'WA-OR-4444' }, { id: 'o5', reference_code: 'WA-OR-5555' }],
    late_payment_events: [
      { late_payment_id: 'r1', at: '2026-12-10T00:00:00Z', role: 'system', from_state: null, to_state: 'open', reference: null, reason: 'order_closed' },
    ],
  });
}

beforeEach(() => { m.admin = { role: 'admin' }; m.requiredRoles = []; m.db = seed(); });

describe('GET /api/admin/late-payments — access', () => {
  it('requires a signed-in admin', async () => {
    m.admin = null;
    expect((await GET(req())).status).toBe(403);
  });
  it('is admin + finance only', async () => {
    expect(m.admin).toBeTruthy();
    await GET(req());
    expect(m.requiredRoles[0]).toEqual(['admin', 'finance']);
    m.admin = { role: 'support' };
    expect((await GET(req())).status).toBe(403);
    m.admin = { role: 'finance' };
    expect((await GET(req())).status).toBe(200);
  });
  it('rejects a bad offset', async () => {
    expect((await GET(req('?offset=abc'))).status).toBe(400);
  });
});

describe('GET /api/admin/late-payments — rows', () => {
  it('shows only durable DVA route markers and delivery states for a marked case', async () => {
    const r = m.db.tables.late_payments.find(row => row.id === 'r1')!;
    r.customer_notice_route='dva';
    r.customer_notice_sent_at='historical mark must not be used';
    m.db.tables.dva_late_notices=[{
      late_payment_id:'r1',w11a_due_at:'2026-12-10T00:00:00Z',w11a_sent_at:null,w11a_outcome:'resolved_first',
      w11b_due_at:'2026-12-11T00:00:00Z',w11b_sent_at:'2026-12-11T01:00:00Z',w11b_outcome:'sent',
      w22b_due_at:'2026-12-10T00:00:00Z',w22b_sent_at:'2026-12-10T01:00:00Z',
      w30_created_at:'2026-12-10T00:00:00Z',private_contact:'do-not-expose',
    }];
    const response=await GET(req());
    expect(response.status).toBe(200);
    const body=await response.json();
    const dva=body.data.find((row: {id:string})=> row.id==='r1');
    expect(dva.told).toEqual({shop:true,customer:false,admin:true});
    expect(dva.notice_route).toBe('account_number');
    expect(dva.notice_delivery).toEqual({
      customer:'Not confirmed (resolved before a send was confirmed)',customer_return:'Told (email)',
      shop:'Told (dashboard)',admin:'Told (admin list)',
    });
    expect(JSON.stringify(body)).not.toContain('do-not-expose');
    const legacy=body.data.find((row:{id:string})=>row.id==='r2');
    expect(legacy).not.toHaveProperty('notice_route');
  });

  it('renders custody (LU2) and kind (LU5) labels on the server, no raw custody', async () => {
    const json = await (await GET(req())).json();
    const r1 = json.data.find((r: { id: string }) => r.id === 'r1');
    expect(r1.custody_label).toBe('Held by Waaiio');
    expect(r1.kind_label).toBe('Closed order');
    expect(r1).not.toHaveProperty('custody');
    expect(r1.business).toBe('Mama Put');
    expect(r1.order).toBe('WA-OR-7777');
    expect(r1.due_date).toBe('Thursday 17 December'); // B13 from 2026-12-10
    expect(r1.told).toEqual({ shop: true, customer: false, admin: false });
    expect(r1.history).toHaveLength(1);
  });

  it('admin sees the "Not known" custody label (shops do not)', async () => {
    const json = await (await GET(req())).json();
    const r2 = json.data.find((r: { id: string }) => r.id === 'r2');
    expect(r2.custody_label).toBe('Not known');
    expect(r2.kind_label).toBe('Payment to check');
    expect(r2.order).toBeNull();
  });

  it('F22: late/payment_review are not sales; internal_review is flagged as one', async () => {
    const json = await (await GET(req())).json();
    const by = Object.fromEntries(json.data.map((r: { id: string; counts_as_sale: boolean }) => [r.id, r.counts_as_sale]));
    expect(by.r1).toBe(false);
    expect(by.r2).toBe(false);
    expect(by.r3).toBe(true); // internal_review keeps its real success
  });
});

describe('GET /api/admin/late-payments — F24 held total', () => {
  it('sums Waaiio-held open/refund_started per currency, not refunded', async () => {
    const json = await (await GET(req())).json();
    // r1 (5000 open) + r4 (1000 refund_started) = 6000.00 NGN; r5 (999 refunded) excluded; USD none held.
    expect(json.waaiioHeldByCurrency).toEqual({ NGN: '6000.00' });
  });
});

describe('GET /api/admin/late-payments — failure', () => {
  it('a read failure is a 500, not an empty list', async () => {
    m.db.failReads.add('late_payments');
    expect((await GET(req())).status).toBe(500);
  });
});
