/**
 * Waaiio Delivery PR-5b (M618): desk alerts, the stop checks, the daily reconciliation and the Owner report.
 *
 *   WhatsApp   one W-D80 template (waaiio_delivery_desk_alert, NOT yet submitted to Meta) per alert per opted-in,
 *              verified, on-call admin, from Waaiio's platform number (WD-S13: never charged to a shop).
 *   Email      the backup of every alert, and the daily report, go ONLY to the address an admin set on the desk page
 *              (Owner decision 2026-12-14: no default recipient). With no address the database returns nothing and
 *              nothing is sent; stops are still recorded and shown on the desk.
 * Never throws.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendPlatformTemplate } from '@/lib/auth/platform-whatsapp';
import { sendEmail } from '@/lib/email/client';
import { esc } from '@/lib/email/escape';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { pickupArea } from '@/lib/rider-dispatch/places';
import { naira } from './bot-copy';

export const DESK_ALERT_TEMPLATE = 'waaiio_delivery_desk_alert';

/** W-D80 event words (approved list). A release has none yet: it is shown on the desk and in the email only. */
export const ALERT_EVENT_WORDS: Record<string, string | null> = {
  new_job: 'new job', released: null, no_rider: 'no rider', rider_lost: 'rider lost', code_locked: 'code locked',
  problem_reported: 'problem reported', pilot_paused: 'pilot paused',
};

export interface AlertRow {
  alert_id: number; event: string; created_at: string; job_id?: string; order_ref?: string | null; shop_name?: string | null;
  shop_neighborhood?: string | null; shop_city?: string | null; dropoff_area?: string | null; minutes?: number | null;
  stop_code?: string; reason?: string | null; admin_user_id?: string; phone?: string; email?: string;
}

const DASH = '—';

/** The W-D80 parameters: {event}, {ref}, {shop}, {area}, {area}, {minutes}. A stop: "pilot paused: {reason}". */
export function alertParams(a: AlertRow): string[] | null {
  const word = ALERT_EVENT_WORDS[a.event];
  if (!word) return null;
  if (a.event === 'pilot_paused') return [`${word}: ${a.reason ?? a.stop_code ?? ''}`.trim(), DASH, DASH, DASH, DASH, '0'];
  return [word, a.order_ref || DASH, a.shop_name || DASH, pickupArea(a.shop_neighborhood ?? null, a.shop_city ?? null) || DASH,
    a.dropoff_area || DASH, String(Math.max(0, Number(a.minutes ?? 0)))];
}

/** W-D80 as one line (the email backup uses the approved words too). */
export function alertLine(a: AlertRow): string {
  const p = alertParams(a);
  const event = p ? p[0] : a.event.replace(/_/g, ' ');
  if (a.event === 'pilot_paused') return `Waaiio Delivery ${event}. Open the desk.`;
  const q = p ?? [event, a.order_ref || DASH, a.shop_name || DASH, pickupArea(a.shop_neighborhood ?? null, a.shop_city ?? null) || DASH,
    a.dropoff_area || DASH, String(a.minutes ?? 0)];
  return `Waaiio Delivery ${event}: order ${q[1]}, ${q[2]}, ${q[3]}→${q[4]}, ${q[5]} min. Open the desk.`;
}

export interface DeskRunResult { whatsapp: number; emails: number; stopsOpened: string[]; reconciled: boolean; report: boolean }

export async function runDeskTimer(db: SupabaseClient, budgetMs = 40_000): Promise<DeskRunResult> {
  const started = Date.now();
  const left = () => budgetMs - (Date.now() - started);
  const out: DeskRunResult = { whatsapp: 0, emails: 0, stopsOpened: [], reconciled: false, report: false };
  const log = (op: string, err: unknown) => logger.withContext({ op: `waaiio_delivery.${op}`, ...safeLogErrorContext(err) })
    .error('[WAAIIO-DELIVERY] Desk timer step failed');

  // 1. Stop conditions SC4 / SC5 / SC6 (each opens once and alerts "pilot paused").
  try {
    const { data, error } = await db.rpc('svc_wds_check');
    if (error) throw error;
    out.stopsOpened = (data ?? []) as string[];
  } catch (err) { log('stop_check', err); }

  // 2. The daily reconciliation (SC1): when the last one is a day old.
  try {
    const { data: last, error } = await db.from('waaiio_delivery_reconciliations').select('checked_at')
      .order('checked_at', { ascending: false }).limit(1).maybeSingle();
    if (error) throw error;
    if (!last || Date.now() - new Date(last.checked_at as string).getTime() > 24 * 3600_000 - 10 * 60_000) {
      const { error: rErr } = await db.rpc('svc_wds_reconcile');
      if (rErr) throw rErr;
      out.reconciled = true;
    }
  } catch (err) { log('reconcile', err); }

  // 3. WhatsApp alerts.
  for (let round = 0; round < 3 && left() > 5_000; round++) {
    const { data, error } = await db.rpc('svc_wda_claim', { p_limit: 20, p_lease_seconds: 60 });
    if (error) { log('alert_claim', error); break; }
    const rows = (data ?? []) as AlertRow[];
    if (rows.length === 0) break;
    for (const a of rows) {
      const params = alertParams(a);
      const ok = !!params && !!a.phone && await sendPlatformTemplate(a.phone, DESK_ALERT_TEMPLATE, params, 'waaiio-delivery-desk-alert')
        .catch(() => false);
      const { error: recErr } = await db.rpc('svc_wda_record', { p_alert_id: a.alert_id, p_admin_user_id: a.admin_user_id,
        p_meta_message_id: null, p_failed: !ok });
      if (recErr) log('alert_record', recErr);
      if (ok) out.whatsapp += 1;
    }
  }

  // 4. Email backup: only to the address the database returns (none set → nothing).
  if (left() > 5_000) {
    const { data, error } = await db.rpc('svc_wda_email_claim', { p_limit: 20 });
    if (error) log('alert_email_claim', error);
    for (const a of (data ?? []) as AlertRow[]) {
      let ok = false;
      if (a.email) {
        const line = alertLine(a);
        const r = await sendEmail({ to: a.email, subject: line.replace(/ Open the desk\.$/, ''), html: `<p>${esc(line)}</p>`,
          noRetry: true, idempotencyKey: `wd-alert-${a.alert_id}` }).catch(() => ({ success: false }));
        ok = !!(r as { success?: boolean }).success;
      }
      const { error: recErr } = await db.rpc('svc_wda_email_record', { p_alert_id: a.alert_id, p_failed: !ok });
      if (recErr) log('alert_email_record', recErr);
      if (ok) out.emails += 1;
    }
  }

  // 5. The Owner report: the database says when (none without an address and a time).
  if (left() > 5_000) {
    try {
      const { data, error } = await db.rpc('svc_wdo_report_claim', { p_now: new Date().toISOString() });
      if (error) throw error;
      const body = data as (Record<string, unknown> & { day: string; email: string }) | null;
      if (body?.email) {
        const r = await sendEmail({ to: body.email, subject: `Waaiio Delivery daily report ${body.day}`, html: ownerReportHtml(body),
          noRetry: true, idempotencyKey: `wd-report-${body.day}` }).catch(() => ({ success: false }));
        const ok = !!(r as { success?: boolean }).success;
        const { error: sErr } = await db.rpc('svc_wdo_report_sent', { p_day: body.day, p_failed: !ok });
        if (sErr) throw sErr;
        out.report = ok;
      }
    } catch (err) { log('owner_report', err); }
  }
  return out;
}

/** The daily report (r3.1 §10a: orders, fees collected, refunds, rider pay, no-rider count, claims and any stop). */
export function ownerReportHtml(b: Record<string, unknown>): string {
  const n = (k: string) => Number(b[k] ?? 0);
  const stops = (b.stops_open as Array<{ code: string; reason: string }> | undefined) ?? [];
  const rec = b.reconciliation as { mismatch?: boolean } | null | undefined;
  const rows: Array<[string, string]> = [
    ['Orders', String(n('orders'))],
    ['Delivery fees collected', naira(n('fees_collected_minor'))],
    ['Refunds', `${n('refunds_count')} (${naira(n('refunds_minor'))})`],
    ['Rider pay earned', naira(n('rider_pay_earned_minor'))],
    ['Delivered', String(n('delivered'))],
    ['No rider', String(n('no_rider'))],
    ['Claims opened', String(n('claims_opened'))],
    ['Problems reported', String(n('problems_reported'))],
    ['Desk money actions', String(Object.values((b.admin_money_actions as Record<string, number> | undefined) ?? {}).reduce((t, v) => t + Number(v || 0), 0))],
    ['Open desk tasks', String(n('open_tasks'))],
    ['Reconciliation', rec ? (rec.mismatch ? 'MISMATCH' : 'matches') : 'not run'],
    ['Stops open', stops.length ? stops.map(s => `${s.code}: ${s.reason}`).join('; ') : 'none'],
  ];
  return `<table>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table>`;
}
