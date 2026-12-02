/**
 * #1180 F10f: a merchant moving a booking from the dashboard asks no
 * questions and leaves the booking's pre-booking answers unchanged. The route
 * runs as a handler with mocked dependencies; every write is recorded.
 * (Regression guard: this behaviour is unchanged by #1180.)
 */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const writes = vi.hoisted(() => [] as Array<{ table: string; op: string; payload: unknown }>);
const rpcs = vi.hoisted(() => [] as Array<{ name: string; params: Record<string, unknown> }>);
const service = vi.hoisted(() => {
  const chain = (table: string, data: unknown) => {
    const c: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'in', 'is', 'order', 'limit', 'delete']) c[m] = () => c;
    for (const op of ['update', 'insert', 'upsert']) c[op] = (payload: unknown) => { writes.push({ table, op, payload }); return c; };
    c.maybeSingle = async () => ({ data, error: null });
    c.single = async () => ({ data, error: null });
    c.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(r);
    return c;
  };
  return {
    from: (t: string) => chain(t, t === 'bookings' ? {
      flow_type: 'scheduling', id: 'bk-1', business_id: 'biz-1', service_id: 's1',
      metadata: { custom_answers: { q1: 'Bring a towel' } },
      businesses: { name: 'Healing Labs', metadata: { pre_booking_questions: [{ id: 'q1', question: 'Anything?', applies_to: ['scheduling'] }] } },
    } : null),
    rpc: async (name: string, params: Record<string, unknown>) => { rpcs.push({ name, params }); return { data: { rescheduled: true, old_date: '2026-11-20' }, error: null }; },
  };
});

vi.mock('@/lib/intake/send', () => ({ syncIntakeExpiry: vi.fn(async () => undefined) }));
vi.mock('@/lib/api-auth', () => ({ authenticateRequest: async () => ({ user: { id: 'owner-1' }, businessId: 'biz-1', service }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => service }));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireAnyCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { async resolveByBusinessId() { return null; } } }));
vi.mock('@/lib/channels/send-or-email', () => ({ sendOrEmail: vi.fn(async () => undefined) }));
vi.mock('@/lib/email/templates', () => ({ businessNotificationEmail: () => ({ subject: 'T', html: '' }) }));
vi.mock('@/lib/waitlist/auto-notify', () => ({ notifyWaitlistOnSlotOpen: vi.fn(async () => undefined) }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { POST } from '@/app/api/bookings/[id]/reschedule/route';

beforeEach(() => { writes.length = 0; rpcs.length = 0; });

describe('#1180 F10f: dashboard reschedule keeps the answers', () => {
  it('moves the booking without writing booking metadata', async () => {
    const res = await POST(new NextRequest('http://x/api/bookings/bk-1/reschedule', {
      method: 'POST', body: JSON.stringify({ newDate: '2026-11-25', newTime: '15:30', businessId: 'biz-1' }),
    }), { params: Promise.resolve({ id: 'bk-1' }) });
    expect(res.status).toBe(200);
    expect(rpcs.map(r => r.name)).toContain('reschedule_booking_atomic');
    // reschedule_booking_atomic (migration 478) never updates metadata, and the route writes none.
    expect(rpcs.find(r => r.name === 'reschedule_booking_atomic')!.params).not.toHaveProperty('p_metadata');
    const bookingWrites = writes.filter(w => w.table === 'bookings');
    expect(bookingWrites.filter(w => JSON.stringify(w.payload).includes('custom_answers') || JSON.stringify(w.payload).includes('metadata'))).toEqual([]);
  });
});
