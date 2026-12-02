/**
 * Shared number: a saved-card PIN question for one shop, while the customer's chat there is
 * another shop's, or no shop's (Owner decision 2026-12-01).
 *
 * - Four digits sent then get Waaiio's reply and are not kept or logged. The reply offers
 *   the shop's PIN chat (and, with a chat open, that chat).
 * - "Set my PIN for <shop>" opens the shop's PIN chat (made again if it ran out) and asks.
 * - "Message <shop>" leaves the open chat as it is and sets the PIN question aside, so the
 *   message sent again reaches that chat. The question can still be answered by its button.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { CARD_PIN_STEPS, isUnexpiredSession } from '@/lib/payments/abandoned-card-step';
import { CARD_PIN_BACK_PREFIX, CARD_PIN_SET_PREFIX, isAwaitingCardPin } from '../card-pin-guard';
import { truncTitle } from '../utils/truncate';

/** How long an unanswered card PIN question still claims four digits sent on the shared number. */
export const CARD_PIN_QUESTION_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface PendingCardPin {
  id: string;
  whatsapp_number: string;
  business_id: string;
  current_step: string;
  session_data: Record<string, unknown>;
  expires_at: string | null;
  version: number | null;
}

type Buttons = Array<{ id: string; title: string }>;

export interface CardPinChatContext {
  db: SupabaseClient;
  from: string;
  text: string;
  messageType: string;
  /** The shared number's channel and the customer's conversation version there. */
  channelId: string;
  conversationVersion: number;
  /** The chat open on the shared number, if any. */
  session: { id: string; business_id: string | null; current_step: string; session_data: Record<string, unknown> } | null;
  sendPlatformButtons: (to: string, body: string, buttons: Buttons) => Promise<void>;
  sendPlatformText: (to: string, text: string) => Promise<void>;
  /** Sends as the shop, once it is bound. */
  bindBusiness: (businessId: string) => void;
  sendShopText: (to: string, text: string) => Promise<void>;
  sendShopButtons: (msg: { to: string; body: string; buttons: Buttons }) => Promise<unknown>;
  /** The shop has its own number now: answers as the moved-shop rule does. */
  answerIfShopMoved: (businessId: string) => Promise<boolean>;
  /** The shop blocked this customer (or could not be read): nothing is opened. */
  blockedByShop: (businessId: string) => Promise<boolean>;
}

const isFourDigits = (text: string) => /^\d{4}$/.test(text.trim());

/**
 * The newest unanswered card PIN question for this customer on this number in the last
 * 24 hours, at a shop other than `otherThan`. A question whose PIN chat ran out still
 * counts (session clean-up keeps it for 24 hours); a PIN chat that was ended (by the
 * customer, a cancel, an admin or a block) does not. Throws when it cannot be read: the caller
 * then keeps the digits away from every handler.
 */
export async function findPendingCardPin(
  db: SupabaseClient, from: string, channelId: string,
  opts: { otherThan?: string | null; sessionId?: string } = {},
): Promise<PendingCardPin | null> {
  const digits = from.replace(/\D/g, '');
  let query = db.from('bot_sessions')
    .select('id, whatsapp_number, business_id, current_step, session_data, expires_at, version')
    .in('whatsapp_number', [digits, `+${digits}`])
    .eq('is_active', true)
    .in('current_step', CARD_PIN_STEPS)
    .not('business_id', 'is', null)
    .gte('updated_at', new Date(Date.now() - CARD_PIN_QUESTION_WINDOW_MS).toISOString());
  if (opts.sessionId) query = query.eq('id', opts.sessionId);
  const { data, error } = await query.order('updated_at', { ascending: false }).limit(10);
  if (error) throw new Error(`pending_card_pin_lookup:${error.code ?? 'unknown'}`);
  return ((data || []) as PendingCardPin[]).find(row => {
    if (opts.otherThan && row.business_id === opts.otherThan) return false;
    if (!opts.sessionId && row.session_data?._pin_set_aside === true) return false;
    const asked = row.session_data?._inbound_channel_id;
    return typeof asked !== 'string' || !asked || asked === channelId;
  }) ?? null;
}

async function shopNames(db: SupabaseClient, ids: string[]): Promise<Map<string, string>> {
  const { data } = await db.from('businesses').select('id, name').in('id', ids);
  return new Map(((data || []) as Array<{ id: string; name: string }>).map(b => [b.id, b.name]));
}

/** Translated like the other saved-card texts: the shop's language for this customer, names kept. */
async function translator(db: SupabaseClient, from: string, businessId: string, keep: string[]) {
  try {
    const { resolveProactiveLocalization } = await import('@/lib/payments/proactive-localization');
    const l10n = await resolveProactiveLocalization(db, from, businessId);
    if (l10n.language !== 'en') return (text: string) => l10n.translate(text, keep);
  } catch { /* English */ }
  return async (text: string) => text;
}

/** Returns true when the message was handled here and nothing else may see it. */
export async function handleCardPinChat(ctx: CardPinChatContext): Promise<boolean> {
  const text = ctx.text.trim();
  if (text.startsWith(CARD_PIN_SET_PREFIX)) {
    await setMyPin(ctx, text.slice(CARD_PIN_SET_PREFIX.length));
    return true;
  }
  if (text.startsWith(CARD_PIN_BACK_PREFIX)) {
    await setPinQuestionAside(ctx, text.slice(CARD_PIN_BACK_PREFIX.length));
    return true;
  }

  if (!isFourDigits(text) || ctx.messageType === 'button' || ctx.messageType === 'list') return false;
  // The open chat asked for this PIN itself: it is that chat's.
  if (isAwaitingCardPin(ctx.session)) return false;

  const openShop = ctx.session?.business_id || null;
  let pending: PendingCardPin | null;
  try {
    pending = await findPendingCardPin(ctx.db, ctx.from, ctx.channelId, { otherThan: openShop });
  } catch (err) {
    logger.warn('[CARD-PIN] Pending PIN question could not be read — message held', { err });
    await ctx.sendPlatformText(ctx.from, 'Something went wrong. Please try again.');
    return true;
  }
  if (!pending) return false;

  const names = await shopNames(ctx.db, [pending.business_id, ...(openShop ? [openShop] : [])]);
  const b = names.get(pending.business_id) || 'this business';
  const setId = `${CARD_PIN_SET_PREFIX}${pending.id}`;
  if (openShop) {
    const a = names.get(openShop) || 'this business';
    const t = await translator(ctx.db, ctx.from, pending.business_id, [a, b]);
    await ctx.sendPlatformButtons(ctx.from,
      await t(`It looks like you sent your card PIN while chatting with ${a}. We did not keep it. Tap below to set your PIN for ${b}, or send your message to ${a} again.`),
      [
        { id: setId, title: truncTitle(await t(`Set my PIN for ${b}`)) },
        { id: `${CARD_PIN_BACK_PREFIX}${pending.id}`, title: truncTitle(await t(`Message ${a}`)) },
      ]);
  } else {
    const t = await translator(ctx.db, ctx.from, pending.business_id, [b]);
    await ctx.sendPlatformButtons(ctx.from,
      await t(`It looks like you sent your card PIN. We did not keep it. Tap below to set your PIN for ${b}.`),
      [{ id: setId, title: truncTitle(await t(`Set my PIN for ${b}`)) }]);
  }
  return true;
}

/**
 * "Message <shop>": nothing is sent; the open chat stays as it is. The PIN question no longer
 * claims four digits, so the message the customer sends again reaches the open chat.
 */
async function setPinQuestionAside(ctx: CardPinChatContext, sessionId: string): Promise<void> {
  let pending: PendingCardPin | null = null;
  try {
    pending = /^[0-9a-f-]{36}$/i.test(sessionId)
      ? await findPendingCardPin(ctx.db, ctx.from, ctx.channelId, { sessionId })
      : null;
  } catch (err) {
    logger.warn('[CARD-PIN] Message-shop tap lookup failed', { err });
  }
  if (!pending || pending.session_data?._pin_set_aside === true) return;
  const { data, error } = await ctx.db.rpc('update_session_cas', {
    p_session_id: pending.id, p_expected_version: pending.version ?? 0,
    p_current_step: pending.current_step, p_session_data: { ...pending.session_data, _pin_set_aside: true },
  });
  if (error || !data?.success) logger.warn('[CARD-PIN] PIN question could not be set aside', { reason: data?.reason });
}

/** "Set my PIN for <shop>": the shop's PIN chat becomes the chat here, then the question is asked. */
async function setMyPin(ctx: CardPinChatContext, sessionId: string): Promise<void> {
  let pending: PendingCardPin | null = null;
  try {
    pending = /^[0-9a-f-]{36}$/i.test(sessionId)
      ? await findPendingCardPin(ctx.db, ctx.from, ctx.channelId, { sessionId })
      : null;
  } catch (err) {
    logger.warn('[CARD-PIN] Set-PIN tap lookup failed', { err });
  }
  if (!pending) {
    await ctx.sendPlatformText(ctx.from, 'This offer is no longer available. Type *save card* to try again.');
    return;
  }
  const businessId = pending.business_id;
  if (await ctx.blockedByShop(businessId)) return;
  if (await ctx.answerIfShopMoved(businessId)) return;

  // The PIN chat ran out, or was made under another form of the number or without this
  // number's channel: make it again, unchanged otherwise.
  const digits = ctx.from.replace(/\D/g, '');
  let pinSessionId = pending.id;
  const { _pin_set_aside: setAside, ...pinData } = pending.session_data || {};
  if (!isUnexpiredSession(pending) || pending.whatsapp_number !== digits || setAside
    || pending.session_data?._inbound_channel_id !== ctx.channelId) {
    const { data: established, error } = await ctx.db.rpc('establish_saved_card_session', {
      p_canon_phone: `+${digits}`,
      p_business_id: businessId,
      p_current_step: pending.current_step === 'replace_card_pin' ? 'replace_card_pin' : 'save_card_pin',
      p_session_data: { ...pinData, _inbound_channel_id: ctx.channelId },
    });
    const id = (established as { session_id?: unknown } | null)?.session_id;
    if (error || typeof id !== 'string') {
      await ctx.sendPlatformText(ctx.from, 'Could not start card save. Try again.');
      return;
    }
    pinSessionId = id;
  }

  const { data: chosen, error: chooseError } = await ctx.db.rpc('select_shared_conversation', {
    p_phone: digits, p_channel_id: ctx.channelId, p_session_id: pinSessionId, p_expected_version: ctx.conversationVersion,
  });
  if (chooseError || chosen !== true) {
    await ctx.sendPlatformText(ctx.from, 'Could not start card save. Try again.');
    return;
  }

  ctx.bindBusiness(businessId);
  const { askSavedCardPin } = await import('@/lib/payments/saved-card-offer');
  const asked = await askSavedCardPin(ctx.db, pending, ctx.from, ctx.sendShopText, ctx.sendShopButtons);
  if (!asked) await ctx.sendShopText(ctx.from, 'Something went wrong. Please type *save card* again.');
}
