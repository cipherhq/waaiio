/**
 * Rider dispatch slice C: the outbox sender (S8). Every rider, customer and deferred step M599 queues in
 * delivery_outbox goes out here, exactly once per row:
 *
 *   claim (lease, ≤ 5 attempts) → render the row at send time (svc_dispatch_render_context) → skip it when
 *   it is no longer current → send on the number resolveByBusinessId gives NOW (S12) → store the WhatsApp
 *   message id before any tap can match it (svc_dispatch_record_send) → complete the row.
 *
 * Shop rows (shop_*) are dashboard only in this slice: the shop sees every step in the order panel. Shop
 * WhatsApp alerts need the merchant-notification queue's own migration (coordinator decision card, Q21).
 *
 * Rider messages are ordinary counted service replies of the shop (fair use, no billing purpose). A rider
 * offer refused for the shop's reply limit (reply_limit_no_credit) is marked send_failed and never retried;
 * when every offer failed the job goes to No rider, which the shop sees in its dashboard (S14).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver, type ResolvedChannel } from '@/lib/channels/channel-resolver';
import { isReplyLimitRefusal } from '@/lib/messaging/reply-fair-use';
import { getPoweredByInteractiveFooter } from '@/lib/whitelabel';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { maskPhone } from '@/lib/rider-dispatch/server';
import { RIDER_WA, DISPATCH_TEMPLATES } from '@/lib/rider-dispatch/whatsapp-copy';
import { jobButton, inviteButton, SHIFT_IDS } from '@/lib/rider-dispatch/ids';
import { loadJobView, loadItems, loadCustomerName, loadShop, type ShopView } from '@/lib/rider-dispatch/job-view';
import { clockOrRelative } from '@/lib/rider-dispatch/time';
import { sendCustomerRow, sendCheckIn } from '@/lib/rider-dispatch/customer-updates';
import { riderLocalizer } from '@/lib/rider-dispatch/localize';

export interface OutboxRow {
  id: number;
  business_id: string | null;
  order_id: string | null;
  job_id: string | null;
  kind: string;
  recipient_phone: string | null;
  step: string;
  payload: Record<string, unknown>;
  attempts: number;
}

export interface RenderContext {
  kind: string; job_id: string | null; order_id: string | null; business_id: string | null; recipient_phone: string | null;
  payload: Record<string, unknown>; offer_id: string | null; offer_token: string | null; job_status: string | null;
  job_version: number | null; rider_name: string | null; ready_at: string | null; accepted_at: string | null;
  picked_up_at: string | null; delivered_at: string | null; pickup_code: string | null; delivery_code: string | null;
  customer_token: string | null; still_current: boolean;
}

/** What one row ended as: sent, skipped on purpose (complete), or retry later (error kept on the row). */
export type RowOutcome = { done: true; note?: string } | { done: false; error: string };

const DONE: RowOutcome = { done: true };
const retry = (error: string): RowOutcome => ({ done: false, error });

/** Kinds that carry job buttons: their message id is stored so a tap can be checked against it (F34). */
const JOB_MESSAGE_KINDS = new Set(['rider_offer', 'rider_job', 'rider_pickup_code', 'rider_picked_up', 'rider_code_time_up']);
/** Kinds sent to riders about one job. */
const RIDER_JOB_KINDS = new Set([...JOB_MESSAGE_KINDS, 'rider_delivered', 'rider_more_time', 'rider_job_cancelled',
  'rider_job_closed', 'rider_taken_back', 'rider_pickup_locked']);
/** Kinds sent to riders about their link or shift. */
const RIDER_LINK_KINDS = new Set(['rider_still_on_duty', 'rider_link_resumed', 'rider_link_paused', 'rider_link_removed']);

export interface DrainOptions {
  limit?: number;
  /** Stop claiming new rows after this many milliseconds (rows already claimed are finished). */
  budgetMs?: number;
  leaseSeconds?: number;
  resolver?: ChannelResolver;
}

export interface DrainResult { claimed: number; done: number; retried: number }

/**
 * Send what is due. Safe to run from several places at once (cron, after a tap, after a shop action):
 * the claim's lease gives each row to one runner. Never throws.
 */
export async function drainDispatchOutbox(db: SupabaseClient, opts: DrainOptions = {}): Promise<DrainResult> {
  const started = Date.now();
  const budget = opts.budgetMs ?? 20_000;
  const resolver = opts.resolver ?? new ChannelResolver(db);
  const result: DrainResult = { claimed: 0, done: 0, retried: 0 };
  // A few rounds, so a step that queues the next one (reconcile → offers) goes out in the same run.
  for (let round = 0; round < 3 && Date.now() - started < budget; round++) {
    const { data, error } = await db.rpc('svc_dispatch_outbox_claim', { p_limit: opts.limit ?? 50, p_lease_seconds: opts.leaseSeconds ?? 60 });
    if (error) {
      logger.withContext({ op: 'rider_dispatch.outbox_claim', ...safeLogErrorContext(error) }).error('[RIDER-DISPATCH] Outbox claim failed');
      return result;
    }
    const rows = (data || []) as OutboxRow[];
    if (rows.length === 0) break;
    result.claimed += rows.length;
    for (const row of rows) {
      let outcome: RowOutcome;
      try {
        outcome = await processRow(db, resolver, row);
      } catch (err) {
        logger.withContext({ op: 'rider_dispatch.outbox_row', kind: row.kind, ...safeLogErrorContext(err) }).error('[RIDER-DISPATCH] Outbox row failed');
        outcome = retry('exception');
      }
      const { error: completeErr } = await db.rpc('svc_dispatch_outbox_complete', { p_id: row.id, p_error: outcome.done ? null : outcome.error });
      if (completeErr) {
        logger.withContext({ op: 'rider_dispatch.outbox_complete', ...safeLogErrorContext(completeErr) }).error('[RIDER-DISPATCH] Outbox complete failed');
      }
      if (outcome.done) result.done += 1; else result.retried += 1;
    }
  }
  return result;
}

/** One outbox row. Exported for tests. */
export async function processRow(db: SupabaseClient, resolver: ChannelResolver, row: OutboxRow): Promise<RowOutcome> {
  // Deferred database steps (no message).
  if (row.kind === 'reconcile') {
    if (!row.order_id) return DONE;
    const { error } = await db.rpc('svc_dispatch_reconcile', { p_order_id: row.order_id });
    return error ? retry('reconcile_failed') : DONE;
  }
  if (row.kind === 'withdraw_other_offers') {
    const riderId = typeof row.payload?.rider_id === 'string' ? row.payload.rider_id : null;
    if (!riderId) return DONE;
    const { error } = await db.rpc('svc_dispatch_withdraw_other_offers', { p_rider_id: riderId });
    return error ? retry('withdraw_failed') : DONE;
  }
  // Shop alerts: dashboard only in this slice (the order panel shows each step; Q21 WhatsApp alerts later).
  if (row.kind.startsWith('shop_')) return { done: true, note: 'dashboard_only' };
  if (row.kind === 'rider_invite') return sendInvite(db, resolver, row);
  if (row.kind === 'window_checkin') return sendCheckIn(db, resolver, row);

  const { data: ctxData, error: ctxErr } = await db.rpc('svc_dispatch_render_context', { p_outbox_id: row.id });
  if (ctxErr) return retry('render_failed');
  const ctx = ctxData as RenderContext | null;
  if (!ctx) return DONE;
  if (row.kind.startsWith('customer_')) return sendCustomerRow(db, resolver, ctx);
  if (RIDER_JOB_KINDS.has(row.kind) || RIDER_LINK_KINDS.has(row.kind)) return sendRiderRow(db, resolver, row, ctx);
  // A kind this slice does not send (e.g. the rider web's sign-in notice, slice D): leave it for its owner.
  return retry(`unhandled:${row.kind}`);
}

/** S12: the shop's number right now, and whether the rider's open shift for that shop is on it. */
async function riderChannel(db: SupabaseClient, resolver: ChannelResolver, businessId: string, phone: string)
  : Promise<{ resolved: ResolvedChannel } | { retired: true } | null> {
  const resolved = await resolver.resolveByBusinessId(businessId);
  if (!resolved?.sender || !resolved.channel?.id) return null;
  const { data: shifts, error } = await db.from('rider_shifts').select('channel_id')
    .eq('business_id', businessId).eq('rider_phone', phone).is('ended_at', null).limit(1);
  if (error) return null;
  const shift = (shifts || [])[0] as { channel_id: string } | undefined;
  if (shift && shift.channel_id !== resolved.channel.id) {
    // The shop changed number: nothing goes out from the retired number; this shop's shift ends there.
    await db.rpc('svc_rider_clock_out', { p_phone: phone, p_channel_id: shift.channel_id, p_business_id: businessId });
    return { retired: true };
  }
  return { resolved };
}

async function sendRiderRow(db: SupabaseClient, resolver: ChannelResolver, row: OutboxRow, ctx: RenderContext): Promise<RowOutcome> {
  const phone = ctx.recipient_phone;
  const businessId = ctx.business_id;
  if (!phone || !businessId) return DONE;
  if (!ctx.still_current) return { done: true, note: 'not_current' };
  const isOffer = row.kind === 'rider_offer';
  const failOffer = async () => {
    if (isOffer && ctx.job_id && ctx.offer_id) {
      await db.rpc('svc_dispatch_record_send', { p_kind: row.kind, p_job_id: ctx.job_id, p_offer_id: ctx.offer_id,
        p_recipient: phone, p_meta_message_id: null, p_failed: true });
    }
  };

  const channel = await riderChannel(db, resolver, businessId, phone);
  if (!channel) { if (row.attempts >= 5) await failOffer(); return retry('no_channel'); }
  if ('retired' in channel) { await failOffer(); return { done: true, note: 'channel_changed' }; }
  const { sender } = channel.resolved;

  const message = await renderRider(db, row, ctx);
  if (!message) { if (row.attempts >= 5) await failOffer(); return retry('render_failed'); }
  if (message === 'skip') return { done: true, note: 'nothing_to_send' };

  const t = await riderLocalizer(db, phone, businessId);
  const body = await t(message.body, message.protect);
  let sent: { success?: boolean; messageId?: string };
  try {
    if (message.buttons?.length) {
      const buttons = await Promise.all(message.buttons.map(async b => ({ id: b.id, title: await t(b.title) })));
      sent = await sender.sendButtons({ to: phone, body, buttons, footer: message.footer, messageCategory: 'service' });
    } else {
      sent = await sender.sendText({ to: phone, text: body, messageCategory: 'service' });
    }
  } catch (err) {
    if (isReplyLimitRefusal(err)) {
      // S14: the shop's reply limit refused it. The offer fails at once (dispatch carries on with the others).
      await failOffer();
      return { done: true, note: 'reply_limit_no_credit' };
    }
    logger.withContext({ op: 'rider_dispatch.rider_send', kind: row.kind, rider: maskPhone(phone), ...safeLogErrorContext(err) })
      .error('[RIDER-DISPATCH] Rider send failed');
    if (row.attempts >= 5) await failOffer();
    return retry('send_failed');
  }
  if (sent?.success === false) { if (row.attempts >= 5) await failOffer(); return retry('send_failed'); }
  if (ctx.job_id && (JOB_MESSAGE_KINDS.has(row.kind) || sent?.messageId)) {
    await db.rpc('svc_dispatch_record_send', { p_kind: row.kind, p_job_id: ctx.job_id, p_offer_id: ctx.offer_id ?? null,
      p_recipient: phone, p_meta_message_id: sent?.messageId ?? null, p_failed: false });
  }
  return DONE;
}

interface RiderMessage { body: string; protect: string[]; buttons?: Array<{ id: string; title: string }>; footer?: string }

function readyLine(readyAt: string | null, shop: ShopView): string {
  if (!readyAt || new Date(readyAt).getTime() <= Date.now()) return RIDER_WA.readyNow;
  return RIDER_WA.readyAt(clockOrRelative(readyAt, shop.timezone));
}

async function renderRider(db: SupabaseClient, row: OutboxRow, ctx: RenderContext): Promise<RiderMessage | 'skip' | null> {
  const B = RIDER_WA.buttons;
  if (RIDER_LINK_KINDS.has(row.kind)) {
    const shop = await loadShop(db, ctx.business_id as string);
    if (!shop) return null;
    if (row.kind === 'rider_still_on_duty') {
      return { body: RIDER_WA.stillOnDuty(shop.name), protect: [shop.name], buttons: [{ id: SHIFT_IDS.on, title: B.stayOnDuty }] };
    }
    if (row.kind === 'rider_link_resumed') return { body: RIDER_WA.resumed(shop.name), protect: [shop.name], buttons: [{ id: SHIFT_IDS.on, title: B.onDuty }] };
    if (row.kind === 'rider_link_paused') return { body: RIDER_WA.paused(shop.name), protect: [shop.name] };
    return { body: RIDER_WA.removed(shop.name), protect: [shop.name] };
  }
  if (!ctx.job_id) return 'skip';
  const view = await loadJobView(db, ctx.job_id);
  if (!view) return null;
  const { shop, order } = view;
  const ref = order.ref;
  const token = ctx.offer_token;
  switch (row.kind) {
    case 'rider_offer': {
      if (!token) return 'skip';
      const items = await loadItems(db, view.job.orderId);
      if (!items) return null;
      return { body: RIDER_WA.offer(shop.name, order.area, items.count, ref, readyLine(ctx.ready_at, shop)), protect: [shop.name, ref, order.area ?? ''],
        buttons: [{ id: jobButton(token, 'accept'), title: B.accept }, { id: jobButton(token, 'decline'), title: B.cantTake }] };
    }
    case 'rider_job': {
      if (!token) return 'skip';
      const [items, customer] = await Promise.all([loadItems(db, view.job.orderId), loadCustomerName(db, order.userId)]);
      if (!items) return null;
      const phone = order.customerPhone ? `+${order.customerPhone}` : '—';
      const body = RIDER_WA.job({ given: ctx.payload?.given === true, shop: shop.name, ref, pickup: order.pickup || shop.address || shop.name,
        dropoff: order.dropoff || '—', customer, phone, items: items.lines, ready: readyLine(ctx.ready_at, shop),
        shopPhone: shop.phone, code: ctx.pickup_code });
      return { body, protect: [shop.name, ref, order.pickup ?? '', shop.address ?? '', order.dropoff ?? '', customer, phone, items.lines, shop.phone ?? '', ctx.pickup_code ?? ''],
        buttons: [{ id: jobButton(token, 'arrived'), title: B.atShop }, { id: jobButton(token, 'show_pickup_code'), title: B.showCode }] };
    }
    case 'rider_pickup_code':
      if (!ctx.pickup_code) return 'skip';
      return { body: RIDER_WA.pickupCode(ref, ctx.pickup_code), protect: [ref, ctx.pickup_code] };
    case 'rider_picked_up':
      if (!token) return { body: RIDER_WA.pickedUp, protect: [] };
      return { body: RIDER_WA.pickedUp, protect: [], buttons: [{ id: jobButton(token, 'delivered'), title: B.delivered }] };
    case 'rider_code_time_up':
      if (!token) return { body: RIDER_WA.codeTimeUp, protect: [] };
      return { body: RIDER_WA.codeTimeUp, protect: [], buttons: [{ id: jobButton(token, 'delivered'), title: B.delivered }] };
    case 'rider_delivered':
      // Q16: rider menu after delivery, with the footer.
      return { body: RIDER_WA.delivered(ref), protect: [ref], footer: getPoweredByInteractiveFooter(shop.tier, shop.isWhitelabel),
        buttons: [{ id: SHIFT_IDS.off, title: B.offDuty }, { id: SHIFT_IDS.on, title: B.stayOnDuty }] };
    case 'rider_more_time':
      return { body: RIDER_WA.moreTime(shop.name, ref, clockOrRelative(ctx.ready_at, shop.timezone)), protect: [shop.name, ref] };
    case 'rider_job_cancelled':
      return { body: RIDER_WA.cancelled(ref, shop.name), protect: [shop.name, ref] };
    case 'rider_job_closed':
      return { body: RIDER_WA.closed(shop.name, ref), protect: [shop.name, ref] };
    case 'rider_taken_back':
      return { body: RIDER_WA.takenBack(shop.name, ref), protect: [shop.name, ref] };
    case 'rider_pickup_locked':
      return { body: RIDER_WA.pickupLocked(ref, shop.name), protect: [shop.name, ref] };
    default:
      return 'skip';
  }
}

/**
 * F49 (Q25 = A): the invite template, from the shop's resolved number. If it can't be sent (template not
 * approved yet, number refused), the shop sees S-W4d with the free link it can forward (svc_rider_invite_sent).
 */
async function sendInvite(db: SupabaseClient, resolver: ChannelResolver, row: OutboxRow): Promise<RowOutcome> {
  const inviteId = row.step;
  const phone = row.recipient_phone;
  if (!inviteId || !phone || !row.business_id) return DONE;
  const { data: invite, error } = await db.from('rider_invites').select('id, staff_id, used_at, expires_at, template_message_id')
    .eq('id', inviteId).eq('business_id', row.business_id).maybeSingle();
  if (error) return retry('invite_read_failed');
  const inv = invite as { id: string; staff_id: string; used_at: string | null; expires_at: string; template_message_id: string | null } | null;
  if (!inv || inv.used_at || new Date(inv.expires_at).getTime() <= Date.now() || inv.template_message_id) return DONE;
  const [{ data: staff }, shop] = await Promise.all([
    db.from('business_staff').select('name').eq('id', inv.staff_id).eq('is_rider', true).maybeSingle(),
    loadShop(db, row.business_id),
  ]);
  const resolved = await resolver.resolveByBusinessId(row.business_id);
  const markFailed = async () => { await db.rpc('svc_rider_invite_sent', { p_invite_id: inv.id, p_meta_message_id: null, p_failed: true }); };
  if (!shop || !resolved?.sender?.sendTemplate) { await markFailed(); return { done: true, note: 'invite_undeliverable' }; }
  try {
    const sent = await resolved.sender.sendTemplate({
      to: phone, templateName: DISPATCH_TEMPLATES.invite, languageCode: 'en_US', noRetry: true, messageCategory: 'utility',
      templateParams: [((staff as { name?: string } | null)?.name || 'there').slice(0, 60), shop.name],
      quickReplyPayloads: [inviteButton(inv.id, 'accept'), inviteButton(inv.id, 'decline'), inviteButton(inv.id, 'block')],
    });
    if (sent?.success === false || !sent?.messageId) { await markFailed(); return { done: true, note: 'invite_undeliverable' }; }
    await db.rpc('svc_rider_invite_sent', { p_invite_id: inv.id, p_meta_message_id: sent.messageId, p_failed: false });
    return DONE;
  } catch (err) {
    logger.withContext({ op: 'rider_dispatch.invite_send', rider: maskPhone(phone), ...safeLogErrorContext(err) }).warn('[RIDER-DISPATCH] Invite not sent');
    await markFailed();
    return { done: true, note: 'invite_undeliverable' };
  }
}

