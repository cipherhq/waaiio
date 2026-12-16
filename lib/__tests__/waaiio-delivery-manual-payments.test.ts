/**
 * Waaiio Delivery rider payments made by hand (M631): the app side. The SQL (two people, refusals, closing the
 * automatic payouts, reversal, the MY PAY rows) is proven on real PostgreSQL in waaiio-delivery-631.pg.test.ts; here,
 * with the database stubbed:
 *
 *   route     admin + finance only; input checks before any database call; a step-up is required; each action calls
 *             exactly one svc_wdmp_* function with the values the admin sent; a refusal answers 409 with its code; a
 *             step-up refusal from the database answers 403; names are added to the lists
 *   step-up   the params the admin app signs are the text the database rebuilds (sorted ids, end spaces trimmed)
 *   copy      the new MY PAY lines (wording sent to the coordinator for the Owner's OK) and the date format
 *   MY PAY    the handler reads svc_wdmp_statement for the rider's own phone and still answers if that read fails
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const s = vi.hoisted(() => ({
  role: 'admin' as string | null,
  rpc: vi.fn(),
  tables: {} as Record<string, unknown[]>,
  fromCalls: [] as string[],
}));
vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: vi.fn(async (_req: unknown, opts: { requiredRole: string[] }) =>
    (s.role && opts.requiredRole.includes(s.role) ? { userId: 'admin-1', role: s.role, sessionId: 'sess-1' } : null)),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: s.rpc,
    from: (table: string) => {
      s.fromCalls.push(table);
      const q: any = {};
      for (const k of ['select', 'eq', 'order', 'limit', 'in']) q[k] = () => q;
      q.then = (res: any) => res({ data: s.tables[table] ?? [], error: null });
      return q;
    },
  }),
}));

import { GET, POST } from '@/app/api/admin/waaiio-delivery/manual-payments/route';
import { manualPayDecideStepUpParams, manualPayRecordStepUpParams, manualPayReverseStepUpParams, sortedEarningIds } from '@/lib/waaiio-delivery/payouts/manual-step-up';
import { PAYOUT_COPY, shortDate, statementText } from '@/lib/waaiio-delivery/payouts/copy';
import { clearRiderSwitchCache, handlePoolRiderMessage } from '@/lib/waaiio-delivery/riders/whatsapp';

const URL = '/api/admin/waaiio-delivery/manual-payments';
const post = (body: unknown) => POST(new NextRequest(`http://localhost${URL}`, { method: 'POST', body: JSON.stringify(body) }));
const get = (qs = '') => GET(new NextRequest(`http://localhost${URL}${qs}`));
const RIDER = '11111111-1111-4111-8111-111111111111';
const E1 = 'bbbbbbbb-2222-4222-8222-222222222222';
const E2 = 'aaaaaaaa-3333-4333-8333-333333333333';
const PAY = '44444444-4444-4444-8444-444444444444';
const STEP = '55555555-5555-4555-8555-555555555555';
const RECORD = { action: 'record', riderId: RIDER, earningIds: [E1, E2], amountMinor: 350000, bankReference: ' GTB-0001 ', paidOn: '2026-12-14', note: '', stepUpId: STEP };

beforeEach(() => {
  s.role = 'admin'; s.tables = {}; s.fromCalls = [];
  s.rpc.mockReset();
  s.rpc.mockResolvedValue({ data: { ok: true, status: 'awaiting_confirmation' }, error: null });
});

describe('manual payments route', () => {
  it('admin and finance only, for reading and for every action', async () => {
    for (const role of ['operations', 'support', null]) {
      s.role = role;
      expect((await get()).status).toBe(403);
      expect((await post(RECORD)).status).toBe(403);
      expect((await post({ action: 'confirm', paymentId: PAY, note: '', stepUpId: STEP })).status).toBe(403);
    }
    expect(s.rpc).not.toHaveBeenCalled();
    for (const role of ['admin', 'finance']) {
      s.role = role;
      expect((await post(RECORD)).status).toBe(200);
    }
  });

  it('bad input is refused before any database call', async () => {
    const bad: Array<Record<string, unknown>> = [
      { ...RECORD, action: 'pay' },
      { ...RECORD, riderId: 'nope' },
      { ...RECORD, amountMinor: 0 },
      { ...RECORD, amountMinor: 12.5 },
      { ...RECORD, bankReference: 'a b' },
      { ...RECORD, paidOn: '14/12/2026' },
      { ...RECORD, earningIds: [] },
      { ...RECORD, earningIds: [E1, E1] },
      { ...RECORD, earningIds: ['x'] },
      { ...RECORD, note: 'no' },
      { action: 'cancel', paymentId: PAY, note: '', stepUpId: STEP },
      { action: 'reverse', paymentId: PAY, note: 'ab', stepUpId: STEP },
      { action: 'confirm', paymentId: 'x', note: '', stepUpId: STEP },
    ];
    for (const body of bad) expect((await post(body)).status).toBe(400);
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('M635: the date paid must be a real calendar day; an impossible one is refused with the usual words, before the database', async () => {
    for (const paidOn of ['2026-02-30', '2026-04-31', '2025-02-29', '2026-13-01', '2026-00-10', '2026-12-00']) {
      const res = await post({ ...RECORD, paidOn });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid request' });
    }
    expect(s.rpc).not.toHaveBeenCalled();
    for (const paidOn of ['2024-02-29', '2026-12-31', '2026-01-01']) expect((await post({ ...RECORD, paidOn })).status).toBe(200);
    expect(s.rpc).toHaveBeenCalledTimes(3);
  });

  it('a step-up is required', async () => {
    const res = await post({ ...RECORD, stepUpId: undefined });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('step_up_required');
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('each action calls exactly one svc_wdmp_* function with what the admin sent', async () => {
    await post(RECORD);
    await post({ action: 'confirm', paymentId: PAY, note: '', stepUpId: STEP });
    await post({ action: 'cancel', paymentId: PAY, note: ' Wrong rider ', stepUpId: STEP });
    await post({ action: 'reverse', paymentId: PAY, note: 'Bank returned it', stepUpId: STEP });
    const base = { p_admin_id: 'admin-1', p_session_id: 'sess-1', p_step_up_id: STEP };
    expect(s.rpc.mock.calls).toEqual([
      ['svc_wdmp_record', { ...base, p_rider_id: RIDER, p_earning_ids: [E1, E2], p_amount_minor: 350000, p_bank_reference: 'GTB-0001', p_paid_on: '2026-12-14', p_note: '', p_over_reason: '' }],
      ['svc_wdmp_decide', { ...base, p_payment_id: PAY, p_action: 'confirm', p_note: '' }],
      ['svc_wdmp_decide', { ...base, p_payment_id: PAY, p_action: 'cancel', p_note: 'Wrong rider' }],
      ['svc_wdmp_reverse', { ...base, p_payment_id: PAY, p_note: 'Bank returned it' }],
    ]);
    // Waaiio sends no money: nothing but the one database call per action.
    expect(s.fromCalls).toEqual([]);
  });

  it('more than owed: the reason is sent trimmed; a too-short or too-long reason is refused before the database', async () => {
    await post({ ...RECORD, amountMinor: 3850000, overReason: '  Advance for next week  ' });
    expect(s.rpc.mock.calls[0][1]).toMatchObject({ p_amount_minor: 3850000, p_over_reason: 'Advance for next week' });
    for (const overReason of ['ok', 'x'.repeat(301)]) {
      const res = await post({ ...RECORD, amountMinor: 3850000, overReason });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('over_reason_required');
    }
    expect(s.rpc).toHaveBeenCalledTimes(1);
  });

  it('a refusal answers 409 with its code and detail; a database step-up refusal answers 403', async () => {
    s.rpc.mockResolvedValueOnce({ data: { ok: false, reason: 'over_reason_required', unpaid_minor: 150000 }, error: null });
    const res = await post(RECORD);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'over_reason_required', code: 'over_reason_required', detail: { ok: false, reason: 'over_reason_required', unpaid_minor: 150000 } });
    s.rpc.mockResolvedValueOnce({ data: null, error: { message: 'step_up_stale' } });
    expect((await post(RECORD)).status).toBe(403);
    s.rpc.mockResolvedValueOnce({ data: null, error: { message: 'connection lost' } });
    expect((await post(RECORD)).status).toBe(500);
  });

  it('lists: waiting payments for everyone, or one rider through svc_wdmp_rider, with names and who is asking', async () => {
    s.tables.rider_manual_payments = [{ id: PAY, rider_id: RIDER, recorded_by: 'admin-2', decided_by: null, status: 'awaiting_confirmation' }];
    s.tables.profiles = [{ id: 'admin-2', first_name: 'Bola', last_name: 'Ade', email: 'b@example.test' }];
    s.tables.rider_applications = [{ rider_id: RIDER, full_name: 'Ada Obi' }];
    const all = await (await get()).json();
    expect(all.you).toBe('admin-1');
    expect(all.payments[0]).toMatchObject({ id: PAY, recorded_by_name: 'Bola Ade', decided_by_name: null, rider_name: 'Ada Obi' });
    expect(s.rpc).not.toHaveBeenCalled();

    s.rpc.mockResolvedValueOnce({ data: { earnings: [{ earning_id: E1, unpaid_minor: 150000 }], payments: [] }, error: null });
    const one = await (await get(`?riderId=${RIDER}`)).json();
    expect(s.rpc).toHaveBeenCalledWith('svc_wdmp_rider', { p_rider_id: RIDER });
    expect(one.earnings).toEqual([{ earning_id: E1, unpaid_minor: 150000 }]);
    expect((await get('?riderId=nope')).status).toBe(400);
  });
});

describe('step-up params', () => {
  it('match the text the database rebuilds: sorted keys and ids, end spaces trimmed', () => {
    expect(sortedEarningIds([E1, E2, E1])).toEqual([E2, E1]);
    const p = manualPayRecordStepUpParams({ riderId: RIDER, earningIds: [E1, E2], amountMinor: 350000, bankReference: ' GTB-0001 ', paidOn: '2026-12-14', note: '  Paid  ' });
    expect(JSON.stringify(p)).toBe(`{"action":"manual_pay_record","amount_minor":350000,"bank_reference":"GTB-0001","earning_ids":["${E2}","${E1}"],"note":"Paid","over_reason":"","paid_on":"2026-12-14","rider_id":"${RIDER}"}`);
    expect(manualPayRecordStepUpParams({ riderId: RIDER, earningIds: [E1], amountMinor: 3850000, bankReference: 'GTB-0001', paidOn: '2026-12-14', note: '', overReason: ' Advance ' }))
      .toMatchObject({ over_reason: 'Advance' });
    expect(manualPayDecideStepUpParams('cancel', PAY, ' Wrong ')).toEqual({ action: 'manual_pay_cancel', note: 'Wrong', over_minor: 0, payment_id: PAY });
    expect(manualPayDecideStepUpParams('confirm', PAY, '', 3500000)).toEqual({ action: 'manual_pay_confirm', note: '', over_minor: 3500000, payment_id: PAY });
    expect(manualPayReverseStepUpParams(PAY, 'Bank returned it')).toEqual({ action: 'manual_pay_reverse', note: 'Bank returned it', payment_id: PAY });
  });
});

describe('MY PAY wording for payments made by hand', () => {
  const account = { bank_name: 'GTBank', last4: '1234', status: 'active', hold_until: null };
  it('the date paid reads "14 Dec"; anything else is shown as given', () => {
    expect(shortDate('2026-12-14')).toBe('14 Dec');
    expect(shortDate('2027-01-02')).toBe('2 Jan');
    expect(shortDate('2026-13-01')).toBe('2026-13-01');
  });

  it('bank transfers come right after the bank line, newest first, with and without pay this week', () => {
    const manual = [{ amount_minor: 350000, bank_reference: 'ABC123', paid_on: '2026-12-14' }, { amount_minor: 100000, bank_reference: 'XYZ9', paid_on: '2026-12-10' }];
    expect(PAYOUT_COPY.manualLine({ amountMinor: 350000, reference: 'ABC123', paidOn: '2026-12-14' })).toBe('• ₦3,500 paid by bank transfer, Ref ABC123, 14 Dec.');
    expect(statementText([], account, manual)).toBe([
      'Your pay', 'No pay yet this week.', 'Paid to: GTBank ••••1234. Reply BANK to change it.',
      'Bank transfers:', '• ₦3,500 paid by bank transfer, Ref ABC123, 14 Dec.', '• ₦1,000 paid by bank transfer, Ref XYZ9, 10 Dec.',
    ].join('\n'));
    expect(statementText([{ amount_minor: 300000, kind: 'job', status: 'paid_manually', wait_reason: null, order_ref: 'AB12', earned_at: '', today: true, reference: null }], account, manual.slice(0, 1)))
      .toBe([
        'Your pay', 'Paid to: GTBank ••••1234. Reply BANK to change it.', 'Bank transfers:', '• ₦3,500 paid by bank transfer, Ref ABC123, 14 Dec.',
        'Today:', '• ₦3,000 order AB12: paid by bank transfer.',
      ].join('\n'));
    // No transfers: unchanged from M624.
    expect(statementText([], account)).toBe('Your pay\nNo pay yet this week.\nPaid to: GTBank ••••1234. Reply BANK to change it.');
  });
});

describe('MY PAY handler', () => {
  function world(manual: { data?: unknown; error?: { message: string } }) {
    const sent: string[] = [];
    const rpc = vi.fn(async (fn: string) => {
      if (fn === 'svc_wdp_statement') return { data: { payouts: [], account: { bank_name: 'GTBank', last4: '1234', status: 'active', hold_until: null } }, error: null };
      if (fn === 'svc_wdmp_statement') return { data: manual.data ?? null, error: manual.error ?? null };
      throw new Error(`unexpected ${fn}`);
    });
    const db: any = {
      rpc,
      from: () => {
        const q: any = {};
        q.select = () => q;
        q.in = async () => ({ data: [{ key: 'waaiio_delivery_enabled', value: true }], error: null });
        return q;
      },
    };
    const sender: any = { sendPlatformText: vi.fn(async (m: { text: string }) => { sent.push(m.text); return { success: true }; }) };
    return { rpc, sent, say: () => handlePoolRiderMessage({ supabase: db, sender, from: '2348031234567', text: 'MY PAY', media: null, download: null }) };
  }
  beforeEach(() => clearRiderSwitchCache());

  it('reads the rider\'s own confirmed transfers by the phone the message came from', async () => {
    const w = world({ data: [{ amount_minor: 350000, bank_reference: 'ABC123', paid_on: '2026-12-14' }] });
    expect(await w.say()).toBe(true);
    expect(w.rpc).toHaveBeenCalledWith('svc_wdmp_statement', { p_phone: '2348031234567' });
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toContain('Bank transfers:\n• ₦3,500 paid by bank transfer, Ref ABC123, 14 Dec.');
  });

  it('if the transfers cannot be read, the rest of MY PAY is still sent', async () => {
    const w = world({ error: { message: 'connection lost' } });
    expect(await w.say()).toBe(true);
    expect(w.sent).toEqual(['Your pay\nNo pay yet this week.\nPaid to: GTBank ••••1234. Reply BANK to change it.']);
  });
});
