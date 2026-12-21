/**
 * Rider dispatch slice C: the WhatsApp handler for riders, invites, ADD RIDER and delivery-update taps.
 *
 * Called from BotService.handleMessage after STOP/START, the rate limit, the suspension gate, maintenance,
 * launch opt-in and txupdates_, and before the updates opt-in, the pause/repeat guard and shared routing
 * (S13). It claims only:
 *   - interactive replies whose id starts rdr:, rdr_inv: or rdr_cu: (typed ids fall through, F36);
 *   - rider words (On duty, Off duty, Leave, Max jobs, My jobs) from a number with a rider link on this number's shops
 *     (Max jobs / My jobs also, on Waaiio's shared number, from any number with an active link anywhere: F5);
 *   - "RIDER JOIN <code>" (the free invite link);
 *   - exactly 4 digits from the rider of a job waiting for its delivery code, unless a card PIN is expected (F44);
 *   - ADD RIDER and the answers of a live ADD RIDER draft, from the shop owner's confirmed phone (F48).
 * Everything else returns false and the bot runs unchanged. It never writes bot_sessions; it reads them only
 * for the card PIN check (F44). Off (one setting read) while rider_dispatch_enabled is off.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { checkRateLimitAsync } from '@/lib/rate-limit';
import { isAwaitingCardPin } from '@/lib/bot/card-pin-guard';
import { canonicalPublicOrigin } from '@/lib/url';
import { getPoweredByInteractiveFooter } from '@/lib/whitelabel';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import {
  riderDispatchOn, hashInviteCode, hashRiderPhone, hashRiderWeb, newInviteCode, normaliseRiderPhone, riderInviteLink, maskPhone,
} from '@/lib/rider-dispatch/server';
import {
  parseTap, isDispatchId, ON_DUTY, OFF_DUTY, LEAVE, RIDER_JOIN_CODE, RIDER_LOGIN_CODE, ADD_RIDER, DELIVERY_CODE, ESCAPE,
  SHIFT_IDS, WEB_IDS, switchOffShop, leaveShop, leaveYes, stopShop, ownerPickShop, OWNER_IDS, inviteButton, type ParsedTap,
  MAX_JOBS, MY_JOBS, maxJobsRow,
} from '@/lib/rider-dispatch/ids';
import { RIDER_WA, OWNER_WA, myJobsText } from '@/lib/rider-dispatch/whatsapp-copy';
import { loadRiderJobs, jobGroups, protectedWords, LIVE_JOB_STATUSES } from '@/lib/rider-dispatch/my-jobs';
import { riderLinks, shopLink, type RiderLink } from '@/lib/rider-dispatch/recipients';
import { loadShop } from '@/lib/rider-dispatch/job-view';
import { riderLocalizer } from '@/lib/rider-dispatch/localize';
import { drainDispatchOutbox } from '@/lib/rider-dispatch/outbox';
import { handleCustomerTap } from '@/lib/rider-dispatch/customer-updates';

export interface InboundChannel { id: string; channel_type: string; business_id: string | null }

export interface RiderInbound {
  supabase: SupabaseClient;
  sender: MessageSender;
  from: string;
  text: string;
  messageType: string;
  channel: InboundChannel | null;
  tappedMessageId: string | null;
  inboundMessageId?: string;
}

const LIVE_JOB = [...LIVE_JOB_STATUSES];
/** S-MJ1: one row per allowed max (riders_max_jobs_range, M613). */
const MAX_JOBS_ROWS = 10;
/** S14: replies to invalid taps are Waaiio's and capped per number per hour. */
const INVALID_REPLIES_PER_HOUR = 5;

const isInteractive = (messageType: string) => messageType === 'button' || messageType === 'list';

/** Every inbound message asks whether dispatch is on: the answer is kept for 30 seconds per instance. */
let switchCache: { on: boolean; at: number } | null = null;
async function switchOn(db: SupabaseClient): Promise<boolean> {
  if (switchCache && Date.now() - switchCache.at < 30_000) return switchCache.on;
  const on = await riderDispatchOn(db);
  switchCache = { on, at: Date.now() };
  return on;
}
/** Tests only. */
export function clearRiderDispatchSwitchCache(): void { switchCache = null; }

/**
 * S13/S14: does the rider handler own this inbound message? Decided before the reply guard is installed, so
 * the customer daily limit and the pause/repeat guard never see it (F19). Typed rider words and digits are
 * recognised by the same rules the handler claims them with (riderTextClaim), on this inbound number; a
 * message the handler would leave to the bot is limited as usual. Never throws.
 */
export async function isRiderDispatchInbound(db: SupabaseClient, from: string, text: string | null | undefined, messageType: string,
  channelId: string | null | undefined): Promise<boolean> {
  const t = (text ?? '').trim();
  if (!t) return false;
  try {
    if (isDispatchId(t)) return isInteractive(messageType) && await switchOn(db);
    const login = RIDER_LOGIN_CODE.test(t);
    if (!(ON_DUTY.test(t) || OFF_DUTY.test(t) || LEAVE.test(t) || MAX_JOBS.test(t) || MY_JOBS.test(t) || RIDER_JOIN_CODE.test(t)
      || DELIVERY_CODE.test(t) || login)) return false;
    if (!(await switchOn(db))) return false;
    if (RIDER_JOIN_CODE.test(t)) return true;
    if (!channelId) return false;
    // F53: RIDER LOGIN is the handler's only on Waaiio's shared numbers (on a shop's own number the bot answers).
    if (login) return await isSharedChannel(db, channelId);
    return await riderTextClaim(db, from, channelId, t);
  } catch { return false; }
}

// ── What the handler claims (shared with the webhook pre-check, S13/S14) ─────────────────────────────────

async function isSharedChannel(db: SupabaseClient, channelId: string): Promise<boolean> {
  const { data, error } = await db.from('whatsapp_channels').select('channel_type').eq('id', channelId).maybeSingle();
  return !error && (data as { channel_type?: string } | null)?.channel_type === 'shared';
}

const LINK_HERE_STATUSES = ['invited', 'active', 'paused'];
/** Links of shops whose messages go out on this number, not ended. */
const linksHereOf = (all: RiderLink[]) => all.filter(l => l.onThisChannel && LINK_HERE_STATUSES.includes(l.riderStatus));

/** F9–F13: the groups On duty answers from. Empty everywhere → not a rider here: the bot answers. */
function onDutyGroups(all: RiderLink[]) {
  return {
    activeHere: all.filter(l => l.onThisChannel && l.riderStatus === 'active' && l.isActive),
    activeElsewhere: all.filter(l => !l.onThisChannel && l.riderStatus === 'active' && l.isActive),
    invitedHere: all.filter(l => l.onThisChannel && l.riderStatus === 'invited'),
    leftHere: all.filter(l => l.onThisChannel && l.riderStatus === 'left'),
  };
}

/** F58: "Leave" or "Leave {shop}" is the rider's when they have a link here and the words name no shop or exactly one. */
function leaveClaimed(links: RiderLink[], shopName: string | null): boolean {
  if (!links.length) return false;
  return !shopName || links.filter(l => l.shopName.toLowerCase() === shopName.toLowerCase()).length === 1;
}

/**
 * F5: Max jobs / My jobs are claimed by the On duty rule; on Waaiio's shared number also from any number with an
 * active link on any channel (a rider whose shops all use their own numbers would otherwise be sent in a loop).
 */
function hasActiveLink(all: RiderLink[]): boolean {
  return all.some(l => l.riderStatus === 'active' && l.isActive);
}

/** F44: the sender's job waiting for its delivery code, unless a card PIN step is open (the PIN wins). */
async function awaitingCodeJob(db: SupabaseClient, from: string): Promise<{ id: string; business_id: string } | null> {
  const { data: job } = await db.from('delivery_jobs').select('id, business_id')
    .eq('rider_phone', from).eq('status', 'awaiting_code').limit(1).maybeSingle();
  if (!job) return null;
  if (await awaitingCardPin(db, from)) return null;
  return job as { id: string; business_id: string };
}

/**
 * Typed On duty / Off duty / Leave / four digits: true when the handler claims it on this number. The same
 * reads and rules as onDuty, offDuty, leaveStart and deliveryCode before they act.
 */
async function riderTextClaim(db: SupabaseClient, from: string, channelId: string, text: string): Promise<boolean> {
  if (DELIVERY_CODE.test(text)) return !!(await awaitingCodeJob(db, from));
  const all = await riderLinks(db, from, channelId);
  if (all === 'error') return false;
  if (ON_DUTY.test(text)) return Object.values(onDutyGroups(all)).some(g => g.length > 0);
  if (MAX_JOBS.test(text) || MY_JOBS.test(text)) {
    if (Object.values(onDutyGroups(all)).some(g => g.length > 0)) return true;
    return hasActiveLink(all) && await isSharedChannel(db, channelId);
  }
  if (OFF_DUTY.test(text)) return linksHereOf(all).length > 0;
  const leave = LEAVE.exec(text);
  return !!leave && leaveClaimed(linksHereOf(all), leave[1]?.trim() ?? null);
}

/** Entry point. True when the message was handled here (the bot must not answer it). Never throws. */
export async function handleRiderDispatchInbound(m: RiderInbound): Promise<boolean> {
  const text = (m.text ?? '').trim();
  if (!m.channel?.id || !text) return false;
  try {
    if (!(await switchOn(m.supabase))) return false;
    const tap = parseTap(text);
    if (tap) return isInteractive(m.messageType) ? await handleTap(m, tap) : false;
    return await handleTyped(m, text);
  } catch (err) {
    logger.withContext({ op: 'rider_dispatch.inbound', rider: maskPhone(m.from), ...safeLogErrorContext(err) })
      .error('[RIDER-DISPATCH] Rider message failed');
    return false;
  }
}

// ── Sending ───────────────────────────────────────────────────────────────────────────────────────────

/** A reply about one shop, from that shop's number (bound), in the rider's language for that shop. */
async function shopReply(m: RiderInbound, businessId: string, body: string, protect: string[] = [],
  buttons?: Array<{ id: string; title: string }>, footer?: string): Promise<void> {
  m.sender.bindBusiness?.(businessId);
  const t = await riderLocalizer(m.supabase, m.from, businessId);
  const localized = await t(body, protect);
  if (buttons?.length) {
    const titles = await Promise.all(buttons.map(async b => ({ id: b.id, title: await t(b.title) })));
    await m.sender.sendButtons({ to: m.from, body: localized, buttons: titles, footer, messageCategory: 'service' });
  } else {
    await m.sender.sendText({ to: m.from, text: localized, messageCategory: 'service' });
  }
}

/** A reply about several shops (or none): sent as Waaiio, never bound to one shop (F11, like the STOP menu). */
async function platformReply(m: RiderInbound, body: string, buttons?: Array<{ id: string; title: string }>): Promise<void> {
  m.sender.enterPlatformDiscovery?.();
  if (buttons?.length && m.sender.sendPlatformButtons) await m.sender.sendPlatformButtons({ to: m.from, body, buttons });
  else await m.sender.sendPlatformText?.({ to: m.from, text: body });
}

async function platformList(m: RiderInbound, body: string, rows: Array<{ title: string; postbackText: string }>): Promise<void> {
  m.sender.enterPlatformDiscovery?.();
  await m.sender.sendPlatformList?.({ to: m.from, title: body.slice(0, 60), body, buttonLabel: RIDER_WA.buttons.listButton,
    items: rows.slice(0, 10).map(r => ({ title: r.title.slice(0, 24), postbackText: r.postbackText })) });
}

/** On a shop's own number replies come from that shop; on a shared number from Waaiio. */
async function replyOnChannel(m: RiderInbound, shopId: string | null, body: string, buttons?: Array<{ id: string; title: string }>) {
  if (m.channel?.channel_type !== 'shared' && shopId) return shopReply(m, shopId, body, [], buttons);
  return platformReply(m, body, buttons);
}

async function invalidTap(m: RiderInbound): Promise<boolean> {
  const rl = await checkRateLimitAsync(`rdr_invalid:${m.from}`, INVALID_REPLIES_PER_HOUR, 60 * 60_000);
  if (rl.allowed) await platformReply(m, RIDER_WA.invalid);
  return true;
}

async function drainSoon(m: RiderInbound): Promise<void> {
  await drainDispatchOutbox(m.supabase, { limit: 20, budgetMs: 8_000 });
}

// ── Taps ──────────────────────────────────────────────────────────────────────────────────────────────

async function handleTap(m: RiderInbound, tap: ParsedTap): Promise<boolean> {
  const channelId = m.channel!.id;
  switch (tap.kind) {
    case 'invalid':
      return invalidTap(m);
    case 'job':
      return jobTap(m, tap.offerToken, tap.action);
    case 'invite':
      return inviteAnswer(m, tap.inviteId, null, tap.action);
    case 'customer': {
      const outcome = await handleCustomerTap(m.supabase, new ChannelResolver(m.supabase), m.sender,
        { from: m.from, channelId, tappedMessageId: m.tappedMessageId, inboundMessageId: m.inboundMessageId, token: tap.token, action: tap.action });
      return outcome === 'invalid' ? invalidTap(m) : true;
    }
    case 'on':
      return onDuty(m, true);
    case 'off':
      return offDuty(m, true);
    case 'switch_off_list': {
      const { data } = await m.supabase.from('rider_shifts').select('business_id, businesses(name)')
        .eq('rider_phone', m.from).eq('channel_id', channelId).is('ended_at', null).limit(9);
      const rows = ((data || []) as unknown as Array<{ business_id: string; businesses: { name: string } | Array<{ name: string }> }>)
        .map(r => ({ title: (Array.isArray(r.businesses) ? r.businesses[0]?.name : r.businesses?.name) ?? 'Shop', postbackText: switchOffShop(r.business_id) }));
      if (!rows.length) return invalidTap(m);
      await platformList(m, RIDER_WA.switchOffList, rows);
      return true;
    }
    case 'switch_off': {
      const { data } = await m.supabase.rpc('svc_rider_clock_out', { p_phone: m.from, p_channel_id: channelId, p_business_id: tap.businessId });
      const off = ((data as { off?: string[] } | null)?.off ?? []);
      if (!off.includes(tap.businessId)) return invalidTap(m);
      const shop = await loadShop(m.supabase, tap.businessId);
      await platformReply(m, RIDER_WA.switchedOff(shop?.name ?? 'the shop'));
      return true;
    }
    case 'leave': {
      const link = await linkHere(m, tap.businessId);
      if (!link) return invalidTap(m);
      await replyOnChannel(m, link.businessId, RIDER_WA.leaveAsk(link.shopName),
        [{ id: leaveYes(link.businessId), title: RIDER_WA.buttons.yesLeave }, { id: SHIFT_IDS.leaveNo, title: RIDER_WA.buttons.no }]);
      return true;
    }
    case 'leave_yes': {
      const link = await linkHere(m, tap.businessId);
      if (!link) return invalidTap(m);
      const { data } = await m.supabase.rpc('svc_rider_leave', { p_phone: m.from, p_business_id: link.businessId, p_via: 'link',
        p_phone_hash: hashRiderPhone(m.from), p_channel_id: channelId });
      if (!(data as { ok?: boolean } | null)?.ok) return invalidTap(m);
      await replyOnChannel(m, link.businessId, RIDER_WA.leaveDone(link.shopName));
      await drainSoon(m);
      return true;
    }
    case 'leave_no':
      return true;
    case 'stop': {
      const links = await linksHere(m);
      if (links === 'error') return false;
      const chosen = links.filter(l => tap.businessId === 'all' || l.businessId === tap.businessId);
      if (!chosen.length) return invalidTap(m);
      const left: string[] = [];
      for (const l of chosen) {
        const { data } = await m.supabase.rpc('svc_rider_leave', { p_phone: m.from, p_business_id: l.businessId, p_via: 'stop',
          p_phone_hash: hashRiderPhone(m.from), p_channel_id: channelId });
        if ((data as { ok?: boolean } | null)?.ok) left.push(l.shopName);
      }
      if (left.length) await platformReply(m, RIDER_WA.stopDone(left));
      await drainSoon(m);
      return true;
    }
    case 'owner_pick':
    case 'owner_more':
    case 'owner_done':
      return ownerTap(m, tap);
    case 'web_login':
      return webLoginAnswer(m, tap.yes);
    case 'max_jobs':
      return maxJobsSave(m, tap.n);
    case 'web_sign_out_all': {
      // S-W53: revokes every rider web session of this number (only ever this number's own).
      const { error } = await m.supabase.rpc('svc_rider_web_sessions_revoke', { p_phone: m.from, p_session_id: null });
      if (error) throw new Error('sign out all failed');
      await platformReply(m, RIDER_WA.webSignedOutAll);
      return true;
    }
  }
}

// ── Rider web sign-in (F53, S23) ──────────────────────────────────────────────────────────────────────

/**
 * "RIDER LOGIN <code>" on a shared number only creates the S-W54 Yes/No prompt; it never signs anyone in.
 * The reply is the same for every number (rider or not): the prompt, or "expired" when the code is not this
 * number's pending sign-in.
 */
async function riderLogin(m: RiderInbound, code: string): Promise<boolean> {
  if (m.channel!.channel_type !== 'shared') return false; // F53 (B r4 P3-9): never on a shop's own number
  const { data, error } = await m.supabase.rpc('svc_rider_web_login_prompt', { p_phone: m.from, p_code_hash: hashRiderWeb('login_code', code) });
  if (error) throw new Error('login prompt failed');
  const r = (data ?? {}) as { ok?: boolean; login_id?: string; phrase?: string };
  if (!r.ok || !r.login_id || !r.phrase) {
    await platformReply(m, RIDER_WA.loginExpired);
    return true;
  }
  // The same code sent again gets the prompt again (B P3-5: the first one may never have arrived). M611 stores
  // the newest prompt's id, so only the newest Yes confirms; an older prompt's Yes answers "expired".
  m.sender.enterPlatformDiscovery?.();
  const sent = await m.sender.sendPlatformButtons?.({ to: m.from, body: RIDER_WA.loginAsk(r.phrase),
    buttons: [{ id: WEB_IDS.loginYes, title: RIDER_WA.buttons.yes }, { id: WEB_IDS.loginNo, title: RIDER_WA.buttons.no }] });
  // Only a Yes that answers this very message (its id) confirms the sign-in.
  if (sent?.messageId) {
    const { error: refError } = await m.supabase.rpc('svc_rider_web_login_prompt_sent', { p_login_id: r.login_id, p_meta_message_id: sent.messageId });
    if (refError) {
      logger.withContext({ op: 'rider_dispatch.web_login_prompt_ref', rider: maskPhone(m.from), ...safeLogErrorContext(refError) })
        .error('[RIDER-DISPATCH] Sign-in prompt reference not stored');
    }
  }
  return true;
}

/** S-W54 Yes / No: the database checks the number and that the tap answers the prompt (context.id). */
async function webLoginAnswer(m: RiderInbound, yes: boolean): Promise<boolean> {
  const { data, error } = await m.supabase.rpc('svc_rider_web_login_answer', { p_phone: m.from,
    p_context_message_id: m.tappedMessageId, p_yes: yes });
  if (error) throw new Error('login answer failed');
  const reply = (data as { reply?: string } | null)?.reply;
  await platformReply(m, reply === 'login_confirmed' ? RIDER_WA.loginConfirmed
    : reply === 'login_cancelled' ? RIDER_WA.loginCancelled : RIDER_WA.loginExpired);
  return true;
}

/** F34: the database checks the context id, the number, the link, the offer and the job state. */
async function jobTap(m: RiderInbound, offerToken: string, action: 'accept' | 'decline' | 'arrived' | 'show_pickup_code' | 'delivered')
  : Promise<boolean> {
  const { data, error } = await m.supabase.rpc('svc_dispatch_rider_action', { p_offer_token: offerToken, p_phone: m.from,
    p_channel_id: m.channel!.id, p_web_session_id: null, p_action: action, p_context_message_id: m.tappedMessageId });
  if (error) throw new Error('rider action failed');
  const r = (data ?? {}) as { reply?: string; business_id?: string; job_id?: string; held?: number; max_jobs?: number };
  const biz = r.business_id ?? null;
  if (!biz || r.reply === 'invalid' || r.reply === 'session_ended') return invalidTap(m);
  const shop = await loadShop(m.supabase, biz);
  const shopName = shop?.name ?? 'the shop';
  switch (r.reply) {
    case 'taken': await shopReply(m, biz, RIDER_WA.taken); break;
    case 'too_late': await shopReply(m, biz, RIDER_WA.tooLate); break;
    case 'already_accepted': await shopReply(m, biz, RIDER_WA.alreadyAccepted); break;
    case 'busy':
      // S-MJ3 gives counts, never another shop's job. On a shop's own number S-MJ3o: no reason, no count (F31).
      await shopReply(m, biz, m.channel!.channel_type === 'shared'
        ? RIDER_WA.full(Number(r.held ?? 0), Number(r.max_jobs ?? 1)) : RIDER_WA.fullOwnNumber);
      break;
    case 'arrived': await shopReply(m, biz, RIDER_WA.arrived(shopName), [shopName]); break;
    case 'code_prompt': {
      const ref = await jobRef(m.supabase, r.job_id);
      await shopReply(m, biz, RIDER_WA.askCode(ref), [ref]);
      break;
    }
    case 'code_locked': {
      const ref = await jobRef(m.supabase, r.job_id);
      await shopReply(m, biz, RIDER_WA.codeLocked(ref, shopName), [ref, shopName]);
      break;
    }
    default: break; // accepted, declined, arrived_again, pickup_code_sent, code_limit, delivered: the outbox or nothing
  }
  await drainSoon(m);
  return true;
}

/** A job's order reference (F17: every message about one job names its order). */
async function jobRef(db: SupabaseClient, jobId: string | null | undefined): Promise<string> {
  if (!jobId) return '';
  const { data } = await db.from('delivery_jobs').select('orders(reference_code)').eq('id', jobId).maybeSingle();
  const o = (data as { orders?: { reference_code?: string } | Array<{ reference_code?: string }> } | null)?.orders;
  return (Array.isArray(o) ? o[0]?.reference_code : o?.reference_code) ?? '';
}

/**
 * The rider's live jobs (oldest first), limited to `businessIds` when given. A reply naming them goes out from
 * their shop's number only (F64); on a shop's own number only that shop's jobs are ever read (F28, F32).
 */
async function liveJobs(m: RiderInbound, businessIds: string[] | null): Promise<Array<{ ref: string; businessId: string }>> {
  if (businessIds && !businessIds.length) return [];
  let q = m.supabase.from('delivery_jobs').select('business_id, orders(reference_code)')
    .eq('rider_phone', m.from).in('status', LIVE_JOB).order('accepted_at', { ascending: true }).limit(50);
  if (businessIds) q = q.in('business_id', businessIds);
  const { data } = await q;
  return ((data || []) as Array<{ business_id: string; orders?: { reference_code?: string } | Array<{ reference_code?: string }> }>)
    .map(row => ({ businessId: row.business_id,
      ref: (Array.isArray(row.orders) ? row.orders[0]?.reference_code : row.orders?.reference_code) ?? '' }))
    .filter(j => j.ref);
}

/** F49/F50: an invite answer, by template tap (invite id + context id) or by "RIDER JOIN <code>". */
async function inviteAnswer(m: RiderInbound, inviteId: string | null, code: string | null, action: 'accept' | 'decline' | 'block')
  : Promise<boolean> {
  const { data, error } = await m.supabase.rpc('svc_rider_invite_respond', {
    p_invite_id: inviteId, p_code_hash: code ? hashInviteCode(code) : null, p_phone: m.from, p_channel_id: m.channel!.id,
    p_context_message_id: inviteId ? m.tappedMessageId : null, p_web_session_id: null, p_action: action,
    p_phone_hash: hashRiderPhone(m.from),
  });
  if (error) throw new Error('invite answer failed');
  const r = (data ?? {}) as { reply?: string; business_id?: string };
  if (r.reply === 'invalid') return invalidTap(m);
  if (r.reply === 'invite_expired' || !r.business_id) {
    await platformReply(m, RIDER_WA.inviteExpired);
    return true;
  }
  const shop = await loadShop(m.supabase, r.business_id);
  const name = shop?.name ?? 'the shop';
  if (r.reply === 'joined' || r.reply === 'already_rider') {
    await shopReply(m, r.business_id, RIDER_WA.joined(name), [name], [{ id: SHIFT_IDS.on, title: RIDER_WA.buttons.onDuty }]);
  } else if (r.reply === 'declined') {
    await shopReply(m, r.business_id, RIDER_WA.declined(name), [name]);
  } else if (r.reply === 'invites_blocked') {
    await platformReply(m, RIDER_WA.invitesBlocked);
  }
  return true;
}

// ── Typed messages ────────────────────────────────────────────────────────────────────────────────────

async function handleTyped(m: RiderInbound, text: string): Promise<boolean> {
  const join = RIDER_JOIN_CODE.exec(text);
  if (join) return inviteAnswer(m, null, join[1].toLowerCase(), 'accept');
  const login = RIDER_LOGIN_CODE.exec(text);
  if (login) return riderLogin(m, login[1]);
  if (ADD_RIDER.test(text)) return ownerStart(m);
  if (await ownerDraftAnswer(m, text)) return true;
  if (DELIVERY_CODE.test(text)) return deliveryCode(m, text);
  if (ON_DUTY.test(text)) return onDuty(m, false);
  if (MAX_JOBS.test(text)) return riderJobsWord(m, 'max');
  if (MY_JOBS.test(text)) return riderJobsWord(m, 'mine');
  if (OFF_DUTY.test(text)) return offDuty(m, false);
  const leave = LEAVE.exec(text);
  if (leave) return leaveStart(m, leave[1]?.trim() ?? null);
  if (ESCAPE.test(text)) await escapeWithJob(m);
  return false;
}

async function linksHere(m: RiderInbound): Promise<RiderLink[] | 'error'> {
  const links = await riderLinks(m.supabase, m.from, m.channel!.id);
  return links === 'error' ? 'error' : linksHereOf(links);
}

async function linkHere(m: RiderInbound, businessId: string): Promise<RiderLink | null> {
  const links = await linksHere(m);
  return links === 'error' ? null : links.find(l => l.businessId === businessId) ?? null;
}

/** F9–F13: On duty for every Active shop whose messages go out on this number. */
async function onDuty(m: RiderInbound, fromButton: boolean): Promise<boolean> {
  const all = await riderLinks(m.supabase, m.from, m.channel!.id);
  if (all === 'error') return false;
  const { activeHere, activeElsewhere, invitedHere, leftHere } = onDutyGroups(all);

  if (!activeHere.length) {
    if (invitedHere.length) return invitedOnly(m, invitedHere);
    if (leftHere.length) {
      const l = leftHere[0];
      await replyOnChannel(m, l.businessId, RIDER_WA.leftShop(l.shopName, shopLink(l.botCode, l.businessId)));
      return true;
    }
    if (activeElsewhere.length) {
      await platformReply(m, activeElsewhere.map(l => RIDER_WA.ownNumber(l.shopName, shopLink(l.botCode, l.businessId))).join('\n\n'));
      return true;
    }
    return fromButton ? invalidTap(m) : false; // F13: not a rider here → normal bot
  }
  const { data, error } = await m.supabase.rpc('svc_rider_clock_in', { p_phone: m.from, p_channel_id: m.channel!.id,
    p_business_ids: activeHere.map(l => l.businessId) });
  if (error) throw new Error('clock in failed');
  const on = new Set(((data as { on?: string[] } | null)?.on ?? []));
  const onShops = activeHere.filter(l => on.has(l.businessId));
  if (!onShops.length) return fromButton ? invalidTap(m) : false;
  const extra = activeElsewhere.map(l => RIDER_WA.otherNumber(l.shopName, shopLink(l.botCode, l.businessId)));
  if (m.channel!.channel_type !== 'shared' && onShops.length === 1) {
    const s = onShops[0];
    await shopReply(m, s.businessId, RIDER_WA.onDutyOne(s.shopName), [s.shopName], [{ id: SHIFT_IDS.off, title: RIDER_WA.buttons.offDuty }]);
  } else {
    // F6/Q8: the Max jobs hint, on Waaiio's shared number only (F32).
    const hint = m.channel!.channel_type === 'shared' ? [RIDER_WA.maxJobsHint] : [];
    const body = [RIDER_WA.onDutyMany(onShops.map(s => s.shopName)), ...hint, ...extra].join('\n\n');
    await platformReply(m, body, [{ id: SHIFT_IDS.off, title: RIDER_WA.buttons.offDuty }, { id: SHIFT_IDS.switchOff, title: RIDER_WA.buttons.switchOff }]);
  }
  await drainSoon(m);
  return true;
}

/** F13: only Invited links here → S-W45b with the pending invite(s). */
async function invitedOnly(m: RiderInbound, invited: RiderLink[]): Promise<boolean> {
  for (const l of invited.slice(0, 3)) {
    const { data } = await m.supabase.from('rider_invites').select('id').eq('business_id', l.businessId).eq('staff_id', l.staffId)
      .is('used_at', null).gt('expires_at', new Date().toISOString()).order('created_at', { ascending: false }).limit(1).maybeSingle();
    const inviteId = (data as { id?: string } | null)?.id;
    if (!inviteId) continue;
    m.sender.bindBusiness?.(l.businessId);
    const t = await riderLocalizer(m.supabase, m.from, l.businessId);
    const sent = await m.sender.sendButtons({ to: m.from, body: await t(RIDER_WA.invitedOnly(l.shopName), [l.shopName]), messageCategory: 'service',
      buttons: [{ id: inviteButton(inviteId, 'accept'), title: await t(RIDER_WA.buttons.accept) },
        { id: inviteButton(inviteId, 'decline'), title: await t(RIDER_WA.buttons.noThanks) }] });
    // The tap must answer this message (svc_rider_invite_respond checks the context id).
    if (sent?.messageId) await m.supabase.rpc('svc_rider_invite_sent', { p_invite_id: inviteId, p_meta_message_id: sent.messageId, p_failed: false });
  }
  return true;
}

/** F14: off duty for every shop on this number; a live job stays theirs (S-W17b). */
async function offDuty(m: RiderInbound, fromButton: boolean): Promise<boolean> {
  const links = await linksHere(m);
  if (links === 'error') return false;
  if (!links.length) return fromButton ? invalidTap(m) : false;
  const { data, error } = await m.supabase.rpc('svc_rider_clock_out', { p_phone: m.from, p_channel_id: m.channel!.id, p_business_id: null });
  if (error) throw new Error('clock out failed');
  const off = new Set(((data as { off?: string[] } | null)?.off ?? []));
  const names = links.filter(l => off.has(l.businessId)).map(l => l.shopName);
  const parts = [RIDER_WA.offDuty(names.length ? names : links.filter(l => l.riderStatus === 'active').map(l => l.shopName))];
  let shopId: string | null = links.length === 1 ? links[0].businessId : null;
  if (((data as { live_jobs?: string[] | null } | null)?.live_jobs ?? []).length) {
    // F18: every live job. On a shop's own number only that shop's (F32); with none, S-W17 alone.
    const own = m.channel!.channel_type !== 'shared';
    const live = await liveJobs(m, own ? links.map(l => l.businessId) : null);
    if (live.length) {
      parts.push(live.length === 1 ? RIDER_WA.keepJob(live[0].ref) : RIDER_WA.keepJobs(live.map(j => j.ref)));
      // S-W17b names the live jobs: from their own shop only, otherwise as Waaiio (F64).
      if (live.some(j => j.businessId !== shopId)) shopId = null;
    }
  }
  await replyOnChannel(m, shopId, parts.join('\n\n'));
  return true;
}

/** F58: Leave, or "Leave {shop}". */
async function leaveStart(m: RiderInbound, shopName: string | null): Promise<boolean> {
  const links = await linksHere(m);
  if (links === 'error') return false;
  // "Leave <words>" that names no shop here is ordinary chat (e.g. "leave it at the gate"): the bot answers it.
  if (!leaveClaimed(links, shopName)) return false;
  const named = shopName ? links.filter(l => l.shopName.toLowerCase() === shopName.toLowerCase()) : [];
  const target = named.length === 1 ? named[0] : links.length === 1 ? links[0] : null;
  if (target) {
    await replyOnChannel(m, target.businessId, RIDER_WA.leaveAsk(target.shopName),
      [{ id: leaveYes(target.businessId), title: RIDER_WA.buttons.yesLeave }, { id: SHIFT_IDS.leaveNo, title: RIDER_WA.buttons.no }]);
    return true;
  }
  await platformList(m, RIDER_WA.leaveList, links.map(l => ({ title: l.shopName, postbackText: leaveShop(l.businessId) })));
  return true;
}

/** F38: an escape word never changes a job; the rider holding one is told how to give it back, then the bot runs. */
async function escapeWithJob(m: RiderInbound): Promise<void> {
  // F18: one S-W17c line per live job of the shops on this number (on an own number, that shop only: F32).
  const links = await linksHere(m);
  if (links === 'error' || !links.length) return;
  const jobs = await liveJobs(m, links.map(l => l.businessId));
  if (!jobs.length) return;
  const names = new Map(links.map(l => [l.businessId, l.shopName]));
  const lines = jobs.map(j => RIDER_WA.giveBack(j.ref, names.get(j.businessId) ?? 'the shop'));
  const protect = jobs.flatMap(j => [j.ref, names.get(j.businessId) ?? '']).filter(Boolean);
  // From the jobs' own shop when they are all one shop's; otherwise as Waaiio (F64).
  if (new Set(jobs.map(j => j.businessId)).size === 1) await shopReply(m, jobs[0].businessId, lines.join('\n'), protect);
  else await platformReply(m, lines.join('\n'));
}

// ── Max jobs / My jobs (F2, F5, F19-F23, §2.8; M613) ──────────────────────────────────────────────────

/**
 * Typed "Max jobs" or "My jobs". Claimed as On duty is (F5); a number with no active link here gets the reply
 * On duty gives it. On Waaiio's shared number any number with an active link anywhere is answered in full. On a
 * shop's own number: Max jobs → S-MJ6b only; My jobs → that shop's jobs, then S-MJ6 (F29, F30).
 */
async function riderJobsWord(m: RiderInbound, word: 'max' | 'mine'): Promise<boolean> {
  const all = await riderLinks(m.supabase, m.from, m.channel!.id);
  if (all === 'error') return false;
  const shared = m.channel!.channel_type === 'shared';
  const { activeHere } = onDutyGroups(all);
  if (shared ? !hasActiveLink(all) : !activeHere.length) return onDuty(m, false);
  if (!shared) {
    const shopId = activeHere.length === 1 ? activeHere[0].businessId : null;
    if (word === 'max') {
      await replyOnChannel(m, shopId, RIDER_WA.maxJobsOnWaaiio);
      return true;
    }
    const jobs = await loadRiderJobs(m.supabase, m.from, activeHere.map(l => l.businessId));
    const any = jobs.live.length + jobs.deliveredToday.length > 0;
    const body = any ? `${myJobsText(jobGroups(jobs))}\n\n${RIDER_WA.myJobsOnWaaiio}` : RIDER_WA.myJobsOnWaaiio;
    if (shopId) await shopReply(m, shopId, body, protectedWords(jobs));
    else await platformReply(m, body);
    return true;
  }
  if (word === 'mine') {
    await platformReply(m, myJobsText(jobGroups(await loadRiderJobs(m.supabase, m.from))));
    return true;
  }
  const { data, error } = await m.supabase.from('riders').select('max_jobs').eq('phone', m.from).maybeSingle();
  if (error) throw new Error('max jobs read failed');
  const now = Number((data as { max_jobs?: number } | null)?.max_jobs ?? 1);
  await platformList(m, RIDER_WA.maxJobsAsk, Array.from({ length: MAX_JOBS_ROWS }, (_, i) => i + 1)
    .map(n => ({ title: RIDER_WA.maxJobsRow(n, n === now), postbackText: maxJobsRow(n) })));
  return true;
}

/** An S-MJ1 row tapped: saved only on Waaiio's shared number with an active link (the database checks both). */
async function maxJobsSave(m: RiderInbound, n: number): Promise<boolean> {
  const { data, error } = await m.supabase.rpc('svc_rider_set_max_jobs', { p_phone: m.from, p_channel_id: m.channel!.id,
    p_web_session_id: null, p_max: n });
  if (error) throw new Error('max jobs save failed');
  const r = (data ?? {}) as { reply?: string; max_jobs?: number };
  if (r.reply !== 'saved') return invalidTap(m);
  await platformReply(m, RIDER_WA.maxJobsSaved(Number(r.max_jobs ?? n)));
  return true;
}

/** F44/F45: four digits from the rider of a job waiting for its code. A card PIN step always wins. */
async function deliveryCode(m: RiderInbound, code: string): Promise<boolean> {
  const job = await awaitingCodeJob(m.supabase, m.from);
  if (!job) return false;
  // F15: no job id from WhatsApp: the database checks the code only against the job last tapped Delivered on, on
  // this number; otherwise tap_delivered (S-MJ7) or not_awaiting. The code is never guessed (S4).
  const { data, error } = await m.supabase.rpc('svc_dispatch_delivery_code', { p_phone: m.from, p_channel_id: m.channel!.id,
    p_web_session_id: null, p_code: code, p_job_id: null });
  if (error) throw new Error('delivery code failed');
  const r = (data ?? {}) as { reply?: string; tries_left?: number; business_id?: string; job_id?: string };
  if (r.reply === 'not_awaiting') return false;
  // Every reply is about a job on this number, sent from that job's shop (F33).
  const biz = r.business_id ?? job.business_id;
  const shop = await loadShop(m.supabase, biz);
  const ref = r.reply === 'tap_delivered' ? '' : await jobRef(m.supabase, r.job_id);
  switch (r.reply) {
    case 'tap_delivered': await shopReply(m, biz, RIDER_WA.tapDelivered); break;
    case 'code_wrong': await shopReply(m, biz, RIDER_WA.codeWrong(ref, Number(r.tries_left ?? 0)), [ref]); break;
    case 'code_locked': await shopReply(m, biz, RIDER_WA.codeLocked(ref, shop?.name ?? 'the shop'), [ref, shop?.name ?? '']); break;
    case 'code_time_up': await shopReply(m, biz, RIDER_WA.codeTimeUp(ref), [ref]); break;
    case 'too_late': await shopReply(m, biz, RIDER_WA.tooLate); break;
    case 'invalid': return invalidTap(m);
    default: break; // delivered: S-W15 comes from the outbox
  }
  await drainSoon(m);
  return true;
}

async function awaitingCardPin(db: SupabaseClient, phone: string): Promise<boolean> {
  const { data, error } = await db.from('bot_sessions').select('current_step, session_data')
    .eq('whatsapp_number', phone).eq('is_active', true).limit(20);
  if (error) return true; // on doubt the PIN step wins and the job is unchanged
  return ((data || []) as Array<{ current_step: string | null; session_data: Record<string, unknown> | null }>)
    .some(s => isAwaitingCardPin(s));
}

// ── ADD RIDER (owner) ─────────────────────────────────────────────────────────────────────────────────

interface OwnerShops { ownerId: string; shops: Array<{ id: string; name: string }> }

/** F48: the owner by confirmed sign-in phone, and their eligible shops whose messages go out on this number. */
async function ownerShops(m: RiderInbound): Promise<OwnerShops | null> {
  const { data: who } = await m.supabase.rpc('svc_rider_add_owner_shops', { p_phone: m.from, p_business_ids: [] });
  const ownerId = (who as { owner_user_id?: string } | null)?.owner_user_id;
  if (!ownerId) return null;
  const { data: owned, error } = await m.supabase.from('businesses').select('id').eq('owner_id', ownerId).limit(50);
  if (error) return null;
  const resolver = new ChannelResolver(m.supabase);
  const here: string[] = [];
  for (const { id } of (owned || []) as Array<{ id: string }>) {
    const resolved = await resolver.resolveByBusinessId(id);
    if (resolved?.channel?.id === m.channel!.id) here.push(id);
  }
  if (!here.length) return { ownerId, shops: [] };
  const { data: ok } = await m.supabase.rpc('svc_rider_add_owner_shops', { p_phone: m.from, p_business_ids: here });
  return { ownerId, shops: ((ok as { shops?: Array<{ id: string; name: string }> } | null)?.shops ?? []) };
}

async function ownerStart(m: RiderInbound): Promise<boolean> {
  const owner = await ownerShops(m);
  if (!owner || !owner.shops.length) return false; // anyone else: the normal bot
  const single = owner.shops.length === 1 ? owner.shops[0].id : null;
  const { data } = await m.supabase.rpc('svc_rider_add_draft', { p_owner_user_id: owner.ownerId, p_channel_id: m.channel!.id,
    p_action: 'start', p_business_id: single, p_text: null, p_code_hash: null, p_phone_hash: null });
  const reply = (data as { reply?: string } | null)?.reply;
  if (reply === 'owner_daily_limit') await replyOnChannel(m, single, OWNER_WA.dailyLimit);
  else if (reply === 'pick_shop') await platformList(m, OWNER_WA.pickShop, owner.shops.map(s => ({ title: s.name, postbackText: ownerPickShop(s.id) })));
  else if (reply === 'ask_name') await replyOnChannel(m, single, OWNER_WA.askName);
  else return false;
  return true;
}

async function ownerTap(m: RiderInbound, tap: ParsedTap): Promise<boolean> {
  if (tap.kind === 'owner_more') return ownerStart(m);
  const owner = await ownerShops(m);
  if (!owner || !owner.shops.length) return invalidTap(m);
  if (tap.kind === 'owner_done') {
    await replyOnChannel(m, owner.shops.length === 1 ? owner.shops[0].id : null, OWNER_WA.done(`${canonicalPublicOrigin()}/dashboard/riders`));
    return true;
  }
  if (tap.kind !== 'owner_pick' || !owner.shops.some(s => s.id === tap.businessId)) return invalidTap(m);
  const { data } = await m.supabase.rpc('svc_rider_add_draft', { p_owner_user_id: owner.ownerId, p_channel_id: m.channel!.id,
    p_action: 'pick', p_business_id: tap.businessId, p_text: null, p_code_hash: null, p_phone_hash: null });
  if ((data as { reply?: string } | null)?.reply !== 'ask_name') return invalidTap(m);
  await platformReply(m, OWNER_WA.askName);
  return true;
}

/** F48: an answer inside a live draft on this number. No draft on this number → not ours (one cheap read). */
async function ownerDraftAnswer(m: RiderInbound, text: string): Promise<boolean> {
  const { data: drafts, error } = await m.supabase.from('rider_add_drafts').select('owner_user_id, business_id')
    .eq('channel_id', m.channel!.id).gt('expires_at', new Date().toISOString()).limit(50);
  if (error || !drafts?.length) return false;
  const { data: who } = await m.supabase.rpc('svc_rider_add_owner_shops', { p_phone: m.from, p_business_ids: [] });
  const ownerId = (who as { owner_user_id?: string } | null)?.owner_user_id;
  const draft = (drafts as Array<{ owner_user_id: string; business_id: string | null }>).find(d => d.owner_user_id === ownerId);
  if (!ownerId || !draft) return false;
  const shopId = draft.business_id;
  if (ESCAPE.test(text)) {
    await m.supabase.rpc('svc_rider_add_draft', { p_owner_user_id: ownerId, p_channel_id: m.channel!.id, p_action: 'cancel',
      p_business_id: null, p_text: null, p_code_hash: null, p_phone_hash: null });
    await replyOnChannel(m, shopId, OWNER_WA.cancelled);
    return true;
  }
  const phone = normaliseRiderPhone(text);
  const code = newInviteCode();
  const { data, error: draftErr } = await m.supabase.rpc('svc_rider_add_draft', { p_owner_user_id: ownerId, p_channel_id: m.channel!.id,
    p_action: 'answer', p_business_id: null, p_text: text, p_code_hash: hashInviteCode(code),
    p_phone_hash: hashRiderPhone(phone ?? text.replace(/\D/g, '')) });
  if (draftErr) throw new Error('draft answer failed');
  const r = (data ?? {}) as { reply?: string; name?: string; phone?: string; business_id?: string };
  switch (r.reply) {
    case 'no_draft': return false;
    case 'ask_name': await replyOnChannel(m, shopId, OWNER_WA.askName); break;
    case 'ask_phone': await replyOnChannel(m, shopId, OWNER_WA.askPhone(r.name ?? '')); break;
    case 'invalid_phone': await replyOnChannel(m, shopId, OWNER_WA.invalidPhone); break;
    case 'duplicate': await replyOnChannel(m, shopId, OWNER_WA.duplicate(r.phone ? `+${r.phone}` : '')); break;
    case 'owner_daily_limit': case 'daily_limit': await replyOnChannel(m, shopId, OWNER_WA.dailyLimit); break;
    case 'added': {
      const biz = r.business_id ?? shopId;
      const shop = biz ? await loadShop(m.supabase, biz) : null;
      const body = OWNER_WA.added(r.name ?? '', riderInviteLink(biz ?? '', code, shop?.botCode));
      const buttons = [{ id: OWNER_IDS.addAnother, title: OWNER_WA.buttons.addAnother }, { id: OWNER_IDS.done, title: OWNER_WA.buttons.done }];
      const footer = getPoweredByInteractiveFooter(shop?.tier, shop?.isWhitelabel);
      if (m.channel!.channel_type !== 'shared' && biz) await shopReply(m, biz, body, [], buttons, footer);
      else { m.sender.enterPlatformDiscovery?.(); await m.sender.sendPlatformButtons?.({ to: m.from, body, buttons, footer }); }
      await drainSoon(m); // the invite template
      break;
    }
    default: await replyOnChannel(m, shopId, OWNER_WA.cancelled); break;
  }
  return true;
}

// ── STOP (F17, Q20) ───────────────────────────────────────────────────────────────────────────────────

/**
 * Runs after the existing STOP flow has replied. On a shop's own number the rider's link to that shop
 * becomes Left. On a shared number the rider goes off duty for every shop there and gets S-W52 to choose
 * which shops to stop (no answer = still a rider, off duty). Never throws.
 */
export async function riderAfterStop(m: Omit<RiderInbound, 'text' | 'messageType' | 'tappedMessageId'>): Promise<void> {
  if (!m.channel?.id) return;
  try {
    if (!(await switchOn(m.supabase))) return;
    const all = await riderLinks(m.supabase, m.from, m.channel.id);
    if (all === 'error') return;
    const here = all.filter(l => l.onThisChannel && ['invited', 'active', 'paused'].includes(l.riderStatus));
    if (!here.length) return;
    const full: RiderInbound = { ...m, text: '', messageType: 'text', tappedMessageId: null };
    if (m.channel.channel_type !== 'shared') {
      for (const l of here) {
        await m.supabase.rpc('svc_rider_leave', { p_phone: m.from, p_business_id: l.businessId, p_via: 'stop',
          p_phone_hash: hashRiderPhone(m.from), p_channel_id: m.channel.id });
      }
      await drainSoon(full);
      return;
    }
    await m.supabase.rpc('svc_rider_clock_out', { p_phone: m.from, p_channel_id: m.channel.id, p_business_id: null });
    await platformList(full, RIDER_WA.stopList, [
      ...here.slice(0, 9).map(l => ({ title: l.shopName, postbackText: stopShop(l.businessId) })),
      { title: RIDER_WA.stopAll, postbackText: stopShop('all') },
    ]);
  } catch (err) {
    logger.withContext({ op: 'rider_dispatch.after_stop', rider: maskPhone(m.from), ...safeLogErrorContext(err) })
      .error('[RIDER-DISPATCH] Rider STOP step failed');
  }
}
