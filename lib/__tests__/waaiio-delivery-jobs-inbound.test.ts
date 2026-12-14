// Waaiio Delivery PR-5a (M617): pool job replies on WhatsApp, run through the real handlers with a stubbed database.
// Proves: button ids round-trip and odd ids are refused; with the platform switch off a live job still finishes (the
// delivery code is checked) and an Accept the database refuses (platform_off) is told "too late"; a rider tap goes to svc_wdj_rider_tap with the message it answers; a 4-digit code waits behind a card PIN step (step 1 F44)
// and falls through when no pool job awaits it; a wrong code tells the rider how many tries are left; a customer's
// W-D20 answer goes to svc_wdj_customer_tap; the W-D24 database refusal is recognised; M618's [Report a problem] list
// and report (also while the switch is off).
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/waaiio-delivery/jobs/sender', () => ({
  waaiioDeliveryOn: vi.fn(async () => s.on),
  drainPoolOutbox: vi.fn(async () => ({ processed: 0 })),
}));

const s = vi.hoisted(() => ({ on: true, rpc: vi.fn(), sessions: [] as unknown[], ref: 'ORD-1' }));

import { handlePoolCustomerTap, handlePoolJobMessage, isWdjCustomerPayload } from '@/lib/waaiio-delivery/jobs/inbound';
import { WDJ_COPY, isWaaiioDeliveryRefusal, parseWdjCustomerTap, parseWdjReportTap, parseWdjRiderTap, wdjCustomerButton, wdjReportRow, wdjRiderButton } from '@/lib/waaiio-delivery/jobs/copy';
import { RIDER_WA } from '@/lib/rider-dispatch/whatsapp-copy';

const TOKEN = '0b5e6a8e-1c2d-4e3f-8a9b-0c1d2e3f4a5b';

function db() {
  const chain = (rows: unknown) => {
    const q: any = {};
    for (const k of ['select', 'eq', 'limit']) q[k] = () => q;
    q.maybeSingle = async () => ({ data: rows, error: null });
    q.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(r);
    return q;
  };
  return {
    rpc: s.rpc,
    from: (table: string) => chain(table === 'bot_sessions' ? s.sessions : { orders: { reference_code: s.ref } }),
  } as any;
}
const sender = () => ({ sendPlatformText: vi.fn(async () => ({ success: true })), sendText: vi.fn(async () => ({ success: true })),
  sendList: vi.fn(async () => ({ success: true })) }) as any;

beforeEach(() => { s.on = true; s.sessions = []; s.rpc.mockReset(); });

describe('button ids', () => {
  it('round-trip, and anything else is refused', () => {
    expect(parseWdjRiderTap(wdjRiderButton(TOKEN, 'acc'))).toEqual({ token: TOKEN, action: 'accept' });
    expect(parseWdjRiderTap(wdjRiderButton(TOKEN, 'dec'))).toEqual({ token: TOKEN, action: 'decline' });
    expect(parseWdjRiderTap('wdj:not-a-uuid:acc')).toBeNull();
    expect(parseWdjRiderTap(`rd:${TOKEN}:acc`)).toBeNull();
    expect(parseWdjCustomerTap(wdjCustomerButton('abcdef0123456789abcdef0123456789', 'p'))).toEqual({ token: 'abcdef0123456789abcdef0123456789', choice: 'pickup' });
    expect(parseWdjCustomerTap(wdjCustomerButton('abcdef0123456789abcdef0123456789', 'f'))?.choice).toBe('fee_back');
    expect(parseWdjCustomerTap('wdc:short:p')).toBeNull();
    expect(isWdjCustomerPayload(null)).toBe(false);
    expect(isWdjCustomerPayload('wdc:abcdef0123456789:x')).toBe(false);
  });

  it('the W-D24 refusal from the orders guard is recognised', () => {
    expect(isWaaiioDeliveryRefusal({ message: `ERROR: ${WDJ_COPY.deliveredByWaaiio}` })).toBe(true);
    expect(isWaaiioDeliveryRefusal({ message: 'some other error' })).toBe(false);
    expect(isWaaiioDeliveryRefusal(null)).toBe(false);
  });
});

describe('handlePoolJobMessage', () => {
  it('switch off: an Accept the database refuses (platform_off) is told "too late"; a live job\'s code is still checked', async () => {
    s.on = false;
    s.rpc.mockResolvedValue({ data: { ok: false, reply: 'platform_off' }, error: null });
    const out = sender();
    expect(await handlePoolJobMessage({ supabase: db(), sender: out, from: '2348031234567', text: wdjRiderButton(TOKEN, 'acc'), tappedMessageId: 'wamid.1' })).toBe(true);
    expect(out.sendPlatformText).toHaveBeenCalledWith({ to: '2348031234567', text: RIDER_WA.tooLate });
    s.rpc.mockResolvedValue({ data: { ok: true, reply: 'delivered', job_id: 'job-1' }, error: null });
    expect(await handlePoolJobMessage({ supabase: db(), sender: sender(), from: '2348031234567', text: '1234', tappedMessageId: null })).toBe(true);
    expect(s.rpc).toHaveBeenLastCalledWith('svc_wdj_rider_code', { p_phone: '2348031234567', p_code: '1234' });
  });

  it('ignores ordinary text without touching the database', async () => {
    expect(await handlePoolJobMessage({ supabase: db(), sender: sender(), from: '2348031234567', text: 'hello', tappedMessageId: null })).toBe(false);
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('an Accept tap goes to svc_wdj_rider_tap with the message it answers; "too late" is said', async () => {
    s.rpc.mockResolvedValue({ data: { reply: 'too_late' }, error: null });
    const out = sender();
    expect(await handlePoolJobMessage({ supabase: db(), sender: out, from: '2348031234567', text: wdjRiderButton(TOKEN, 'acc'), tappedMessageId: 'wamid.1' })).toBe(true);
    expect(s.rpc).toHaveBeenCalledWith('svc_wdj_rider_tap', { p_offer_token: TOKEN, p_phone: '2348031234567', p_action: 'accept', p_context_message_id: 'wamid.1' });
    expect(out.sendPlatformText).toHaveBeenCalledWith({ to: '2348031234567', text: RIDER_WA.tooLate });
  });

  it('a 4-digit code waits behind a card PIN step', async () => {
    s.sessions = [{ current_step: 'ordering', session_data: { _awaiting_card_pin: true } }];
    expect(await handlePoolJobMessage({ supabase: db(), sender: sender(), from: '2348031234567', text: '1234', tappedMessageId: null })).toBe(false);
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('a code with no pool job waiting falls through to the bot', async () => {
    s.rpc.mockResolvedValue({ data: { reply: 'not_awaiting' }, error: null });
    expect(await handlePoolJobMessage({ supabase: db(), sender: sender(), from: '2348031234567', text: '1234', tappedMessageId: null })).toBe(false);
  });

  it('a wrong code says how many tries are left, with the order reference', async () => {
    s.rpc.mockResolvedValue({ data: { reply: 'code_wrong', tries_left: 2, job_id: 'job-1' }, error: null });
    const out = sender();
    expect(await handlePoolJobMessage({ supabase: db(), sender: out, from: '2348031234567', text: '1234', tappedMessageId: null })).toBe(true);
    expect(out.sendPlatformText).toHaveBeenCalledWith({ to: '2348031234567', text: RIDER_WA.codeWrong('ORD-1', 2) });
  });
});

describe('handlePoolCustomerTap', () => {
  it('sends the W-D20 answer to svc_wdj_customer_tap; a refusal gets the plain "no longer valid" reply', async () => {
    const token = 'abcdef0123456789abcdef0123456789';
    s.rpc.mockResolvedValue({ data: { ok: false, reason: 'not_waiting' }, error: null });
    const out = sender();
    expect(await handlePoolCustomerTap(db(), out, '2348031234567', wdjCustomerButton(token, 'f'))).toBe(true);
    expect(s.rpc).toHaveBeenCalledWith('svc_wdj_customer_tap', { p_customer_token: token, p_phone: '2348031234567', p_choice: 'fee_back' });
    expect(out.sendText).toHaveBeenCalledWith({ to: '2348031234567', text: RIDER_WA.invalid, messageCategory: 'service' });
  });

  it('is not a customer tap: returns false', async () => {
    expect(await handlePoolCustomerTap(db(), sender(), '2348031234567', 'hi')).toBe(false);
  });
});

// PR-5b (M618): W-D31 "Report a problem" (Owner decision 2026-12-14, option A; WD-F38 customer part).
describe('Report a problem (W-D31)', () => {
  const token = 'abcdef0123456789abcdef0123456789';

  it('button and list ids round-trip; the W-D20 parser does not take them and odd codes are refused', () => {
    expect(parseWdjReportTap(wdjCustomerButton(token, 'r'))).toEqual({ token, kind: null });
    for (const k of ['not_delivered', 'damaged', 'wrong_item', 'other'] as const) {
      expect(parseWdjReportTap(wdjReportRow(token, k))).toEqual({ token, kind: k });
      expect(parseWdjCustomerTap(wdjReportRow(token, k))).toBeNull();
    }
    expect(parseWdjReportTap(`wdc:${token}:rxx`)).toBeNull();
    expect(parseWdjReportTap(wdjCustomerButton(token, 'p'))).toBeNull();
    expect(WDJ_COPY.reportOffer('ORD-9')).toBe('Anything wrong with order ORD-9?');
    expect(Object.values(WDJ_COPY.reportKinds)).toEqual(['Not delivered', 'Damaged', 'Wrong item', 'Something else']);
  });

  it('the button opens the four-row list and writes nothing', async () => {
    const out = sender();
    expect(await handlePoolCustomerTap(db(), out, '2348031234567', wdjCustomerButton(token, 'r'))).toBe(true);
    expect(s.rpc).not.toHaveBeenCalled();
    const list = out.sendList.mock.calls[0][0];
    expect(list).toMatchObject({ to: '2348031234567', buttonLabel: 'Report a problem', messageCategory: 'service' });
    expect(list.items.map((i: { title: string; postbackText: string }) => [i.title, i.postbackText])).toEqual([
      ['Not delivered', `wdc:${token}:rnd`], ['Damaged', `wdc:${token}:rdm`], ['Wrong item', `wdc:${token}:rwi`], ['Something else', `wdc:${token}:rot`],
    ]);
  });

  it('a list choice records the report and thanks the customer; a refusal gets "no longer valid"', async () => {
    s.rpc.mockResolvedValue({ data: { ok: true, reply: 'reported' }, error: null });
    const out = sender();
    expect(await handlePoolCustomerTap(db(), out, '2348031234567', wdjReportRow(token, 'damaged'))).toBe(true);
    expect(s.rpc).toHaveBeenCalledWith('svc_wdj_customer_report', { p_customer_token: token, p_phone: '2348031234567', p_kind: 'damaged' });
    expect(out.sendText.mock.calls[0][0].text).toBe("Thanks. Waaiio's delivery team will contact you.");
    s.rpc.mockResolvedValue({ data: { ok: false, reply: 'invalid' }, error: null });
    const out2 = sender();
    await handlePoolCustomerTap(db(), out2, '2348031234567', wdjReportRow(token, 'other'));
    expect(out2.sendText.mock.calls[0][0].text).toBe(RIDER_WA.invalid);
  });

  it('still records a report while the platform switch is off (it is about a job already handed over)', async () => {
    s.on = false;
    s.rpc.mockResolvedValue({ data: { ok: true, reply: 'reported' }, error: null });
    const out = sender();
    expect(await handlePoolCustomerTap(db(), out, '2348031234567', wdjReportRow(token, 'damaged'))).toBe(true);
    expect(s.rpc).toHaveBeenCalledWith('svc_wdj_customer_report', { p_customer_token: token, p_phone: '2348031234567', p_kind: 'damaged' });
  });
});
