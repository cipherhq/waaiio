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
 *
 * Sent once (S8): a claim gives a row to one runner until its lease runs out, and each claim adds one to the
 * row's attempts, so (id, attempts) names this runner's claim. A runner starts a row only while its lease
 * has at least LEASE_SAFETY_MS left, gives back the rows it will not start, and completes a row only if the
 * claim is still its own. A runner that outlived its lease therefore never sends a row another runner took.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver, type ResolvedChannel } from '@/lib/channels/channel-resolver';
import { isReplyLimitRefusal } from '@/lib/messaging/reply-fair-use';
import { getPoweredByInteractiveFooter } from '@/lib/whitelabel';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { maskPhone, riderDispatchOn } from '@/lib/rider-dispatch/server';
import { RIDER_WA, DISPATCH_TEMPLATES, fitJob, fitPickedUp } from '@/lib/rider-dispatch/whatsapp-copy';
import { jobButton, inviteButton, SHIFT_IDS, WEB_IDS } from '@/lib/rider-dispatch/ids';
import { formatKg, packageText } from '@/lib/products/package';
import { loadJobView, loadItems, loadCustomerFirstName, loadMainItemPhoto, loadShop, type ShopView } from '@/lib/rider-dispatch/job-view';
import { dropoffArea, mapLink, pickupArea } from '@/lib/rider-dispatch/places';
import { clockOrRelative } from '@/lib/rider-dispatch/time';
import { sendCustomerRow, sendCheckIn } from '@/lib/rider-dispatch/customer-updates';
import { settleCustomerDispatch, settleExpiredCustomerDispatches } from '@/lib/rider-dispatch/on-way-dispatch';
import { riderLocalizer } from '@/lib/rider-dispatch/localize';

/** WhatsApp's limit for an interactive (button) message body. */
const BUTTON_BODY_MAX = 1024;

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
  claimed_until?: string | null;
  last_error?: string | null;
}

export interface RenderContext {
  kind: string; job_id: string | null; order_id: string | null; business_id: string | null; recipient_phone: string | null;
  payload: Record<string, unknown>; offer_id: string | null; offer_token: string | null; job_status: string | null;
  job_version: number | null; rider_name: string | null; ready_at: string | null; accepted_at: string | null;
  picked_up_at: string | null; delivered_at: string | null; pickup_code: string | null; delivery_code: string | null;
  customer_token: string | null; still_current: boolean;
}

/** What one row ended as: sent, skipped on purpose (complete), or retry later (error kept on the row). */
export type RowOutcome = { done: true; note?: string; fenced?: true } | { done: false; error: string };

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
  /** Stop claiming new rows after this many milliseconds (rows already claimed are finished while the lease allows). */
  budgetMs?: number;
  leaseSeconds?: number;
  resolver?: ChannelResolver;
}

export interface DrainResult { claimed: number; done: number; retried: number; released: number }

/** A row is started only while its claim has at least this long left (or half the lease, if shorter). */
export const LEASE_SAFETY_MS = 30_000;

/** The lease the database gives (M599 dispatch_outbox_claim clamps it to 10–600 seconds). */
const leaseMsOf = (seconds: number | undefined) => Math.max(10, Math.min(seconds ?? 60, 600)) * 1000;

/**
 * Send what is due. Safe to run from several places at once (cron, after a tap, after a shop action):
 * the claim's lease gives each row to one runner (S8). Off while rider_dispatch_enabled is off, whoever
 * calls it. Never throws.
 */
export async function drainDispatchOutbox(db: SupabaseClient, opts: DrainOptions = {}): Promise<DrainResult> {
  const started = Date.now();
  const budget = opts.budgetMs ?? 20_000;
  const result: DrainResult = { claimed: 0, done: 0, retried: 0, released: 0 };
  try {
    if (!(await riderDispatchOn(db))) return result;
  } catch (err) {
    // Fail closed, but visibly: a stuck outbox must show up in the logs.
    logger.withContext({ op: 'rider_dispatch.outbox_switch_read', ...safeLogErrorContext(err) }).warn('[RIDER-DISPATCH] Switch read failed; outbox not drained');
    return result;
  }
  result.done += await settleExpiredCustomerDispatches(db, 'shop_order', opts.limit ?? 50, started + budget);
  const resolver = opts.resolver ?? new ChannelResolver(db);
  const leaseMs = leaseMsOf(opts.leaseSeconds);
  const safety = Math.min(LEASE_SAFETY_MS, leaseMs / 2);
  // A few rounds, so a step that queues the next one (reconcile → offers) goes out in the same run.
  for (let round = 0; round < 3 && Date.now() - started < budget; round++) {
    // Taken before the claim, so the database's lease ends no earlier than claimedAt + leaseMs.
    const claimedAt = Date.now();
    const { data, error } = await db.rpc('svc_dispatch_outbox_claim', { p_limit: opts.limit ?? 50, p_lease_seconds: leaseMs / 1000 });
    if (error) {
      logger.withContext({ op: 'rider_dispatch.outbox_claim', ...safeLogErrorContext(error) }).error('[RIDER-DISPATCH] Outbox claim failed');
      return result;
    }
    const rows = (data || []) as OutboxRow[];
    if (rows.length === 0) break;
    result.claimed += rows.length;
    // Start a row only while both the claim and the caller's own time allow it (the caller's budget is what
    // keeps the run inside its function's time limit: a run stopped mid-send would send the row again).
    const startBy = Math.min(claimedAt + leaseMs - safety, started + budget);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (Date.now() > startBy) {
        // Too little lease or run time left to send safely: give the rest back for the next runner.
        for (const rest of rows.slice(i)) if (await releaseRow(db, rest)) result.released += 1;
        logger.withContext({ op: 'rider_dispatch.outbox_release', count: rows.length - i }).warn('[RIDER-DISPATCH] Outbox rows given back before their lease or run time ran out');
        return result;
      }
      let outcome: RowOutcome;
      try {
        outcome = await processRow(db, resolver, row);
      } catch (err) {
        logger.withContext({ op: 'rider_dispatch.outbox_row', kind: row.kind, ...safeLogErrorContext(err) }).error('[RIDER-DISPATCH] Outbox row failed');
        outcome = retry('exception');
      }
      const completed = await completeRow(db, row, outcome);
      if (row.kind === 'customer_on_the_way' && !completed) continue;
      if (outcome.done) result.done += 1; else result.retried += 1;
    }
  }
  return result;
}

const nowIso = () => new Date().toISOString();

/**
 * Completes a row only while the claim is still this runner's: same attempts as claimed, not done. The
 * same outcome as M599 dispatch_outbox_complete (done, or retry with the error and the lease cleared; the
 * fifth failed attempt closes the row), as one conditional UPDATE. A done row keeps its reason note (for
 * example dashboard_only) in last_error. Exported for tests.
 *
 * (id, attempts) is a fence, not a unique claim token: releaseRow gives the attempt back, so a stale runner
 * can match again once the row is unclaimed (then it really did process the row). Nothing may rely on it as
 * a unique token; a real claim token needs a migration.
 */
export async function completeRow(db: SupabaseClient, row: OutboxRow, outcome: RowOutcome): Promise<boolean> {
  if (row.kind === 'customer_on_the_way') {
    if (outcome.done && outcome.fenced) return true;
    return settleCustomerDispatch(db, row, outcome.done ? 'done' : 'retry', outcome.done ? outcome.note : outcome.error);
  }
  const set = outcome.done
    ? { done_at: nowIso(), last_error: outcome.note ? outcome.note.slice(0, 300) : null }
    : { done_at: row.attempts >= 5 ? nowIso() : null, claimed_until: null, last_error: outcome.error.slice(0, 300) };
  const { data, error } = await db.from('delivery_outbox').update(set)
    .eq('id', row.id).eq('attempts', row.attempts).is('done_at', null).select('id');
  if (error) {
    logger.withContext({ op: 'rider_dispatch.outbox_complete', kind: row.kind, ...safeLogErrorContext(error) }).error('[RIDER-DISPATCH] Outbox complete failed');
    return false;
  }
  if (!(data || []).length) {
    logger.withContext({ op: 'rider_dispatch.outbox_lease_lost', kind: row.kind }).warn('[RIDER-DISPATCH] Outbox row no longer this runner\'s claim; left as it is');
    return false;
  }
  return true;
}

/** Gives an unstarted row back (lease cleared, its attempt returned), only while the claim is still ours. */
export async function releaseRow(db: SupabaseClient, row: OutboxRow): Promise<boolean> {
  if (row.kind === 'customer_on_the_way') return settleCustomerDispatch(db, row, 'release');
  const { data, error } = await db.from('delivery_outbox').update({ claimed_until: null, attempts: Math.max(0, row.attempts - 1) })
    .eq('id', row.id).eq('attempts', row.attempts).is('done_at', null).select('id');
  return !error && (data || []).length === 1;
}

/**
 * Stores the WhatsApp message id (or marks an offer failed) through svc_dispatch_record_send. Tried twice;
 * false (logged) when it could not be stored.
 */
export async function recordSend(db: SupabaseClient, args: { kind: string; jobId: string; offerId: string | null; recipient: string;
  messageId: string | null; failed: boolean }): Promise<boolean> {
  const params = { p_kind: args.kind, p_job_id: args.jobId, p_offer_id: args.offerId, p_recipient: args.recipient,
    p_meta_message_id: args.messageId, p_failed: args.failed };
  for (let attempt = 0; attempt < 2; attempt++) {
    const { error } = await db.rpc('svc_dispatch_record_send', params);
    if (!error) return true;
    if (attempt === 1) {
      logger.withContext({ op: 'rider_dispatch.record_send', kind: args.kind, failed: args.failed, ...safeLogErrorContext(error) })
        .error('[RIDER-DISPATCH] Message reference not stored');
    }
  }
  return false;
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
  if (row.kind === 'rider_web_signed_in') return sendWebSignedIn(resolver, row);

  const { data: ctxData, error: ctxErr } = await db.rpc('svc_dispatch_render_context', { p_outbox_id: row.id });
  if (ctxErr) return retry('render_failed');
  const ctx = ctxData as RenderContext | null;
  if (!ctx) return DONE;
  if (row.kind.startsWith('customer_')) return sendCustomerRow(db, resolver, ctx, row);
  if (RIDER_JOB_KINDS.has(row.kind) || RIDER_LINK_KINDS.has(row.kind)) return sendRiderRow(db, resolver, row, ctx);
  // A kind nothing here sends: left pending (logged through last_error) rather than marked sent.
  return retry(`unhandled:${row.kind}`);
}

/**
 * F53/S-W53: every new rider web session tells the number on WhatsApp, with Sign out all devices. Sent as
 * Waaiio from the shared number of the rider's country (the number the RIDER LOGIN prompt came from), never
 * as a shop and never counted to one.
 */
async function sendWebSignedIn(resolver: ChannelResolver, row: OutboxRow): Promise<RowOutcome> {
  const phone = row.recipient_phone;
  if (!phone) return DONE;
  // Loaded here, not at the top: the resolver builds its country index when it loads (cas-003 mocks constants).
  const { phoneCountryFromDialingCode } = await import('@/lib/marketplace/location-resolver');
  const country = phoneCountryFromDialingCode(phone);
  const resolved = country ? await resolver.getSharedChannelForCountry(country, false, true) : null;
  if (!resolved?.sender?.sendPlatformButtons) return row.attempts >= 5 ? { done: true, note: 'no_shared_number' } : retry('no_shared_number');
  try {
    resolved.sender.enterPlatformDiscovery?.();
    const sent = await resolved.sender.sendPlatformButtons({ to: phone, body: RIDER_WA.webSignedIn,
      buttons: [{ id: WEB_IDS.signOutAll, title: RIDER_WA.buttons.signOutAll }] });
    return sent?.success === false ? retry('send_failed') : DONE;
  } catch (err) {
    logger.withContext({ op: 'rider_dispatch.web_signed_in', rider: maskPhone(phone), ...safeLogErrorContext(err) })
      .error('[RIDER-DISPATCH] Sign-in notice failed');
    return retry('send_failed');
  }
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
  /** Marks the offer failed (S14). False when that could not be stored: the row is then tried again. */
  const failOffer = async (): Promise<boolean> => {
    if (!(isOffer && ctx.job_id && ctx.offer_id)) return true;
    return recordSend(db, { kind: row.kind, jobId: ctx.job_id, offerId: ctx.offer_id, recipient: phone, messageId: null, failed: true });
  };
  /** A finished row whose offer must be marked failed: done once stored, otherwise tried again. */
  const doneAfterFail = async (note: string): Promise<RowOutcome> => (await failOffer() ? { done: true, note } : retry('record_failed'));

  const channel = await riderChannel(db, resolver, businessId, phone);
  if (!channel) { if (row.attempts >= 5) await failOffer(); return retry('no_channel'); }
  if ('retired' in channel) return doneAfterFail('channel_changed');
  const { sender } = channel.resolved;

  const message = await renderRider(db, row, ctx);
  if (!message) { if (row.attempts >= 5) await failOffer(); return retry('render_failed'); }
  if (message === 'skip') return { done: true, note: 'nothing_to_send' };

  const t = await riderLocalizer(db, phone, businessId);
  // WhatsApp cuts a button body at 1,024 characters: when the translation is longer, the English text (kept
  // within 880 by fitJob / fitPickedUp) is sent instead, so the pickup code at the end is never cut (#1344).
  const translated = await t(message.body, message.protect);
  const body = message.buttons?.length && translated.length > BUTTON_BODY_MAX && message.body.length <= BUTTON_BODY_MAX
    ? message.body : translated;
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
      return doneAfterFail('reply_limit_no_credit');
    }
    logger.withContext({ op: 'rider_dispatch.rider_send', kind: row.kind, rider: maskPhone(phone), ...safeLogErrorContext(err) })
      .error('[RIDER-DISPATCH] Rider send failed');
    if (row.attempts >= 5) await failOffer();
    return retry('send_failed');
  }
  if (sent?.success === false) { if (row.attempts >= 5) await failOffer(); return retry('send_failed'); }
  if (ctx.job_id && (JOB_MESSAGE_KINDS.has(row.kind) || sent?.messageId)) {
    // The message is out: never sent again. If its id can't be stored, a tap on it is refused (logged).
    const stored = await recordSend(db, { kind: row.kind, jobId: ctx.job_id, offerId: ctx.offer_id ?? null, recipient: phone,
      messageId: sent?.messageId ?? null, failed: false });
    if (!stored) return { done: true, note: 'ref_not_stored' };
  }
  if (message.image) {
    try {
      await sender.sendImage({ to: phone, imageUrl: message.image.url, caption: await t(message.image.caption, message.image.protect),
        messageCategory: 'service', noRetry: true });
    } catch (err) {
      logger.withContext({ op: 'rider_dispatch.rider_photo', kind: row.kind, rider: maskPhone(phone), ...safeLogErrorContext(err) })
        .warn('[RIDER-DISPATCH] Item photo not sent');
    }
  }
  return DONE;
}

interface RiderMessage {
  body: string; protect: string[]; buttons?: Array<{ id: string; title: string }>; footer?: string;
  /** Sent once, after the main message is out (the accepted job's item photo). Best effort: never resends the job. */
  image?: { url: string; caption: string; protect: string[] };
}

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
      const from = pickupArea(shop.neighborhood, shop.city);
      const to = dropoffArea(order.dropoff, order.area);
      return { body: RIDER_WA.offer({ shop: shop.name, pickupArea: from, dropoffArea: to, items: items.count, pkg: packageText(items.pkg), ref,
        ready: readyLine(ctx.ready_at, shop) }),
        protect: [shop.name, ref, from ?? '', to ?? '', items.pkg.grams ? formatKg(items.pkg.grams) : ''].filter(Boolean),
        buttons: [{ id: jobButton(token, 'accept'), title: B.accept }, { id: jobButton(token, 'decline'), title: B.cantTake }] };
    }
    case 'rider_job': {
      if (!token) return 'skip';
      const [items, customer, photo] = await Promise.all([loadItems(db, view.job.orderId), loadCustomerFirstName(db, order.userId),
        loadMainItemPhoto(db, view.job.orderId)]);
      if (!items) return null;
      const phone = order.customerPhone ? `+${order.customerPhone}` : '—';
      const pickupAddress = order.pickup || shop.address;
      const pickupMap = mapLink(pickupAddress);
      const dropoffMap = mapLink(order.dropoff);
      // Kept within the 1,024-character button body so the pickup code at the end is never cut (fitJob).
      const job = fitJob({ given: ctx.payload?.given === true, shop: shop.name, ref, pickup: pickupAddress || shop.name, pickupMap,
        dropoff: order.dropoff || '—', dropoffMap, customer, phone, items: items.lines, pkg: packageText(items.pkg), note: order.note, ready: readyLine(ctx.ready_at, shop),
        shopPhone: shop.phone, code: ctx.pickup_code });
      return { body: RIDER_WA.job(job), protect: [job.shop, ref, job.pickup, job.dropoff, customer, phone, job.items,
        shop.phone ?? '', ctx.pickup_code ?? '', job.pickupMap ?? '', job.dropoffMap ?? '', job.note ?? '',
        items.pkg.grams ? formatKg(items.pkg.grams) : ''].filter(Boolean),
        buttons: [{ id: jobButton(token, 'arrived'), title: B.atShop }, { id: jobButton(token, 'show_pickup_code'), title: B.showCode }],
        image: photo ? { url: photo.url, caption: RIDER_WA.photoCaption(photo.quantity, photo.name), protect: [photo.name] } : undefined };
    }
    case 'rider_pickup_code':
      if (!ctx.pickup_code) return 'skip';
      return { body: RIDER_WA.pickupCode(ref, ctx.pickup_code), protect: [ref, ctx.pickup_code] };
    case 'rider_picked_up':
    {
      const fit = order.dropoff ? fitPickedUp(ref, order.dropoff, mapLink(order.dropoff)) : null;
      const picked = fit
        ? { body: RIDER_WA.pickedUpTo(ref, fit.dropoff, fit.map), protect: [ref, fit.dropoff, fit.map ?? ''].filter(Boolean) }
        : { body: RIDER_WA.pickedUp(ref), protect: [ref] };
      if (!token) return picked;
      return { ...picked, buttons: [{ id: jobButton(token, 'delivered'), title: B.delivered }] };
    }
    case 'rider_code_time_up':
      if (!token) return { body: RIDER_WA.codeTimeUp(ref), protect: [ref] };
      return { body: RIDER_WA.codeTimeUp(ref), protect: [ref], buttons: [{ id: jobButton(token, 'delivered'), title: B.delivered }] };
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

