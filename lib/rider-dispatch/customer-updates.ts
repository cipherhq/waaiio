/**
 * Rider dispatch slice C: customer delivery updates (F40–F42, F70–F76, S16, S26).
 *
 * Every send here is a fixed-wording update about a live job of this shop's order, to that order's
 * customer, so it carries billingPurpose 'delivery_update' (never counted, fair use X5). This is the only
 * file that sets that purpose (allowlist test).
 *
 * - Only real events: Accepted, On the way (with the delivery code), Delivered, a new code, more time.
 * - Window open (S26) → free text with buttons; closed → only On the way / Delivered as templates (Q13).
 * - STOP, shop-blocked or suspended customers get nothing; the shop still sees every step (F41, F76).
 * - "No thanks" to the check-in → no more free-form updates; Delivered (and the code) still go (F74).
 * - "Message shop" is not shown in this slice (coordinator decision card; T45 needs the bot's chat entry).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ChannelResolver } from '@/lib/channels/channel-resolver';
import type { MessageSender } from '@/lib/channels/message-sender';
import { buildPaymentNextStepsButtons } from '@/lib/payments/next-steps-menu';
import { getPoweredByInteractiveFooter } from '@/lib/whitelabel';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { CUSTOMER_WA, DISPATCH_TEMPLATES, riderFirstName } from '@/lib/rider-dispatch/whatsapp-copy';
import { customerButton, type CustomerAction } from '@/lib/rider-dispatch/ids';
import { loadJobView, type JobView } from '@/lib/rider-dispatch/job-view';
import { customerMayGetUpdates, windowEnd, windowOpen } from '@/lib/rider-dispatch/recipients';
import { clockOrRelative, minutesSince } from '@/lib/rider-dispatch/time';
import { customerLocalizer } from '@/lib/rider-dispatch/localize';
import type { OutboxRow, RenderContext, RowOutcome } from '@/lib/rider-dispatch/outbox';
import { recordSend } from '@/lib/rider-dispatch/outbox';

const PURPOSE = 'delivery_update' as const;
const LIVE = ['accepted', 'picked_up', 'awaiting_code'];
const DONE: RowOutcome = { done: true };

/** S-W32: Track and All good (Message shop: decision card, not in this slice). */
function updateButtons(token: string) {
  return [
    { id: customerButton(token, 'track'), title: CUSTOMER_WA.buttons.track },
    { id: customerButton(token, 'all_good'), title: CUSTOMER_WA.buttons.allGood },
  ];
}

/** The update is out and is never sent again; if its id can't be stored, recordSend logs it and a tap on it is refused. */
async function recordRef(db: SupabaseClient, kind: string, jobId: string, phone: string, messageId: string | undefined) {
  if (!messageId) return;
  await recordSend(db, { kind, jobId, offerId: null, recipient: phone, messageId, failed: false });
}

/** One customer_* outbox row, rendered by svc_dispatch_render_context. */
export async function sendCustomerRow(db: SupabaseClient, resolver: ChannelResolver, ctx: RenderContext): Promise<RowOutcome> {
  if (!ctx.job_id || !ctx.business_id || !ctx.still_current) return DONE;
  const view = await loadJobView(db, ctx.job_id);
  if (!view) return { done: false, error: 'render_failed' };
  const phone = view.order.customerPhone;
  if (!phone) return DONE;
  if (!(await customerMayGetUpdates(db, ctx.business_id, phone))) return { done: true, note: 'customer_not_messaged' };
  const resolved = await resolver.resolveByBusinessId(ctx.business_id);
  if (!resolved?.sender || !resolved.channel?.id) return { done: false, error: 'no_channel' };
  const end = await windowEnd(db, resolved.channel.id, phone);
  if (end === 'unknown') return { done: false, error: 'window_unknown' };
  const open = windowOpen(end);
  const freeForm = open && !view.job.customerNoThanksAt;
  const { shop, order } = view;
  const t = await customerLocalizer(db, phone, ctx.business_id);
  const sender = resolved.sender;
  const token = ctx.customer_token;
  try {
    switch (ctx.kind) {
      case 'customer_accepted': {
        if (!freeForm || !token) return { done: true, note: 'window_closed' }; // Q13: Accepted is not a template
        let text = CUSTOMER_WA.accepted(order.ref, shop.name);
        if (ctx.ready_at && new Date(ctx.ready_at).getTime() > Date.now()) text += ' ' + CUSTOMER_WA.collectAt(clockOrRelative(ctx.ready_at, shop.timezone));
        const r = await sendButtons(sender, t, phone, text, [order.ref, shop.name], updateButtons(token));
        await recordRef(db, ctx.kind, ctx.job_id, phone, r.messageId);
        return DONE;
      }
      case 'customer_on_the_way': {
        if (!ctx.delivery_code || !token) return DONE;
        const rider = riderFirstName(view.job.riderName ?? ctx.rider_name);
        if (freeForm) {
          const r = await sendButtons(sender, t, phone, CUSTOMER_WA.onTheWay(order.ref, shop.name, rider, ctx.delivery_code),
            [order.ref, shop.name, rider, ctx.delivery_code], updateButtons(token));
          await recordRef(db, ctx.kind, ctx.job_id, phone, r.messageId);
          return DONE;
        }
        // S-W34: the code must still reach the customer (template, not free-form).
        const r = await sender.sendTemplate?.({ to: phone, templateName: DISPATCH_TEMPLATES.onTheWay, languageCode: 'en_US',
          templateParams: [order.ref, shop.name, rider, ctx.delivery_code], quickReplyPayloads: [customerButton(token, 'track')],
          messageCategory: 'utility', noRetry: true, billingPurpose: PURPOSE });
        if (!r || r.success === false) return { done: false, error: 'template_failed' };
        await recordRef(db, ctx.kind, ctx.job_id, phone, r.messageId);
        return DONE;
      }
      case 'customer_delivered': {
        if (open) {
          // S-W31 + next-steps menu and footer (#507, Q16 for customers).
          const shared = resolved.channel.channel_type === 'shared';
          const buttons = buildPaymentNextStepsButtons('ordering', shared, 'en', shop.id);
          await sendButtons(sender, t, phone, CUSTOMER_WA.delivered(order.ref, shop.name), [order.ref, shop.name], buttons,
            getPoweredByInteractiveFooter(shop.tier, shop.isWhitelabel));
          return DONE;
        }
        const r = await sender.sendTemplate?.({ to: phone, templateName: DISPATCH_TEMPLATES.completed, languageCode: 'en_US',
          templateParams: [order.ref, shop.name], messageCategory: 'utility', noRetry: true, billingPurpose: PURPOSE });
        if (!r || r.success === false) return { done: false, error: 'template_failed' };
        return DONE;
      }
      case 'customer_new_code': {
        // F43: sent only while the window is open; the shop always sees the code and can pass it on.
        if (!open || !ctx.delivery_code) return { done: true, note: 'window_closed' };
        await sender.sendText({ to: phone, text: await t(CUSTOMER_WA.newCode(order.ref, ctx.delivery_code), [order.ref, ctx.delivery_code]),
          messageCategory: 'service', billingPurpose: PURPOSE });
        return DONE;
      }
      case 'customer_more_time': {
        if (!freeForm) return { done: true, note: 'window_closed' };
        let text = CUSTOMER_WA.moreTime(order.ref, shop.name, clockOrRelative(ctx.ready_at, shop.timezone));
        if (ctx.payload?.apology === true) text += '\n' + CUSTOMER_WA.apology(shop.name);
        await sender.sendText({ to: phone, text: await t(text, [order.ref, shop.name]), messageCategory: 'service', billingPurpose: PURPOSE });
        return DONE;
      }
      default:
        return DONE;
    }
  } catch (err) {
    logger.withContext({ op: 'rider_dispatch.customer_send', kind: ctx.kind, ...safeLogErrorContext(err) }).error('[RIDER-DISPATCH] Customer update failed');
    return { done: false, error: 'send_failed' };
  }
}

async function sendButtons(sender: MessageSender, t: (s: string, p?: string[]) => Promise<string>, to: string, body: string,
  protect: string[], buttons: Array<{ id: string; title: string }>, footer?: string) {
  const localized = await Promise.all(buttons.map(async b => ({ id: b.id, title: await t(b.title) })));
  return sender.sendButtons({ to, body: await t(body, protect), buttons: localized, footer, messageCategory: 'service', billingPurpose: PURPOSE });
}

/** Live jobs read per page by queueCheckIns. */
export const CHECKIN_PAGE = 200;

/**
 * F74 / S26: queue one check-in per delivery per window when the customer's window closes in 15–20 minutes.
 * The outbox key (job, window start) keeps it to one. Pages through every live job (oldest first) until
 * done or `budgetMs` is spent; what is left is looked at on the next run, which is soon enough because the
 * check-in time is a five-minute band. Returns rows queued.
 */
export async function queueCheckIns(db: SupabaseClient, resolver: ChannelResolver, now = Date.now(),
  budgetMs = 15_000): Promise<number> {
  const started = Date.now();
  let queued = 0;
  for (let from = 0; Date.now() - started < budgetMs; from += CHECKIN_PAGE) {
    const { data, error } = await db.from('delivery_jobs').select('id').in('status', LIVE)
      .is('customer_no_thanks_at', null).order('created_at').order('id').range(from, from + CHECKIN_PAGE - 1);
    if (error) {
      logger.withContext({ op: 'rider_dispatch.checkin_read', ...safeLogErrorContext(error) }).warn('[RIDER-DISPATCH] Check-in jobs not read');
      break;
    }
    const page = (data || []) as Array<{ id: string }>;
    for (const { id } of page) {
      if (Date.now() - started >= budgetMs) return queued;
      if (await queueCheckIn(db, resolver, id, now)) queued += 1;
    }
    if (page.length < CHECKIN_PAGE) break;
  }
  return queued;
}

async function queueCheckIn(db: SupabaseClient, resolver: ChannelResolver, id: string, now: number): Promise<boolean> {
  const view = await loadJobView(db, id);
  const phone = view?.order.customerPhone;
  if (!view || !phone) return false;
  const resolved = await resolver.resolveByBusinessId(view.job.businessId);
  if (!resolved?.channel?.id) return false;
  const end = await windowEnd(db, resolved.channel.id, phone, now);
  if (!(end instanceof Date)) return false;
  const left = end.getTime() - now;
  if (left < 15 * 60_000 || left > 20 * 60_000) return false;
  const start = new Date(end.getTime() - 24 * 60 * 60_000).toISOString();
  const { error: insErr } = await db.from('delivery_outbox').insert({ business_id: view.job.businessId, order_id: view.job.orderId,
    job_id: id, kind: 'window_checkin', recipient_phone: phone, step: start });
  if (!insErr) return true;
  if (insErr.code !== '23505') logger.withContext({ op: 'rider_dispatch.checkin_queue', ...safeLogErrorContext(insErr) }).warn('[RIDER-DISPATCH] Check-in not queued');
  return false;
}

/** S-W33, re-checked just before sending (F74). */
export async function sendCheckIn(db: SupabaseClient, resolver: ChannelResolver, row: OutboxRow): Promise<RowOutcome> {
  if (!row.job_id || !row.recipient_phone) return DONE;
  const view = await loadJobView(db, row.job_id);
  if (!view) return { done: false, error: 'render_failed' };
  const phone = row.recipient_phone;
  if (!LIVE.includes(view.job.status) || view.job.customerNoThanksAt || view.order.customerPhone !== phone) return DONE;
  if (!(await customerMayGetUpdates(db, view.job.businessId, phone))) return DONE;
  const resolved = await resolver.resolveByBusinessId(view.job.businessId);
  if (!resolved?.sender || !resolved.channel?.id) return DONE;
  const end = await windowEnd(db, resolved.channel.id, phone);
  if (!windowOpen(end)) return { done: true, note: 'window_closing' };
  if (end instanceof Date && end.getTime() - Date.now() > 20 * 60_000) return { done: true, note: 'window_renewed' };
  const { data: secret } = await db.from('delivery_job_secrets').select('customer_token').eq('job_id', row.job_id).maybeSingle();
  const token = (secret as { customer_token?: string } | null)?.customer_token;
  if (!token) return DONE;
  const t = await customerLocalizer(db, phone, view.job.businessId);
  try {
    const r = await sendButtons(resolved.sender, t, phone, CUSTOMER_WA.checkIn(view.shop.name), [view.shop.name], [
      { id: customerButton(token, 'checkin_yes'), title: CUSTOMER_WA.buttons.yes },
      { id: customerButton(token, 'checkin_no'), title: CUSTOMER_WA.buttons.noThanks },
    ]);
    await recordRef(db, 'customer_checkin', row.job_id, phone, r.messageId);
    return DONE;
  } catch (err) {
    logger.withContext({ op: 'rider_dispatch.checkin_send', ...safeLogErrorContext(err) }).error('[RIDER-DISPATCH] Check-in failed');
    return { done: false, error: 'send_failed' };
  }
}

export interface CustomerTap { from: string; channelId: string; tappedMessageId: string | null; token: string; action: CustomerAction }

/**
 * A customer's tap on a delivery-update button (F71, F74). Acts only when the tap answers a message Waaiio
 * sent this customer about this job (delivery_message_refs), on the shop's current number. Returns
 * 'invalid' when it doesn't (the caller replies S-W11c as Waaiio, capped).
 */
export async function handleCustomerTap(db: SupabaseClient, resolver: ChannelResolver, sender: MessageSender, tap: CustomerTap)
  : Promise<'handled' | 'invalid'> {
  if (!tap.tappedMessageId) return 'invalid';
  const { data: secret, error } = await db.from('delivery_job_secrets').select('job_id').eq('customer_token', tap.token).maybeSingle();
  if (error || !secret) return 'invalid';
  const jobId = (secret as { job_id: string }).job_id;
  const { data: ref } = await db.from('delivery_message_refs').select('job_id')
    .eq('meta_message_id', tap.tappedMessageId).eq('job_id', jobId).eq('recipient_phone', tap.from).maybeSingle();
  if (!ref) return 'invalid';
  const view = await loadJobView(db, jobId);
  if (!view || view.order.customerPhone !== tap.from) return 'invalid';
  const resolved = await resolver.resolveByBusinessId(view.job.businessId);
  if (resolved?.channel?.id !== tap.channelId) return 'invalid';
  if (tap.action === 'message_shop') return 'invalid'; // not offered in this slice
  if (!(await customerMayGetUpdates(db, view.job.businessId, tap.from))) return 'handled';
  sender.bindBusiness?.(view.job.businessId);
  const t = await customerLocalizer(db, tap.from, view.job.businessId);
  const reply = (text: string, protect: string[] = []) => t(text, protect)
    .then(body => sender.sendText({ to: tap.from, text: body, messageCategory: 'service', billingPurpose: PURPOSE }));

  if (tap.action === 'checkin_yes') { await reply(CUSTOMER_WA.checkInYes); return 'handled'; }
  if (tap.action === 'checkin_no') {
    await db.from('delivery_jobs').update({ customer_no_thanks_at: new Date().toISOString() })
      .eq('id', jobId).is('customer_no_thanks_at', null);
    await reply(CUSTOMER_WA.checkInNo);
    return 'handled';
  }
  // Track and All good: at most once per 2 minutes and 10 times per job; beyond that, no reply (F71).
  if (!(await takeTrackReply(db, jobId))) return 'handled';
  if (tap.action === 'all_good') { await reply(CUSTOMER_WA.thanks); return 'handled'; }
  const track = trackText(view);
  if (track) await reply(track.text, track.protect);
  return 'handled';
}

async function takeTrackReply(db: SupabaseClient, jobId: string): Promise<boolean> {
  const { data: cur } = await db.from('delivery_jobs').select('track_replies, last_track_reply_at').eq('id', jobId).maybeSingle();
  const c = cur as { track_replies: number; last_track_reply_at: string | null } | null;
  if (!c || c.track_replies >= 10) return false;
  if (c.last_track_reply_at && Date.now() - new Date(c.last_track_reply_at).getTime() < 2 * 60_000) return false;
  // Conditional on what was read, so two taps at once give one reply.
  let q = db.from('delivery_jobs').update({ track_replies: c.track_replies + 1, last_track_reply_at: new Date().toISOString() })
    .eq('id', jobId).eq('track_replies', c.track_replies);
  q = c.last_track_reply_at ? q.eq('last_track_reply_at', c.last_track_reply_at) : q.is('last_track_reply_at', null);
  const { data, error } = await q.select('id');
  return !error && (data || []).length === 1;
}

/** S-W32a: the real status and time since the last event. */
export function trackText(view: JobView, now = Date.now()): { text: string; protect: string[] } | null {
  const { job, order, shop } = view;
  const ref = order.ref;
  if (job.status === 'delivered') return { text: CUSTOMER_WA.trackDelivered(ref, clockOrRelative(job.deliveredAt, shop.timezone, now)), protect: [ref] };
  if (job.status === 'picked_up' || job.status === 'awaiting_code') return { text: CUSTOMER_WA.trackPickedUp(ref, minutesSince(job.pickedUpAt, now)), protect: [ref] };
  if (job.status === 'accepted') {
    if (job.readyAt && new Date(job.readyAt).getTime() > now) return { text: CUSTOMER_WA.trackPreparing(ref, clockOrRelative(job.readyAt, shop.timezone, now)), protect: [ref] };
    return { text: CUSTOMER_WA.trackAccepted(ref, minutesSince(job.acceptedAt, now)), protect: [ref] };
  }
  return null;
}
