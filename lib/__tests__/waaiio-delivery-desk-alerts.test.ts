// Waaiio Delivery PR-5b (M688): the desk timer's WhatsApp alerts, email backup and Owner report, run through
// runDeskTimer with a stubbed database, WhatsApp and email. Proves: W-D80 parameters per event; a release sends no
// WhatsApp (no approved words yet); each send is recorded with its outcome; emails go ONLY to the address the database
// returns (none returned = nothing sent; ADMIN_ALERT_ADDRESS is never read); the daily report is sent to the set address
// and recorded as sent or failed.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  template: vi.fn(async (..._a: unknown[]) => true),
  email: vi.fn(async (..._a: unknown[]) => ({ success: true })),
  rpc: vi.fn(),
  lastReconcile: null as null | { checked_at: string },
}));
vi.mock('@/lib/auth/platform-whatsapp', () => ({ sendPlatformTemplate: h.template }));
vi.mock('@/lib/email/client', () => ({ sendEmail: h.email }));

import { alertLine, alertParams, DESK_ALERT_TEMPLATE, runDeskTimer, type AlertRow } from '@/lib/waaiio-delivery/desk-alerts';

const JOB: AlertRow = { alert_id: 1, event: 'new_job', created_at: '2026-12-14T08:00:00Z', job_id: 'j1', order_ref: 'ORD-7',
  shop_name: 'Mama Put', shop_neighborhood: 'Yaba', shop_city: 'Lagos', dropoff_area: 'Surulere', minutes: 7,
  admin_user_id: 'a1', phone: '2348030000001' };

function db(responses: Record<string, unknown>) {
  h.rpc.mockImplementation(async (name: string) => {
    const r = responses[name];
    return { data: typeof r === 'function' ? (r as () => unknown)() : (r ?? null), error: null };
  });
  const q: any = {};
  for (const k of ['select', 'order', 'limit']) q[k] = () => q;
  q.maybeSingle = async () => ({ data: h.lastReconcile, error: null });
  return { rpc: h.rpc, from: () => q } as any;
}
const once = (rows: unknown[]) => { let n = 0; return () => (n++ === 0 ? rows : []); };

beforeEach(() => {
  h.template.mockReset().mockResolvedValue(true);
  h.email.mockReset().mockResolvedValue({ success: true });
  h.rpc.mockReset();
  h.lastReconcile = { checked_at: new Date().toISOString() };
});

describe('W-D80 parameters', () => {
  it('event, order ref, shop, pickup area, drop-off area, minutes', () => {
    expect(alertParams(JOB)).toEqual(['new job', 'ORD-7', 'Mama Put', expect.any(String), 'Surulere', '7']);
    expect(alertLine(JOB)).toMatch(/^Waaiio Delivery new job: order ORD-7, Mama Put, .+→Surulere, 7 min\. Open the desk\.$/);
  });
  it('a stop reads "pilot paused: {reason}"; a release has no approved words', () => {
    expect(alertParams({ alert_id: 2, event: 'pilot_paused', created_at: '', stop_code: 'SC5', reason: 'Too many refunds' })?.[0])
      .toBe('pilot paused: Too many refunds');
    expect(alertParams({ ...JOB, event: 'released' })).toBeNull();
  });
});

describe('runDeskTimer', () => {
  it('sends one template per claimed alert and records each outcome; a failed send is recorded as failed', async () => {
    h.template.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const d = db({ svc_wds_check: [], svc_wda_claim: once([JOB, { ...JOB, alert_id: 3, phone: '2348030000002', admin_user_id: 'a2' }]),
      svc_wda_email_claim: [], svc_wdo_report_claim: null });
    const out = await runDeskTimer(d, 30_000);
    expect(h.template).toHaveBeenCalledWith('2348030000001', DESK_ALERT_TEMPLATE, alertParams(JOB), 'waaiio-delivery-desk-alert');
    expect(h.rpc).toHaveBeenCalledWith('svc_wda_record', { p_alert_id: 1, p_admin_user_id: 'a1', p_meta_message_id: null, p_failed: false });
    expect(h.rpc).toHaveBeenCalledWith('svc_wda_record', { p_alert_id: 3, p_admin_user_id: 'a2', p_meta_message_id: null, p_failed: true });
    expect(out.whatsapp).toBe(1);
  });

  it('no address set: the database returns no email rows and nothing is emailed', async () => {
    const prev = process.env.ADMIN_ALERT_ADDRESS;
    process.env.ADMIN_ALERT_ADDRESS = 'someone@example.test';
    try {
      await runDeskTimer(db({ svc_wds_check: [], svc_wda_claim: [], svc_wda_email_claim: [], svc_wdo_report_claim: null }), 30_000);
      expect(h.email).not.toHaveBeenCalled();
    } finally { process.env.ADMIN_ALERT_ADDRESS = prev; }
  });

  it('emails each alert only to the address the database returned, and records it', async () => {
    await runDeskTimer(db({ svc_wds_check: [], svc_wda_claim: [], svc_wda_email_claim: [{ ...JOB, email: 'desk@example.test' }],
      svc_wdo_report_claim: null }), 30_000);
    expect(h.email).toHaveBeenCalledTimes(1);
    expect((h.email.mock.calls[0][0] as { to: string }).to).toBe('desk@example.test');
    expect(h.rpc).toHaveBeenCalledWith('svc_wda_email_record', { p_alert_id: 1, p_failed: false });
  });

  it('the daily report goes to the set address and is recorded; a failed send is recorded as failed', async () => {
    // admin_money_actions is a scalar count(*) from wdo_report_claim (migration 688), not an object.
    const report = { day: '2026-12-14', email: 'owner@example.test', orders: 3, fees_collected_minor: 150000,
      admin_money_actions: 3, stops_open: [], reconciliation: { mismatch: false } };
    await runDeskTimer(db({ svc_wds_check: [], svc_wda_claim: [], svc_wda_email_claim: [], svc_wdo_report_claim: report }), 30_000);
    expect((h.email.mock.calls[0][0] as { to: string; html: string }).to).toBe('owner@example.test');
    expect((h.email.mock.calls[0][0] as { html: string }).html).toContain('<td>Desk money actions</td><td>3</td>');
    expect(h.rpc).toHaveBeenCalledWith('svc_wdo_report_sent', { p_day: '2026-12-14', p_failed: false });
    h.email.mockResolvedValueOnce({ success: false });
    await runDeskTimer(db({ svc_wds_check: [], svc_wda_claim: [], svc_wda_email_claim: [], svc_wdo_report_claim: report }), 30_000);
    expect(h.rpc).toHaveBeenCalledWith('svc_wdo_report_sent', { p_day: '2026-12-14', p_failed: true });
  });

  it('runs the reconciliation once a day and the stop checks every run', async () => {
    h.lastReconcile = { checked_at: new Date(Date.now() - 25 * 3600_000).toISOString() };
    const out = await runDeskTimer(db({ svc_wds_check: ['SC5'], svc_wda_claim: [], svc_wda_email_claim: [], svc_wdo_report_claim: null }), 30_000);
    expect(out).toMatchObject({ stopsOpened: ['SC5'], reconciled: true });
    h.lastReconcile = { checked_at: new Date().toISOString() };
    h.rpc.mockClear();
    await runDeskTimer(db({ svc_wds_check: [], svc_wda_claim: [], svc_wda_email_claim: [], svc_wdo_report_claim: null }), 30_000);
    expect(h.rpc).not.toHaveBeenCalledWith('svc_wds_reconcile');
  });
});
