import type { SupabaseClient } from '@supabase/supabase-js';
import { CARD_PIN_STEPS } from '@/lib/payments/abandoned-card-step';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';

/** Reply button ids on the shared number: set the PIN in the shop's chat, or go back to the open chat. */
export const CARD_PIN_SET_PREFIX = 'cardpin_set:';
export const CARD_PIN_BACK_PREFIX = 'cardpin_back:';

/** What the chat log keeps instead of a message typed while a card PIN is expected. */
export const CARD_PIN_LOG_MASK = '[hidden]';

/**
 * True when this chat is waiting for the customer's saved-card Waaiio PIN: one of the
 * card PIN steps (create, confirm or replace), or a payment step asking the PIN of a
 * saved card. The next message then belongs to that step alone: no other routing, rule,
 * understanding or log may read it.
 */
export function isAwaitingCardPin(session: {
  current_step?: string | null;
  session_data?: Record<string, unknown> | null;
} | null | undefined): boolean {
  if (!session) return false;
  if (typeof session.current_step === 'string' && CARD_PIN_STEPS.includes(session.current_step)) return true;
  return session.session_data?._awaiting_card_pin === true;
}

/**
 * A phone this shop blocked (the table, plus the legacy metadata list). A read error
 * counts as blocked: nothing is opened or sent for the shop on a doubt.
 */
export async function isPhoneBlockedByShop(
  db: SupabaseClient,
  from: string,
  shop: { id: string; metadata?: unknown },
): Promise<boolean> {
  const safeFrom = sanitizeFilterValue(from);
  const { count, error } = await db
    .from('blocked_phones')
    .select('id', { count: 'exact', head: true })
    .eq('business_id', shop.id)
    .or(`phone.eq.${safeFrom},phone.eq.+${safeFrom}`);
  if (error) return true;
  if ((count || 0) > 0) return true;
  // Legacy fallback: check metadata.blocked_phones for businesses not yet migrated
  const meta = (shop.metadata || {}) as Record<string, unknown>;
  const legacyBlocked = Array.isArray(meta.blocked_phones) ? meta.blocked_phones as string[] : [];
  return legacyBlocked.includes(from) || legacyBlocked.includes('+' + from);
}

/**
 * True when the shop's card PIN chat must not be opened for this customer on the shared
 * number: the shop blocked them, its messaging is suspended, or it cannot be read.
 */
export async function cardPinChatRefused(db: SupabaseClient, from: string, businessId: string): Promise<boolean> {
  const { data: shop, error } = await db.from('businesses')
    .select('id, metadata, messaging_suspended').eq('id', businessId).maybeSingle();
  if (error || !shop || shop.messaging_suspended === true) return true;
  return isPhoneBlockedByShop(db, from, shop);
}
