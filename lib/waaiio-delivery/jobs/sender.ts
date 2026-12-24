/**
 * Waaiio Delivery PR-5a: the sender for pool jobs (M617 wdj_outbox_claim). Same once-only claim and lease as the
 * step 1 sender (lib/rider-dispatch/outbox.ts), which never claims these rows (M617 restates its claim to skip them).
 *
 *   wd_rider_*     to the pool rider, from Waaiio's platform number (WD-S13: never counted to or charged to the shop).
 *                  The message id of an offer or a job message is stored before a tap can match it (step 1 S8).
 *   wd_customer_*  to the order's customer on the shop's channel, purpose delivery_update (WD-S13, WD-F29a). W-D20 goes
 *                  as a free message inside the customer's window, else as the template waaiio_delivery_no_rider;
 *                  a customer who sent STOP, is blocked or suspended, or whose template fails, gets the Q5b default
 *                  at once and the desk is told (svc_wdj_customer_unreachable).
 *   wd_customer_report_offer  (M688, Owner decision 2026-12-14 option A) the follow-up "Anything wrong with order {ref}?"
 *                  with one [Report a problem] button, after the delivered message, inside the customer's window only;
 *                  outside it nothing is sent (no template).
 *   anything else  (customer_on_the_way, customer_delivered, shop_*) the step 1 row sender, unchanged (r3.1 §6: on the
 *                  way / delivered / code are step 1's messages).
 * Runs whatever waaiio_delivery_enabled says: the outbox only holds messages of jobs that exist, and those finish after
 * the switch goes off (an offer is no longer current while it is off: private.wdj_render). Never throws.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import type { BillingPurpose } from '@/lib/messaging/reply-fair-use';
import { sendPlatformMessage } from '@/lib/auth/platform-whatsapp';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { completeRow, processRow, releaseRow, LEASE_SAFETY_MS, type OutboxRow, type RowOutcome } from '@/lib/rider-dispatch/outbox';
import { customerMayGetUpdates, windowEnd, windowOpen } from '@/lib/rider-dispatch/recipients';
import { pickupArea, mapLink } from '@/lib/rider-dispatch/places';
import { clockOrRelative } from '@/lib/rider-dispatch/time';
import { RIDER_WA, riderFirstName } from '@/lib/rider-dispatch/whatsapp-copy';
import { loadItems } from '@/lib/rider-dispatch/job-view';
import { packageText } from '@/lib/products/package';
import { WDJ_COPY, WDJ_TEMPLATES, wdjCustomerButton, wdjRiderButton } from './copy';

import { settleExpiredCustomerDispatches } from '@/lib/rider-dispatch/on-way-dispatch';

const PURPOSE: BillingPurpose = 'delivery_update';
const DONE: RowOutcome = { done: true };
const retry = (error: string): RowOutcome => ({ done: false, error });

export interface PoolRender {
  kind: string; job_id: string; order_id: string; business_id: string; recipient_phone: string | null; job_status: string;
  shop_name: string; order_ref: string; ready_at: string | null; fee_minor: number; rider_pay_minor: number;
  road_tenths_km: number; dropoff_area: string | null; rider_name: string | null; customer_token: string | null;
  city_timezone: string | null; shop_neighborhood: string | null; shop_city: string | null; offer_id: string | null;
  offer_token: string | null; pickup_address: string | null; still_current: boolean;
  reveal: null | { pickup_address: string; pickup_notes: string | null; pickup_phone: string | null; pickup_lat: number; pickup_lng: number;
    dropoff_address: string; dropoff_notes: string | null; dropoff_lat: number; dropoff_lng: number; customer_phone: string | null;
    pickup_code: string | null };
}

/** Waaiio's switch (one read). */
export async function waaiioDeliveryOn(db: SupabaseClient): Promise<boolean> {
  const { data, error } = await db.from('delivery_operational_settings').select('value').eq('key', 'waaiio_delivery_enabled').maybeSingle();
  return !error && data?.value === true;
}

export interface PoolDrainResult { claimed: number; done: number; retried: number; released: number }

export async function drainPoolOutbox(db: SupabaseClient, opts: { limit?: number; budgetMs?: number; resolver?: ChannelResolver } = {})
  : Promise<PoolDrainResult> {
  const started = Date.now();
  const budget = opts.budgetMs ?? 20_000;
  const leaseMs = 60_000;
  const result: PoolDrainResult = { claimed: 0, done: 0, retried: 0, released: 0 };
  result.done += await settleExpiredCustomerDispatches(db, 'pool_order', opts.limit ?? 50, started + budget);
  const resolver = opts.resolver ?? new ChannelResolver(db);
  for (let round = 0; round < 3 && Date.now() - started < budget; round++) {
    const claimedAt = Date.now();
    const { data, error } = await db.rpc('svc_wdj_outbox_claim', { p_limit: opts.limit ?? 50, p_lease_seconds: leaseMs / 1000 });
    if (error) {
      logger.withContext({ op: 'waaiio_delivery.outbox_claim', ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] Outbox claim failed');
      return result;
    }
    // Oldest first (by id), so the M688 report-offer never goes before the "delivered" message it follows
    // (the claim may return rows in any order). deliveredMessageDone is the real guard; this keeps the common case tidy.
    const rows = ((data || []) as OutboxRow[]).slice().sort((a, b) => Number(a.id) - Number(b.id));
    if (rows.length === 0) break;
    result.claimed += rows.length;
    const startBy = Math.min(claimedAt + leaseMs - LEASE_SAFETY_MS / 2, started + budget);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      // Out of time: the rows not started are given back with their attempt (the next run claims them again).
      if (Date.now() > startBy) {
        for (const rest of rows.slice(i)) if (await releaseRow(db, rest)) result.released += 1;
        return result;
      }
      let outcome: RowOutcome;
      try {
        outcome = await poolRow(db, resolver, row);
      } catch (err) {
        logger.withContext({ op: 'waaiio_delivery.outbox_row', kind: row.kind, ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Outbox row failed');
        outcome = retry('exception');
      }
      const completed = await completeRow(db, row, outcome);
      if (row.kind === 'customer_on_the_way' && !completed) continue;
      if (outcome.done) result.done += 1; else result.retried += 1;
    }
  }
  return result;
}

/** One pool row. Exported for tests. */
export async function poolRow(db: SupabaseClient, resolver: ChannelResolver, row: OutboxRow): Promise<RowOutcome> {
  if (!row.kind.startsWith('wd_')) return processRow(db, resolver, row);
  const { data, error } = await db.rpc('svc_wdj_render', { p_outbox_id: row.id });
  if (error) return retry('render_failed');
  const r = data as PoolRender | null;
  if (!r || !r.still_current) return DONE;
  // No customer phone for the No rider question: the customer can't be asked, so the default applies at once.
  if (!r.recipient_phone) return r.kind === 'wd_customer_no_rider' ? unreachable(db, r.job_id, 'no_phone') : DONE;
  if (r.kind.startsWith('wd_rider_')) return sendRider(db, row, r);
  if (r.kind.startsWith('wd_customer_')) return sendCustomer(db, resolver, r);
  return retry(`unhandled:${r.kind}`);
}

/** Records the message id (or the failure of an offer) before a tap can match it. */
async function recordSend(db: SupabaseClient, rowId: number, messageId: string | null, failed: boolean) {
  const { error } = await db.rpc('svc_wdj_record_send', { p_outbox_id: rowId, p_meta_message_id: messageId, p_failed: failed });
  if (error) logger.withContext({ op: 'waaiio_delivery.record_send', ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] Message reference not stored');
}

function readyText(r: PoolRender): string {
  if (!r.ready_at || new Date(r.ready_at).getTime() <= Date.now()) return 'now';
  return clockOrRelative(r.ready_at, r.city_timezone ?? 'Africa/Lagos');
}

async function sendRider(db: SupabaseClient, row: OutboxRow, r: PoolRender): Promise<RowOutcome> {
  const to = r.recipient_phone!;
  const flow = `waaiio-delivery-${r.kind.replace(/_/g, '-')}`;
  switch (r.kind) {
    case 'wd_rider_offer': {
      if (!r.offer_token) return DONE;
      const body = WDJ_COPY.offer({ pickupArea: pickupArea(r.shop_neighborhood, r.shop_city) ?? '', dropoffArea: r.dropoff_area ?? '',
        tenths: Number(r.road_tenths_km), ready: readyText(r), riderPayMinor: Number(r.rider_pay_minor) });
      const id = await sendPlatformMessage(to, body, [
        { id: wdjRiderButton(r.offer_token, 'acc'), title: WDJ_COPY.accept },
        { id: wdjRiderButton(r.offer_token, 'dec'), title: WDJ_COPY.noThanks },
      ], flow);
      // An offer that can't be sent is marked failed at once (the desk sees the job back in Searching).
      await recordSend(db, row.id, id, id === null);
      return DONE;
    }
    case 'wd_rider_job': {
      const v = r.reveal;
      if (!v) return DONE;
      const items = await loadItems(db, r.order_id);
      if (!items) return retry('render_failed');
      // The customer's name is not shared with a pool rider (WD-F27 reveals the drop-off and phone only).
      const body = RIDER_WA.job({ given: false, shop: r.shop_name, ref: r.order_ref,
        pickup: [v.pickup_address, v.pickup_notes].filter(Boolean).join(' · '), pickupMap: mapLink(v.pickup_address),
        dropoff: [v.dropoff_address, v.dropoff_notes].filter(Boolean).join(' · '), dropoffMap: mapLink(v.dropoff_address),
        customer: 'Customer', phone: v.customer_phone ? `+${v.customer_phone}` : '', items: items.lines, pkg: packageText(items.pkg), note: null,
        ready: readyText(r) === 'now' ? RIDER_WA.readyNow : RIDER_WA.readyAt(readyText(r)),
        shopPhone: v.pickup_phone, code: v.pickup_code });
      const id = await sendPlatformMessage(to, body, [], flow);
      if (!id) {
        // Last attempt (the claim allows 5): the desk is told, to call the rider with the pickup details.
        if (row.attempts >= 5) {
          await recordSend(db, row.id, null, true);
          return { done: true, note: 'rider_not_told' };
        }
        return retry('send_failed');
      }
      await recordSend(db, row.id, id, false);
      return DONE;
    }
    case 'wd_rider_picked_up':
      return plain(to, RIDER_WA.askCode(r.order_ref), flow);
    case 'wd_rider_delivered':
      return plain(to, RIDER_WA.delivered(r.order_ref), flow);
    case 'wd_rider_job_closed':
      return plain(to, RIDER_WA.closed('Waaiio', r.order_ref), flow);
    case 'wd_rider_moved':
      return plain(to, WDJ_COPY.moved, flow);
    default:
      return retry(`unhandled:${r.kind}`);
  }
}

/** A plain rider message: outside the rider's window Meta refuses it; the desk calls them (logged, not retried). */
async function plain(to: string, text: string, flow: string): Promise<RowOutcome> {
  const id = await sendPlatformMessage(to, text, [], flow);
  return id ? DONE : { done: true, note: 'rider_not_reached' };
}

async function unreachable(db: SupabaseClient, jobId: string, why: string): Promise<RowOutcome> {
  const { error } = await db.rpc('svc_wdj_customer_unreachable', { p_job_id: jobId, p_why: why });
  return error ? retry('unreachable_failed') : { done: true, note: `customer_${why}` };
}

/** The "delivered" message for this job is finished (sent or given up), so the M688 follow-up comes after it. */
async function deliveredMessageDone(db: SupabaseClient, jobId: string): Promise<boolean> {
  const { data, error } = await db.from('delivery_outbox').select('id').eq('job_id', jobId).eq('kind', 'customer_delivered')
    .is('done_at', null).limit(1);
  return !error && (data ?? []).length === 0;
}

async function sendCustomer(db: SupabaseClient, resolver: ChannelResolver, r: PoolRender): Promise<RowOutcome> {
  const phone = r.recipient_phone!;
  const noRider = r.kind === 'wd_customer_no_rider';
  if (!(await customerMayGetUpdates(db, r.business_id, phone))) return noRider ? unreachable(db, r.job_id, 'stop') : { done: true, note: 'customer_not_messaged' };
  const resolved = await resolver.resolveByBusinessId(r.business_id);
  if (!resolved?.sender || !resolved.channel?.id) return retry('no_channel');
  const end = await windowEnd(db, resolved.channel.id, phone);
  if (end === 'unknown') return retry('window_unknown');
  const open = windowOpen(end);
  const sender = resolved.sender;
  try {
    switch (r.kind) {
      case 'wd_customer_no_rider': {
        if (!r.customer_token) return DONE;
        const p = wdjCustomerButton(r.customer_token, 'p'), f = wdjCustomerButton(r.customer_token, 'f');
        if (open) {
          await sender.sendButtons({ to: phone, body: WDJ_COPY.noRider(r.shop_name), buttons: [
            { id: p, title: WDJ_COPY.pickupMyself }, { id: f, title: WDJ_COPY.feeBack },
          ], messageCategory: 'service', billingPurpose: PURPOSE });
          return DONE;
        }
        const t = await sender.sendTemplate?.({ to: phone, templateName: WDJ_TEMPLATES.noRider, languageCode: 'en_US',
          templateParams: [r.shop_name], quickReplyPayloads: [p, f], messageCategory: 'utility', noRetry: true, billingPurpose: PURPOSE });
        if (!t || t.success === false) return unreachable(db, r.job_id, 'template_failed');
        return DONE;
      }
      case 'wd_customer_accepted': {
        if (!open) return { done: true, note: 'window_closed' };
        await sender.sendText({ to: phone, text: WDJ_COPY.accepted(riderFirstName(r.rider_name), r.shop_name),
          messageCategory: 'service', billingPurpose: PURPOSE });
        return DONE;
      }
      case 'wd_customer_pickup':
      case 'wd_customer_fee_back': {
        // The refund notice (W-D30, with its own template) follows when the refund is sent.
        if (!open) return { done: true, note: 'window_closed' };
        const text = r.kind === 'wd_customer_pickup'
          ? WDJ_COPY.pickup(Number(r.fee_minor), r.pickup_address ?? '', r.order_ref)
          : WDJ_COPY.feeBackChosen(Number(r.fee_minor), r.shop_name);
        await sender.sendText({ to: phone, text, messageCategory: 'service', billingPurpose: PURPOSE });
        return DONE;
      }
      case 'wd_customer_report_offer': {
        // M688 W-D31: after "delivered", inside the window only. The button opens the report list (inbound.ts).
        if (!open) return { done: true, note: 'window_closed' };
        if (!r.customer_token) return DONE;
        if (!(await deliveredMessageDone(db, r.job_id))) return retry('waiting_delivered');
        await sender.sendButtons({ to: phone, body: WDJ_COPY.reportOffer(r.order_ref), buttons: [
          { id: wdjCustomerButton(r.customer_token, 'r'), title: WDJ_COPY.reportProblem },
        ], messageCategory: 'service', billingPurpose: PURPOSE });
        return DONE;
      }
      default:
        return retry(`unhandled:${r.kind}`);
    }
  } catch (err) {
    logger.withContext({ op: 'waaiio_delivery.customer_send', kind: r.kind, ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Customer update failed');
    return retry('send_failed');
  }
}
