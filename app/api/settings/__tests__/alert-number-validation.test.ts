/**
 * #1193 S9, F5–F7, F8 (W2b), F16, F33: the server is the only authority for paid WhatsApp alerts.
 * Real route handlers, real agreements module and real ownership check (authenticateRequest);
 * the database, auth admin and shared-channel lookup are doubles. The SQL side of the same rules
 * (bot number, exact price, proven number) is proven in lib/__tests__/merchant-alerts-562-db.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ getUser: vi.fn(), rpc: vi.fn(), from: vi.fn(), getUserById: vi.fn(), shared: vi.fn(), invite: vi.fn(), own: true }));
vi.mock('@supabase/ssr', () => ({ createServerClient: () => ({ auth: { getUser: mocks.getUser } }) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ from: mocks.from, rpc: mocks.rpc, auth: { admin: { getUserById: mocks.getUserById } } }) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimitAsync: async () => ({ allowed: true }) }));
vi.mock('@/lib/merchant-notifications/enrollment', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/merchant-notifications/enrollment');
  return { ...actual, sharedChannel: mocks.shared, issueInvitation: mocks.invite };
});
import { GET, POST } from '@/app/api/settings/whatsapp-alerts/route';
import { POST as addRecipient, DELETE as removeRecipient, PATCH as patchRecipient } from '@/app/api/settings/merchant-notifications/route';
import { BOT_NUMBER_ERROR, ALERTS_UNAVAILABLE } from '@/lib/merchant-notifications/agreements';

const biz = '11111111-1111-4111-8111-111111111111';
const rid = '22222222-2222-4222-8222-222222222222';
const req = (body: unknown, method = 'POST', path = 'whatsapp-alerts') => new NextRequest(`https://www.waaiio.com/api/settings/${path}`,
  { method, headers: { 'content-type': 'application/json', origin: 'https://www.waaiio.com' }, body: JSON.stringify(body) });
const on = (over: Record<string, unknown> = {}) => ({ business_id: biz, action: 'on', number: '+2348012345678', agreed: true, price_minor: 1300, currency: 'NGN', ...over });
const rpcNames = () => mocks.rpc.mock.calls.map(c => c[0]);
let updates: Array<[string, unknown]> = [];
let inFilters: Array<[string, string, string[]]> = [];
let chargedRows: Array<{ estimated_cost_minor: number }> = [];

beforeEach(() => {
  vi.clearAllMocks(); updates = []; inFilters = []; chargedRows = [];
  process.env.MERCHANT_NOTIFICATIONS_ENABLED = 'true'; mocks.own = true;
  mocks.getUser.mockResolvedValue({ data: { user: { id: 'owner-1' } } });
  mocks.shared.mockResolvedValue({ id: 'shared-1', phone_number: '+2340000000000', phone_number_id: 'pn' });
  mocks.getUserById.mockResolvedValue({ data: { user: { phone: '2348012345678', phone_confirmed_at: '2026-11-01T00:00:00Z' } }, error: null });
  mocks.invite.mockResolvedValue({ url: 'https://wa.me/x', expires_at: 'later' });
  mocks.rpc.mockImplementation(async (name: string) => {
    if (name === 'svc_record_merchant_alert_agreement') return { data: { recorded: true, recipient_id: rid, needs_link: false, first_opt_in: true }, error: null };
    if (name === 'svc_merchant_alert_price') return { data: { available: true, cost_minor: 1300, currency: 'NGN', config_version_id: 'c', gate_on: true }, error: null };
    if (name === 'create_merchant_notification_recipient') return { data: { created: true, recipient: { id: rid } }, error: null };
    return { data: 1, error: null };
  });
  mocks.from.mockImplementation((table: string) => {
    const q: any = {};
    for (const m of ['select', 'eq', 'is', 'order', 'gte', 'limit']) q[m] = () => q;
    q.in = (column: string, values: string[]) => { inFilters.push([table, column, values]); return q; };
    q.range = async (from: number) => ({ data: table === 'message_send_attempts' && from === 0 ? chargedRows : [], error: null });
    q.update = (v: unknown) => { updates.push([table, v]); return q; };
    q.maybeSingle = async () => ({ data: table === 'businesses' ? (mocks.own ? { id: biz } : null)
      : table === 'merchant_notification_recipients' ? { id: rid, channel: 'whatsapp', address: '+2348099999999' } : null, error: null });
    q.then = (r: (v: unknown) => unknown) => r({ data: null, error: null });
    return q;
  });
});

describe('#1193 paid WhatsApp alert agreement routes', () => {
  it('S9/F5: refuses without the tick; nothing is recorded', async () => {
    const res = await POST(req(on({ agreed: false })));
    expect(res.status).toBe(400);
    expect(rpcNames()).not.toContain('svc_record_merchant_alert_agreement');
  });

  it('S9: another business owner is refused before any write', async () => {
    mocks.own = false;
    expect((await POST(req(on()))).status).toBe(403);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('F7/Q2: the OTP-proven sign-in phone is recorded as proven; a different number is not and gets the link', async () => {
    expect((await POST(req(on()))).status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith('svc_record_merchant_alert_agreement', expect.objectContaining({
      p_business_id: biz, p_user_id: 'owner-1', p_address: '+2348012345678', p_kind: 'own', p_price_minor: 1300, p_currency: 'NGN',
      p_channel_id: 'shared-1', p_owner_proven: true, p_notice_version: 'merchant-alerts-paid-v1' }));
    mocks.rpc.mockClear();
    mocks.rpc.mockImplementation(async () => ({ data: { recorded: true, recipient_id: rid, needs_link: true }, error: null }));
    const res = await POST(req(on({ number: '+2348087654321' })));
    expect(await res.json()).toMatchObject({ on: true, confirmed: false, invitation: { url: 'https://wa.me/x' } });
    expect(mocks.rpc).toHaveBeenCalledWith('svc_record_merchant_alert_agreement', expect.objectContaining({ p_owner_proven: false }));
    expect(mocks.invite).toHaveBeenCalledWith(expect.anything(), biz, rid);
  });

  it('Q2: an unconfirmed or edited phone is never treated as proven', async () => {
    mocks.getUserById.mockResolvedValue({ data: { user: { phone: '2348012345678', phone_confirmed_at: null } }, error: null });
    await POST(req(on()));
    expect(mocks.rpc).toHaveBeenCalledWith('svc_record_merchant_alert_agreement', expect.objectContaining({ p_owner_proven: false }));
  });

  it('F7/W8: a bot number is refused with the approved wording', async () => {
    mocks.rpc.mockResolvedValue({ data: { recorded: false, reason: 'bot_number' }, error: null });
    const res = await POST(req(on()));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(BOT_NUMBER_ERROR);
    expect(mocks.invite).not.toHaveBeenCalled();
  });

  it('S4: a price that is no longer live is refused (shown must equal charged)', async () => {
    mocks.rpc.mockResolvedValue({ data: { recorded: false, reason: 'price_changed' }, error: null });
    expect((await POST(req(on({ price_minor: 1000 })))).status).toBe(409);
  });

  it('F34/W13: no shared Waaiio number → not available, nothing recorded', async () => {
    mocks.shared.mockResolvedValue(null);
    const res = await POST(req(on()));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe(ALERTS_UNAVAILABLE);
    expect(rpcNames()).not.toContain('svc_record_merchant_alert_agreement');
  });

  it('F16: switching off is recorded on the server, even with the rollout flag off', async () => {
    process.env.MERCHANT_NOTIFICATIONS_ENABLED = 'false';
    expect((await POST(req({ business_id: biz, action: 'off' }))).status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith('svc_merchant_alerts_off', { p_business_id: biz });
  });

  it('F5/F34: GET returns the live price and availability for the notice', async () => {
    const res = await GET(new NextRequest(`https://www.waaiio.com/api/settings/whatsapp-alerts?business_id=${biz}`));
    expect(await res.json()).toMatchObject({ enabled: true, available: true, price: { cost_minor: 1300, currency: 'NGN', gate_on: true } });
  });

  it('F13: alerts charged this month count the v1 alert and the rich order and booking alerts', async () => {
    chargedRows = [{ estimated_cost_minor: 1300 }, { estimated_cost_minor: 1300 }];
    const body = await (await GET(new NextRequest(`https://www.waaiio.com/api/settings/whatsapp-alerts?business_id=${biz}`))).json();
    expect(inFilters).toContainEqual(['message_send_attempts', 'template_name', ['name_waaiio_merchant_alert_v1', 'waaiio_order_alert_v1', 'waaiio_booking_alert_v1']]);
    expect(body.stats).toMatchObject({ sent_this_month: 2, charged_minor: 2600 });
  });

  it('F8/W2b: a staff WhatsApp number needs the tick, and the agreement is recorded before the recipient', async () => {
    const body = { business_id: biz, label: 'Staff', channel: 'whatsapp', address: '+2348099999999', events: ['sale'] };
    expect((await addRecipient(req(body, 'POST', 'merchant-notifications'))).status).toBe(400);
    expect(rpcNames()).toEqual([]);
    expect((await addRecipient(req({ ...body, agreed: true, price_minor: 1300, currency: 'NGN' }, 'POST', 'merchant-notifications'))).status).toBe(201);
    expect(rpcNames()).toEqual(['svc_record_merchant_alert_agreement', 'create_merchant_notification_recipient']);
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({ p_kind: 'other', p_owner_proven: false, p_address: '+2348099999999' });
  });

  it('F33: removing a WhatsApp recipient also ends its agreement (no further charge)', async () => {
    expect((await removeRecipient(req({ business_id: biz, id: rid }, 'DELETE', 'merchant-notifications'))).status).toBe(200);
    expect(updates).toContainEqual(['merchant_alert_agreements', expect.objectContaining({ revoked_reason: 'removed' })]);
  });

  it('Q18: a business with staff numbers only can resume (owner only, server-side); nothing else changes', async () => {
    expect((await POST(req({ business_id: biz, action: 'resume' }))).status).toBe(200);
    expect(updates).toContainEqual(['merchant_alert_settings', expect.objectContaining({ paused_at: null })]);
    expect(rpcNames()).not.toContain('svc_record_merchant_alert_agreement');
    mocks.own = false; updates = [];
    expect((await POST(req({ business_id: biz, action: 'resume' }))).status).toBe(403);
    expect(updates).toEqual([]);
  });

  it('F13: the monthly charged total pages past the API row limit', async () => {
    const pageRows = (n: number) => Array.from({ length: n }, () => ({ estimated_cost_minor: 1300 }));
    let attemptsPage = 0;
    mocks.from.mockImplementation((table: string) => {
      const q: any = {};
      for (const m of ['select', 'eq', 'is', 'order', 'gte', 'limit', 'in']) q[m] = () => q;
      q.range = () => { const rows = pageRows(attemptsPage++ === 0 ? 1000 : 1); return Promise.resolve({ data: rows, error: null }); };
      q.maybeSingle = async () => ({ data: table === 'businesses' ? { id: biz } : null, error: null });
      q.then = (r: (v: unknown) => unknown) => r({ data: [], error: null, count: 0 });
      return q;
    });
    const res = await GET(new NextRequest(`https://www.waaiio.com/api/settings/whatsapp-alerts?business_id=${biz}`));
    expect((await res.json()).stats.charged_minor).toBe(1001 * 1300);
  });

  it('F6/Q1b: a staff number is re-confirmed at the new price via PATCH reconfirm; the owner row is refused', async () => {
    const res = await patchRecipient(req({ business_id: biz, id: rid, reconfirm: true, agreed: true, price_minor: 1500, currency: 'NGN' }, 'PATCH', 'merchant-notifications'));
    expect(res.status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledWith('svc_record_merchant_alert_agreement', expect.objectContaining({ p_kind: 'other', p_address: '+2348099999999', p_price_minor: 1500 }));
    mocks.rpc.mockClear();
    expect((await patchRecipient(req({ business_id: biz, id: rid, reconfirm: true, agreed: false, price_minor: 1500, currency: 'NGN' }, 'PATCH', 'merchant-notifications'))).status).toBe(400);
    expect(rpcNames()).not.toContain('svc_record_merchant_alert_agreement');
  });

  it('F13/F7/F28/Q18: GET returns delivered count (charged, billing on), paused, legacy, price change and the proven phone', async () => {
    let page = 0;
    mocks.from.mockImplementation((table: string) => {
      const q: any = {};
      for (const m of ['select', 'eq', 'is', 'order', 'gte', 'limit', 'in']) q[m] = () => q;
      q.range = async () => ({ data: page++ === 0 ? [{ estimated_cost_minor: 1300 }, { estimated_cost_minor: 1300 }] : [], error: null });
      const rows: Record<string, unknown> = {
        businesses: { id: biz }, merchant_alert_settings: { paused_at: '2026-11-29T00:00:00Z' },
        whatsapp_config: { notify_whatsapp_enabled: true, notify_whatsapp_phone: '+2348033333333' },
      };
      q.maybeSingle = async () => ({ data: rows[table] ?? null, error: null });
      q.then = (r: (v: unknown) => unknown) => r({ data: [], error: null, count: 7 });
      return q;
    });
    const body = await (await GET(new NextRequest(`https://www.waaiio.com/api/settings/whatsapp-alerts?business_id=${biz}`))).json();
    expect(body).toMatchObject({ paused: true, legacy: { number: '+2348033333333' }, default_number: '+2348012345678',
      stats: { sent_this_month: 2, charged_minor: 2600 }, owner: null, price_change: null });
  });
});
