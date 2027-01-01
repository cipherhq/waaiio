import { repeatSessionData } from '../flows/shared/navigation';
import { hasAvailabilityLimit, isAvailableOn, type LocalDay } from '@/lib/products/availability';
import { businessToday } from '@/lib/products/availability-today';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import type { FlowExecutor } from '../flows/executor';
import { logger } from '@/lib/logger';
import { getEnabledCapabilities } from '@/lib/capabilities/service';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import type { BotSession, BusinessRecord } from '../bot-types';
import { handleMyOrders, handleOrderDetail } from './my-orders';
import { handleMyBookings } from './my-bookings';
import { handleTransactionDocument } from './transaction-docs';
import { handleSaveCard, handleRemoveCard } from './saved-cards';
import { routeToMyAccountMenu } from './my-account-menu';
import { rotateMerchantAccountSession, type AccountChannelScope } from './account-session-rotation';

// ── Intent detection regex functions ────────────────────────

export function isOrdersQuery(text: string): boolean {
  return /^my\s+orders?$/i.test(text)
    || /^(check|view|show|list|see)\s+(my\s+)?orders?$/i.test(text)
    || /^(order\s+status|track\s+(my\s+)?order|where'?s?\s+(is\s+)?(my\s+)?order|delivery\s+status|order\s+history)$/i.test(text)
    || /^track\s+my\s+order$/i.test(text)
    || /^where\s+is\s+my\s+(order|delivery|package)$/i.test(text);
}

export function isReferenceCodeMatch(text: string): RegExpMatchArray | null {
  return text.match(/^([A-Z]{2,}-[A-Z]?\d{3,})$/i);
}

export function isBookingsQuery(text: string): boolean {
  return text === 'my_bookings'
    || /^(my\s+)?(bookings?|reservations?|appointments?|appts?|sessions?|upcoming|schedule)$/i.test(text)
    || /^(check|view|show|list|see)\s+(my\s+)?(bookings?|reservations?|appointments?|appts?|schedule)$/i.test(text);
}

export function isRescheduleQuery(text: string): boolean {
  return /^(reschedule|change\s+(my\s+)?(time|date|appointment|booking)|move\s+(my\s+)?(appointment|booking))$/i.test(text);
}

export function isLocationQuery(text: string): boolean {
  return /^(where|location|address|directions?|how\s+to\s+get|find\s+you|map)$/i.test(text)
    || /^(where\s+(are|is)\s+(you|the|your))/i.test(text);
}

export function isHistoryQuery(text: string): boolean {
  return /^(my\s+)?(transaction\s*|payment\s*)?history$/i.test(text)
    || /^(show\s+)?(my\s+)?transaction\s*history$/i.test(text)
    || /^(all|past)\s+(transactions?|payments?)$/i.test(text);
}

export function isReceiptQuery(text: string): boolean {
  return /^(my\s+)?receipt$/i.test(text)
    || /^(last|latest|recent)\s+(receipt|transaction|payment)$/i.test(text)
    || /^send\s+(my\s+)?receipt$/i.test(text);
}

export function isAnnualQuery(text: string): boolean {
  return /annual\s+statement/i.test(text)
    || /yearly\s+summary/i.test(text)
    || /tax\s+receipt/i.test(text)
    || /donation\s+(receipt|summary)/i.test(text)
    || /year[\s-]*end\s+statement/i.test(text)
    || /yearly\s+statement/i.test(text);
}

export function isSubscriptionsQuery(text: string): boolean {
  return /^(my\s+)?subscriptions?$/i.test(text)
    || /^(my\s+)?recurring(\s+payments?)?$/i.test(text)
    || /^(manage|view|show|check)\s+(my\s+)?(subscriptions?|recurring)$/i.test(text);
}

export function isLoyaltyQuery(text: string): boolean {
  return /^(my\s+)?(loyalty|points|rewards?|stars?)$/i.test(text)
    || /^(check|view|show)\s+(my\s+)?(loyalty|points|rewards?|balance)$/i.test(text);
}

export function isInvoiceQuery(text: string): boolean {
  return /^(my\s+)?(invoices?|bills?)$/i.test(text)
    || /^(check|view|show|pay)\s+(my\s+)?(invoices?|bills?)$/i.test(text);
}

export function isGivingQuery(text: string): boolean {
  return /^(my\s+)?(giving|donations?|tithes?|offerings?)(\s+history)?$/i.test(text)
    || /^(check|view|show)\s+(my\s+)?(giving|donations?|tithes?|offerings?)$/i.test(text)
    || /^(giving|donation)\s+history$/i.test(text);
}

export function isContractQuery(text: string): boolean {
  return /^(my\s+)?(contracts?|signatures?|documents?\s+to\s+sign)$/i.test(text)
    || /^(check|view|show)\s+(my\s+)?(contracts?|signatures?)$/i.test(text);
}

export function isQuoteQuery(text: string): boolean {
  return /^(my\s+)?(quotes?|price\s+requests?)$/i.test(text)
    || /^(check|view|show)\s+(my\s+)?(quotes?|price\s+requests?)$/i.test(text);
}

export function isMyAccountQuery(text: string): boolean {
  return /^(my\s+)?account$/i.test(text)
    || /^(manage|my\s+stuff)$/i.test(text);
}

export function isQueueQuery(text: string): boolean {
  return /^(join\s+)?queue$/i.test(text)
    || /^check\s*in$/i.test(text)
    || /^(join|enter)\s+(the\s+)?(queue|line|waiting\s*list)$/i.test(text);
}

export function isSaveCardQuery(text: string): boolean {
  return /^save\s+card$/i.test(text) || /^save\s+my\s+card$/i.test(text);
}

export function isRemoveCardQuery(text: string): boolean {
  return /^remove\s+card$/i.test(text) || /^delete\s+card$/i.test(text) || /^remove\s+my\s+card$/i.test(text);
}

export function isReferralQuery(text: string): boolean {
  return /^refer$/i.test(text)
    || /^(my\s+)?referral(\s+code)?$/i.test(text)
    || /^(refer\s+a\s+friend|invite\s+a?\s*friend)$/i.test(text);
}

function normalizeCommandText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

export function isReorderQuery(text: string): boolean {
  const normalized = normalizeCommandText(text);
  return /^(repeat_last_order|reorder|re-order|same\s+order\s+again|same\s+again|order\s+(the\s+)?same(\s+thing)?|repeat\s+(my\s+)?(last\s+)?order|last\s+order|order\s+am\s+again|abeg\s+(reorder|order\s+am\s+again)|tun\s+(order|ra)\s+.*(se|again)?)$/i.test(normalized);
}

/**
 * Ambiguous "redo the last transaction" is intentionally NOT treated as a
 * reorder. We first ask which safe history domain the customer means so a
 * payment/giving transaction can never be silently repeated.
 */
export function isRepeatLastTransactionQuery(text: string): boolean {
  const normalized = normalizeCommandText(text);
  return /^(redo|repeat|do)\s+(my\s+)?(last|previous|most\s+recent)\s+(transaction|purchase|activity)\s*(again)?$|^tun\s+se\s+(transaction|ohun)\s+to\s+koja$/i.test(normalized);
}

// ── Main handler ────────────────────────────────────────────

interface GlobalQueryParams {
  supabase: SupabaseClient;
  messageSender: MessageSender;
  flowExecutor: FlowExecutor;
  sendText: (to: string, text: string) => Promise<void>;
  from: string;
  session: BotSession | null;
  text: string;
  messageType: string;
  destinationPhone?: string;
  getProfile: () => Promise<{ id: string } | null>;
  handleMessage: (from: string, text: string, messageType: string, destinationPhone?: string, preResolvedBusinessId?: string) => Promise<void>;
  /** Own number: this shop was found by the query itself, on a shared number, and has moved; the customer was answered. */
  shopMoved?: (shop: { id: string; wa_method?: string | null }) => Promise<boolean>;
  /** Typed "save card": the shop whose chat is open (only its payments), and, with none open on a shared number, how to open the shop's PIN chat. */
  saveCard?: { openBusinessId: string | null; chooseChat?: import('@/lib/payments/saved-card-offer').ChooseCardPinChat };
  /** Actual authenticated channel and selection, only for the merchant My Account shortcut. */
  accountChannel?: AccountChannelScope;
}

/**
 * Handle all "my X" global query intents.
 * Returns { handled: true, session } if a query was handled, { handled: false } otherwise.
 * The returned session may be updated (e.g. newly created) for callers that need it.
 */
export async function handleGlobalQuery(params: GlobalQueryParams): Promise<{ handled: boolean; session: BotSession | null }> {
  const { supabase, messageSender, flowExecutor, sendText, from, text, messageType, destinationPhone, getProfile, handleMessage } = params;
  let { session } = params;

  const phoneP = from.startsWith('+') ? from : `+${from}`;
  const phoneN = from.startsWith('+') ? from.slice(1) : from;

  // ── Location query — send business address/location ──
  if (isLocationQuery(text) && session?.business_id) {
    const { data: biz } = await supabase
      .from('businesses')
      .select('name, address, metadata')
      .eq('id', session.business_id)
      .single();
    if (biz?.address) {
      const meta = biz.metadata as Record<string, unknown> | null;
      const lat = meta?.latitude as number | undefined;
      const lng = meta?.longitude as number | undefined;
      if (lat && lng && messageSender.sendLocation) {
        try {
          await messageSender.sendLocation({ to: from, latitude: lat, longitude: lng, name: biz.name, address: biz.address });
        } catch (err) {
          logger.warn('[GLOBAL-QUERIES] Location send failed, falling back to text:', err);
          await sendText(from, `📍 *${biz.name}*\n${biz.address}`);
        }
      } else {
        await sendText(from, `📍 *${biz.name}*\n${biz.address}`);
      }
    } else {
      await sendText(from, 'Sorry, no address is available for this business.');
    }
    return { handled: true, session };
  }

  // ── My Orders / Order Tracking ──
  if (isOrdersQuery(text)) {
    if (session) {
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
    }
    const profile = await getProfile();
    if (!profile?.id) {
      await sendText(from, "We don't have an account for this number yet. Send *Hi* to start over.");
      return { handled: true, session };
    }
    await supabase.from('bot_sessions')
      .delete()
      .eq('whatsapp_number', from)
      .is('business_id', null)
      .eq('is_active', false);
    const { data: newSession } = await supabase.from('bot_sessions').insert({
      whatsapp_number: from, user_id: profile.id, business_id: null,
      current_step: 'my_orders', session_data: {}, is_active: true,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    }).select().single();
    if (!newSession) { await sendText(from, '⚠️ Something went wrong.\n👉 Try again.'); return { handled: true, session }; }
    session = newSession as BotSession;
    const routeToAccount = (s: BotSession, f: string) => routeToMyAccountMenu(supabase, flowExecutor, s, f);
    await handleMyOrders(supabase, messageSender, sendText, routeToAccount, session, from, '');
    return { handled: true, session };
  }

  // ── Reference code lookup (e.g. BW-O1234) ──
  const referenceCodeMatch = isReferenceCodeMatch(text);
  if (referenceCodeMatch && !session?.business_id) {
    const refCode = referenceCodeMatch[1].toUpperCase();
    const profile = await getProfile();
    if (profile?.id) {
      const { data: order } = await supabase
        .from('orders')
        .select('id, reference_code, status, total_amount, created_at, businesses (name, country_code)')
        .eq('reference_code', refCode)
        .eq('user_id', profile.id)
        .maybeSingle();
      if (order) {
        if (session) {
          await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
        }
        await supabase.from('bot_sessions')
          .delete()
          .eq('whatsapp_number', from)
          .is('business_id', null)
          .eq('is_active', false);
        const { data: newSession } = await supabase.from('bot_sessions').insert({
          whatsapp_number: from, user_id: profile.id, business_id: null,
          current_step: 'order_detail', session_data: { selected_order_id: order.id }, is_active: true,
          expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        }).select().single();
        if (newSession) {
          await handleOrderDetail(supabase, messageSender, sendText, newSession as BotSession, from, order.id);
          return { handled: true, session: newSession as BotSession };
        }
      }
      // Try bookings
      const { data: booking } = await supabase
        .from('bookings')
        .select('id')
        .eq('reference_code', refCode)
        .eq('user_id', profile.id)
        .maybeSingle();
      if (booking) {
        if (session) {
          await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
        }
        await supabase.from('bot_sessions')
          .delete()
          .eq('whatsapp_number', from)
          .is('business_id', null)
          .eq('is_active', false);
        const { data: newSession } = await supabase.from('bot_sessions').insert({
          whatsapp_number: from, user_id: profile.id, business_id: null,
          current_step: 'my_bookings', session_data: { selected_booking_id: booking.id }, is_active: true,
          expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        }).select().single();
        if (newSession) {
          session = newSession as BotSession;
          await handleMyBookings(supabase, messageSender, sendText, flowExecutor, session, from, `booking_${booking.id}`);
          return { handled: true, session };
        }
      }
      // Not found — fall through to normal flow (don't interrupt)
    }
  }

  // ── My Bookings / Reschedule ──
  if (isBookingsQuery(text) || isRescheduleQuery(text)) {
    if (session) {
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
    }
    const profile = await getProfile();
    if (!profile?.id) {
      await sendText(from, "We don't have an account for this number yet. Send *Hi* to start over.");
      return { handled: true, session };
    }
    await supabase.from('bot_sessions')
      .delete()
      .eq('whatsapp_number', from)
      .is('business_id', null)
      .eq('is_active', false);
    const { data: newSession } = await supabase.from('bot_sessions').insert({
      whatsapp_number: from, user_id: profile.id, business_id: null,
      current_step: 'my_bookings', session_data: {}, is_active: true,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    }).select().single();
    if (!newSession) { await sendText(from, '⚠️ Something went wrong.\n👉 Try again.'); return { handled: true, session }; }
    session = newSession as BotSession;
    await handleMyBookings(supabase, messageSender, sendText, flowExecutor, session, from, '');
    return { handled: true, session };
  }

  // ── History / Receipt ──
  if (isHistoryQuery(text) || isReceiptQuery(text)) {
    if (session) {
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
    }
    const profile = await getProfile();
    if (!profile?.id) {
      await sendText(from, "We don't have an account for this number yet. Send *Hi* to start over.");
      return { handled: true, session };
    }
    await handleTransactionDocument(supabase, messageSender, sendText, from, profile.id, isHistoryQuery(text) ? 'history' : 'receipt');
    return { handled: true, session };
  }

  // ── Annual Statement ──
  if (isAnnualQuery(text)) {
    if (session) {
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
    }
    const profile = await getProfile();
    if (!profile?.id) {
      await sendText(from, "We don't have an account for this number yet. Send *Hi* to start over.");
      return { handled: true, session };
    }
    await handleTransactionDocument(supabase, messageSender, sendText, from, profile.id, 'annual');
    return { handled: true, session };
  }

  // ── Save Card (consent-based) ──
  if (isSaveCardQuery(text)) {
    await handleSaveCard(supabase, sendText, from, session, getProfile, undefined,
      params.saveCard?.openBusinessId ?? session?.business_id ?? null, params.saveCard?.chooseChat);
    return { handled: true, session };
  }

  // ── Remove Card ──
  if (isRemoveCardQuery(text)) {
    await handleRemoveCard(supabase, sendText, from, session);
    return { handled: true, session };
  }

  // ── Repeat last transaction/activity — safe disambiguation ──
  if (isRepeatLastTransactionQuery(text)) {
    if (!session?.business_id) {
      await sendText(from, 'I can help with that. Type *my account* to choose the order, booking, or payment you want to revisit.');
      return { handled: true, session };
    }

    const caps = (session.session_data?.capabilities as string[]) || [];
    const buttons: Array<{ id: string; title: string }> = [];
    if (caps.includes('ordering')) buttons.push({ id: 'repeat_last_order', title: 'Last Order' });
    if (caps.some(c => ['appointment', 'scheduling', 'class_booking', 'table_reservation', 'reservation'].includes(c))) {
      buttons.push({ id: 'my_bookings', title: 'My Bookings' });
    }
    if (caps.some(c => ['payment', 'giving'].includes(c))) {
      buttons.push({ id: 'history', title: 'Last Payment' });
    }

    if (buttons.length === 0) {
      await sendText(from, '⚠️ I could not find a repeatable activity here.\n👉 Type *menu* to see what is available.');
      return { handled: true, session };
    }

    await messageSender.sendButtons({
      to: from,
      body: 'Sure — which recent activity do you mean? I will not place an order, create a booking, or charge anything until you confirm through the normal flow.',
      buttons: buttons.slice(0, 3),
    });
    return { handled: true, session };
  }

  // ── Reorder: repeat last order ──
  if (isReorderQuery(text) && session?.business_id) {
    // Find last completed order for this business
    const { data: lastOrder } = await supabase
      .from('orders')
      .select('id, reference_code, total_amount')
      .eq('business_id', session.business_id)
      .or(`delivery_phone.eq.${sanitizeFilterValue(phoneP)},delivery_phone.eq.${sanitizeFilterValue(phoneN)}`)
      .in('status', ['confirmed', 'delivered', 'ready'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!lastOrder) {
      await sendText(from, "No previous orders found for this business. Type *order* to browse the menu.");
      return { handled: true, session };
    }

    // Get order items
    const { data: items } = await supabase
      .from('order_items')
      .select('product_id, quantity, unit_price, variant_id, variant_label, addons')
      .eq('order_id', lastOrder.id);

    if (!items || items.length === 0) {
      await sendText(from, "⚠️ Couldn't load your last order.\n👉 Type *order* to browse the menu.");
      return { handled: true, session };
    }

    // Old add-ons and missing variant identities need a fresh product selection.
    // Do not silently change a configured item into a different purchase.
    if (items.some(i => !i.product_id || (i.variant_label && !i.variant_id) || (Array.isArray(i.addons) && i.addons.length > 0))) {
      await sendText(from, 'Your previous order has options that need to be selected again. Type *order* to choose your items at current prices.');
      return { handled: true, session };
    }
    const cart = [];
    let today: LocalDay | null = null;
    for (const item of items) {
      const { data: product } = await supabase.from('products')
        .select('id, name, price, is_active, deleted_at, has_variants, min_order_qty, track_inventory, stock_quantity, available_days, available_from, available_until')
        .eq('id', item.product_id).eq('business_id', session.business_id).maybeSingle();
      const { data: variant } = item.variant_id
        ? await supabase.from('product_variants').select('id, price, is_active, stock_quantity')
          .eq('id', item.variant_id).eq('product_id', item.product_id).maybeSingle()
        : { data: null };
      const { data: requiredAddons, error: addonsError } = await supabase.from('product_addons')
        .select('id').eq('business_id', session.business_id).eq('product_id', item.product_id)
        .eq('is_active', true).eq('is_required', true).limit(1);
      if (addonsError || (requiredAddons?.length ?? 0) > 0) {
        await sendText(from, 'This item needs its options selected again. Type *order* to review the current catalogue.');
        return { handled: true, session };
      }
      // M555: a reorder is a new order, so a dish not on sale today is unavailable.
      if (product && hasAvailabilityLimit(product)) today ??= await businessToday(supabase, session.business_id);
      if (!product?.is_active || product.deleted_at || (today && !isAvailableOn(product, today)) || item.quantity < (product.min_order_qty || 1) || (product.has_variants && !item.variant_id)
          || (item.variant_id && !variant?.is_active)
          || !Number.isInteger(item.quantity) || item.quantity <= 0
          || (variant && variant.stock_quantity !== null && variant.stock_quantity < item.quantity)
          || (!variant && product.track_inventory && (product.stock_quantity === null || product.stock_quantity < item.quantity))) {
        await sendText(from, 'An item in your last order is no longer available in that quantity or option. Type *order* to review the current catalogue.');
        return { handled: true, session };
      }
      cart.push({ product_id: product.id, name: product.name, quantity: item.quantity,
        price: variant ? variant.price : product.price,
        ...(variant ? { variant_id: variant.id, variant_label: item.variant_label } : {}) });
    }
    const itemList = cart.map(i => `• ${i.quantity}x ${i.name}${i.variant_label ? ` (${i.variant_label})` : ''}`).join('\n');

    const { data: biz } = await supabase
      .from('businesses')
      .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, operating_hours, country_code, payment_gateway')
      .eq('id', session.business_id)
      .single();

    // CAS-007: Use session's effective capabilities (tier-aware from Point A), not tier-blind getEnabledCapabilities
    const caps = (session.session_data?.capabilities as string[]) || [];

    // CAS-007: Verify ordering is still an effective capability before routing
    if (!caps.includes('ordering')) {
      await sendText(from, 'Ordering is not currently available for this business. Send *Hi* to see what else you can do.');
      return { handled: true, session };
    }

    if (!biz) {
      await sendText(from, 'This business is unavailable. Type *menu* to see your options.');
      return { handled: true, session };
    }
    // Keep the selected session ID so the shared-channel binding stays valid.
    // CAS prevents two replies from replacing the draft concurrently.
    const sessionData = { ...repeatSessionData(session.session_data), active_capability: 'ordering',
      cart, _reorder: true, _step_history: ['select_capability', 'continue_or_checkout'] };
    const { data: saved, error } = await supabase.rpc('update_session_cas', {
      p_session_id: session.id, p_expected_version: session.version ?? 0,
      p_current_step: 'continue_or_checkout', p_session_data: sessionData,
    });
    if (error) throw error;
    if (!saved?.success) return { handled: true, session };
    session = { ...session, current_step: 'continue_or_checkout', session_data: sessionData, version: saved.version };
    await sendText(from, `Review your previous order (${lastOrder.reference_code}) at current prices:\n\n${itemList}\n\nNothing has been ordered or charged yet.`);
    await flowExecutor.execute(from, '', session, biz as BusinessRecord);
    return { handled: true, session };
  }

  // ── Subscriptions ──
  if (isSubscriptionsQuery(text)) {
    const businessId = session?.business_id || null;
    if (session) {
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
    }

    const profile = await getProfile();
    if (!profile?.id) {
      await sendText(from, "We don't have an account for this number yet. Send *Hi* to start over.");
      return { handled: true, session };
    }

    // If no business from session, find the most recent business they have subscriptions with
    let resolvedBusinessId = businessId;
    if (!resolvedBusinessId) {
      const { data: recentSub } = await supabase
        .from('customer_subscriptions')
        .select('business_id')
        .eq('customer_phone', phoneP)
        .in('status', ['active', 'paused', 'past_due'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      resolvedBusinessId = recentSub?.business_id || null;
    }

    if (!resolvedBusinessId) {
      await sendText(from, "You don't have any recurring payments set up. Send *Hi* to make a payment!");
      return { handled: true, session };
    }

    const { data: biz } = await supabase
      .from('businesses')
      .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, operating_hours, country_code, payment_gateway, wa_method')
      .eq('id', resolvedBusinessId)
      .single();
    if (biz && !businessId && await params.shopMoved?.(biz)) return { handled: true, session };

    // Clean up old inactive sessions to avoid unique constraint
    await supabase.from('bot_sessions')
      .delete()
      .eq('whatsapp_number', from)
      .eq('is_active', false);

    const { data: newSession } = await supabase.from('bot_sessions').insert({
      whatsapp_number: from, user_id: profile.id, business_id: resolvedBusinessId,
      current_step: 'list_subscriptions', session_data: {}, is_active: true,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    }).select().single();

    if (!newSession) { await sendText(from, '⚠️ Something went wrong.\n👉 Try again.'); return { handled: true, session }; }

    await flowExecutor.execute(from, '', newSession as unknown as BotSession, biz as BusinessRecord | null);
    return { handled: true, session: newSession as BotSession };
  }

  // ── Loyalty ──
  if (isLoyaltyQuery(text)) {
    // #1739: inside a shop's open chat, move that same session to the loyalty menu (as My Account
    // does). A new row would lose the shared-number binding and channel keys, so the next tap
    // (Redeem Reward) would land in a session with no business.
    if (session?.business_id) {
      const caps = await getEnabledCapabilities(supabase, session.business_id);
      if (!caps.includes('loyalty')) {
        await sendText(from, "This business doesn't have a loyalty program. Send *Hi* to start over.");
        return { handled: true, session };
      }
      session.session_data = { ...session.session_data, loyalty_business_id: session.business_id };
      session.current_step = 'loyalty_menu';
      await supabase.from('bot_sessions')
        .update({ current_step: 'loyalty_menu', session_data: session.session_data })
        .eq('id', session.id);
      const { data: biz } = await supabase
        .from('businesses')
        .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, operating_hours, country_code, payment_gateway, wa_method')
        .eq('id', session.business_id)
        .single();
      await flowExecutor.execute(from, '', session, biz as BusinessRecord | null);
      return { handled: true, session };
    }
    if (session) {
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
    }
    const profile = await getProfile();
    if (!profile?.id) {
      await sendText(from, "We don't have an account for this number yet. Send *Hi* to start over.");
      return { handled: true, session };
    }

    // Find most recent loyalty_points entry to get business_id
    const { data: loyaltyEntry } = await supabase
      .from('loyalty_points')
      .select('business_id')
      .or(`customer_phone.eq.${sanitizeFilterValue(phoneP)},customer_phone.eq.${sanitizeFilterValue(phoneN)}`)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const resolvedBusinessId = session?.business_id || loyaltyEntry?.business_id || null;
    if (!resolvedBusinessId) {
      await sendText(from, "You don't have any loyalty points yet. Visit a business to start earning!");
      return { handled: true, session };
    }

    const caps = await getEnabledCapabilities(supabase, resolvedBusinessId);
    if (!caps.includes('loyalty')) {
      await sendText(from, "This business doesn't have a loyalty program. Send *Hi* to start over.");
      return { handled: true, session };
    }

    const { data: biz } = await supabase
      .from('businesses')
      .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, operating_hours, country_code, payment_gateway, wa_method')
      .eq('id', resolvedBusinessId)
      .single();
    if (biz && !session?.business_id && await params.shopMoved?.(biz)) return { handled: true, session };

    await supabase.from('bot_sessions').delete()
      .eq('whatsapp_number', from).eq('is_active', false);

    const { data: newSession } = await supabase.from('bot_sessions').insert({
      whatsapp_number: from, user_id: profile.id, business_id: resolvedBusinessId,
      current_step: 'loyalty_menu', session_data: { loyalty_business_id: resolvedBusinessId }, is_active: true,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    }).select().single();

    if (!newSession) { await sendText(from, '⚠️ Something went wrong.\n👉 Try again.'); return { handled: true, session }; }

    await flowExecutor.execute(from, '', newSession as unknown as BotSession, biz as BusinessRecord | null);
    return { handled: true, session: newSession as BotSession };
  }

  // ── Referral code retrieval ──
  if (isReferralQuery(text) && session?.business_id) {
    // CAS-007: Use session's effective capabilities (tier-aware), not tier-blind getEnabledCapabilities
    const caps = (session.session_data?.capabilities as string[]) || [];
    if (!caps.includes('referral')) {
      await sendText(from, "This business doesn't have a referral program. Send *Hi* to start over.");
      return { handled: true, session };
    }

    // Look up existing pending referral code for THIS customer + THIS business only
    const { data: referral } = await supabase
      .from('referrals')
      .select('referral_code, reward_type, reward_amount')
      .eq('business_id', session.business_id)
      .or(`referrer_phone.eq.${sanitizeFilterValue(phoneP)},referrer_phone.eq.${sanitizeFilterValue(phoneN)}`)
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (referral) {
      const rewardDesc = referral.reward_type === 'points'
        ? `${referral.reward_amount || 50} loyalty points`
        : referral.reward_type === 'discount'
          ? `a discount of ${referral.reward_amount || ''}`
          : 'a reward';
      const bizName = (session.session_data?.business_name as string) || 'this business';
      await sendText(from, [
        `🎁 *Your Referral Code*`,
        '',
        `*${referral.referral_code}*`,
        '',
        `Share this code with friends! When they use it during their booking at ${bizName}, you'll earn ${rewardDesc}.`,
      ].join('\n'));
    } else {
      await sendText(from, "You don't have a referral code yet. Complete a booking or purchase to earn one!");
    }

    return { handled: true, session };
  }

  // ── Invoices ──
  if (isInvoiceQuery(text)) {
    if (session) {
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
    }
    const profile = await getProfile();
    if (!profile?.id) {
      await sendText(from, "We don't have an account for this number yet. Send *Hi* to start over.");
      return { handled: true, session };
    }

    // Find most recent unpaid invoice to get business_id
    const { data: invoiceEntry } = await supabase
      .from('invoices')
      .select('business_id')
      .or(`customer_phone.eq.${sanitizeFilterValue(phoneP)},customer_phone.eq.${sanitizeFilterValue(phoneN)}`)
      .in('status', ['sent', 'viewed', 'overdue'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    const resolvedBusinessId = session?.business_id || invoiceEntry?.business_id || null;
    if (!resolvedBusinessId) {
      await sendText(from, "You don't have any outstanding invoices.");
      return { handled: true, session };
    }

    const { data: biz } = await supabase
      .from('businesses')
      .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, operating_hours, country_code, payment_gateway, wa_method')
      .eq('id', resolvedBusinessId)
      .single();
    if (biz && !session?.business_id && await params.shopMoved?.(biz)) return { handled: true, session };

    await supabase.from('bot_sessions').delete()
      .eq('whatsapp_number', from).eq('is_active', false);

    const { data: newSession } = await supabase.from('bot_sessions').insert({
      whatsapp_number: from, user_id: profile.id, business_id: resolvedBusinessId,
      current_step: 'invoice_list', session_data: { invoice_business_id: resolvedBusinessId }, is_active: true,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    }).select().single();

    if (!newSession) { await sendText(from, '⚠️ Something went wrong.\n👉 Try again.'); return { handled: true, session }; }

    await flowExecutor.execute(from, '', newSession as unknown as BotSession, biz as BusinessRecord | null);
    return { handled: true, session: newSession as BotSession };
  }

  // ── My Giving / Donation History ──
  if (isGivingQuery(text)) {
    const profile = await getProfile();
    if (!profile?.id) {
      await sendText(from, "We don't have an account for this number yet. Send *Hi* to start over.");
      return { handled: true, session };
    }

    // Fetch giving history: bookings linked to services with service_type='giving' + campaign donations
    const [{ data: givingBookings }, { data: donations }] = await Promise.all([
      supabase.from('bookings')
        .select('total_amount, created_at, services:service_id(name, service_type), businesses:business_id(name)')
        .or(`guest_phone.eq.${sanitizeFilterValue(phoneP)},guest_phone.eq.${sanitizeFilterValue(phoneN)}`)
        .eq('deposit_status', 'paid')
        .order('created_at', { ascending: false }).limit(100),
      supabase.from('campaign_donations')
        .select('amount, status, campaign_id, created_at, reference_code')
        .or(`donor_phone.eq.${sanitizeFilterValue(phoneP)},donor_phone.eq.${sanitizeFilterValue(phoneN)}`)
        .eq('status', 'success')
        .order('created_at', { ascending: false }).limit(10),
    ]);

    // Combine and show
    const allGiving: Array<{ amount: number; date: string; label: string; _ts: number }> = [];

    if (givingBookings) {
      for (const b of givingBookings) {
        const svc = b.services as unknown as { name: string; service_type?: string } | null;
        if (svc?.service_type !== 'giving') continue;
        const biz = b.businesses as unknown as { name: string } | null;
        allGiving.push({
          amount: Number(b.total_amount || 0),
          date: new Date(b.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
          label: svc.name || biz?.name || 'Offering',
          _ts: new Date(b.created_at).getTime(),
        });
      }
    }

    if (donations) {
      for (const d of donations) {
        allGiving.push({
          amount: Number(d.amount),
          date: new Date(d.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
          label: `Campaign (${d.reference_code})`,
          _ts: new Date(d.created_at).getTime(),
        });
      }
    }

    // Sort by date descending (using raw timestamp, not formatted string)
    allGiving.sort((a, b) => b._ts - a._ts);

    if (allGiving.length === 0) {
      await sendText(from, "You don't have any giving history yet. Send *Hi* to start over.");
      return { handled: true, session };
    }

    const total = allGiving.reduce((sum, g) => sum + g.amount, 0);
    const lines = [
      `🙏 *Your Giving History*`,
      '',
      ...allGiving.slice(0, 10).map(g =>
        `📅 ${g.date} — *${g.label}* — ${g.amount.toLocaleString()}`
      ),
      '',
      `💰 *Total Given: ${total.toLocaleString()}*`,
      `📊 ${allGiving.length} contribution${allGiving.length !== 1 ? 's' : ''}`,
      '',
      'Type *receipt* to get your giving receipt',
      'Type *Hi* to give again',
    ];
    await sendText(from, lines.join('\n'));
    return { handled: true, session };
  }

  // ── My Contracts / E-Signatures ──
  if (isContractQuery(text)) {
    // Query single-signer and multi-signer contracts in parallel (independent tables)
    const [{ data: singleContracts }, { data: multiSignerEntries }] = await Promise.all([
      supabase
        .from('contracts')
        .select('id, title, status, signed_at, created_at, token, signing_mode, businesses:business_id(name)')
        .or(`signer_phone.eq.${sanitizeFilterValue(phoneP)},signer_phone.eq.${sanitizeFilterValue(phoneN)}`)
        .order('created_at', { ascending: false })
        .limit(10),
      supabase
        .from('contract_signers')
        .select('id, token, status, signed_at, created_at, contracts:contract_id(id, title, signing_mode, businesses:business_id(name))')
        .or(`signer_phone.eq.${sanitizeFilterValue(phoneP)},signer_phone.eq.${sanitizeFilterValue(phoneN)}`)
        .order('created_at', { ascending: false })
        .limit(10),
    ]);

    // Normalize into a unified list
    const allContracts: Array<{
      title: string; status: string; signed_at: string | null;
      created_at: string; token: string; bizName: string;
    }> = [];

    if (singleContracts) {
      for (const c of singleContracts) {
        if (c.signing_mode !== 'single' && c.signing_mode !== null) continue;
        const biz = c.businesses as any;
        allContracts.push({
          title: c.title, status: c.status, signed_at: c.signed_at,
          created_at: c.created_at, token: c.token, bizName: biz?.name || 'Business',
        });
      }
    }

    if (multiSignerEntries) {
      for (const s of multiSignerEntries) {
        const contract = s.contracts as any;
        if (!contract) continue;
        const biz = contract.businesses as any;
        allContracts.push({
          title: contract.title, status: s.status, signed_at: s.signed_at,
          created_at: s.created_at, token: s.token, bizName: biz?.name || 'Business',
        });
      }
    }

    // Deduplicate by token
    const seen = new Set<string>();
    const unique = allContracts.filter(c => {
      if (seen.has(c.token)) return false;
      seen.add(c.token);
      return true;
    });

    if (unique.length === 0) {
      await sendText(from, "You don't have any contracts. Send *Hi* to start over.");
      return { handled: true, session };
    }

    const pending = unique.filter(c => c.status === 'pending' || c.status === 'waiting');
    const signed = unique.filter(c => c.status === 'signed');
    const other = unique.filter(c => c.status !== 'pending' && c.status !== 'waiting' && c.status !== 'signed');

    const cLines = ['📋 *Your Contracts*', ''];

    if (pending.length > 0) {
      cLines.push('⏳ *Pending Signature:*');
      for (const c of pending) {
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
        cLines.push(`• ${c.title} from ${c.bizName}`);
        cLines.push(`  Sign here: ${appUrl}/sign/${c.token}`);
      }
      cLines.push('');
    }

    if (signed.length > 0) {
      cLines.push('✅ *Signed:*');
      for (const c of signed) {
        const signedDate = c.signed_at ? new Date(c.signed_at).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
        cLines.push(`• ${c.title} from ${c.bizName} — signed ${signedDate}`);
      }
      cLines.push('');
    }

    if (other.length > 0) {
      const statusEmoji: Record<string, string> = { expired: '⌛', revoked: '🚫', declined: '❌' };
      for (const c of other) {
        const emoji = statusEmoji[c.status] || '📋';
        cLines.push(`${emoji} ${c.title} from ${c.bizName} — ${c.status}`);
      }
      cLines.push('');
    }

    cLines.push('💡 *What you can do:*');
    cLines.push('• Tap a signing link above to sign pending contracts');
    cLines.push('• Type *Hi* to start a new conversation');

    await sendText(from, cLines.join('\n'));
    return { handled: true, session };
  }

  // ── My Quotes / Price Requests ──
  if (isQuoteQuery(text)) {
    const { data: quotes } = await supabase
      .from('quote_requests')
      .select('id, status, estimated_subtotal, quoted_amount, created_at, businesses:business_id(name)')
      .or(`customer_phone.eq.${sanitizeFilterValue(phoneP)},customer_phone.eq.${sanitizeFilterValue(phoneN)}`)
      .order('created_at', { ascending: false })
      .limit(10);

    if (!quotes || quotes.length === 0) {
      await sendText(from, "You don't have any price requests. Send *Hi* to start over.");
      return { handled: true, session };
    }

    const statusEmoji: Record<string, string> = {
      pending: '⏳', quoted: '💰', accepted: '✅',
      rejected: '❌', expired: '⌛', cancelled: '🚫',
    };

    const qLines = ['📋 *Your Price Requests*', ''];

    for (const q of quotes) {
      const biz = q.businesses as any;
      const emoji = statusEmoji[q.status] || '📋';
      const date = new Date(q.created_at).toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
      let detail = `${emoji} ${biz?.name || 'Business'} — ${date}`;
      if (q.status === 'quoted' && q.quoted_amount) {
        detail += ` — Quoted: ${q.quoted_amount.toLocaleString()}`;
      } else if (q.status === 'pending') {
        detail += ' — Awaiting response';
      } else {
        detail += ` — ${q.status}`;
      }
      qLines.push(detail);
    }

    qLines.push('');
    qLines.push('💡 *What you can do:*');
    qLines.push('• Type *Hi* to make a new request');

    await sendText(from, qLines.join('\n'));
    return { handled: true, session };
  }

  // ── My Account — global shortcut from any step ──
  if (isMyAccountQuery(text)) {
    const profile = await getProfile();
    if (!profile?.id) {
      await sendText(from, "We don't have an account for this number yet. Send *Hi* to start over.");
      return { handled: true, session };
    }

    if (session?.business_id) {
      const scope = params.accountChannel;
      if (!scope || scope.businessId !== session.business_id) return { handled: true, session };
      const rotated = await rotateMerchantAccountSession(supabase, from, profile.id, scope, session);
      if (!rotated) return { handled: true, session };
      // The guard runs after the async menu preparation, at the actual sender.
      await flowExecutor.execute(from, '', rotated.session, rotated.shop, undefined, undefined, undefined, undefined, false, rotated.guard);
      return { handled: true, session: rotated.session };
    }

    // No selected business: retain the existing cross-business account view,
    // without displacing an in-progress picker/STOP or touching other shops.
    if (session && (session.whatsapp_number !== from || (session.user_id && session.user_id !== profile.id)
      || session.session_data._pending_stop || session.session_data._pending_stop_choice
      || ['select_business_suggestion', 'directory_search', 'directory_results'].includes(session.current_step))) {
      return { handled: true, session };
    }
    if (session) {
      const retirement = supabase.from('bot_sessions')
        .update({ is_active: false, version: session.version + 1 })
        .eq('id', session.id).eq('whatsapp_number', from).is('business_id', null)
        .eq('version', session.version).eq('is_active', true)
        .eq('current_step', session.current_step).eq('session_data', JSON.stringify(session.session_data));
      const { error, data: ended } = await (session.user_id ? retirement.eq('user_id', session.user_id)
        : retirement.is('user_id', null)).select('id').maybeSingle();
      if (error || ended?.id !== session.id) return { handled: true, session };
    }
    const { data: newSession } = await supabase.from('bot_sessions').insert({
      whatsapp_number: from, user_id: profile.id, business_id: null,
      current_step: 'my_account_menu', session_data: { active_capability: 'my_account' }, is_active: true,
      expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    }).select().single();

    if (!newSession) { await sendText(from, '⚠️ Something went wrong.\n👉 Try again.'); return { handled: true, session }; }
    await flowExecutor.execute(from, '', newSession as unknown as BotSession, null);
    return { handled: true, session: newSession as BotSession };
  }

  // ── Queue check-in — global shortcut ──
  if (isQueueQuery(text) && session?.business_id) {
    // CAS-007: Use session's effective capabilities (tier-aware), not tier-blind getEnabledCapabilities
    const caps = (session.session_data?.capabilities as string[]) || [];
    if (caps.includes('queue')) {
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
      const profile = await getProfile();

      await supabase.from('bot_sessions').delete()
        .eq('whatsapp_number', from).eq('is_active', false);

      const { data: newSession } = await supabase.from('bot_sessions').insert({
        whatsapp_number: from, user_id: profile?.id || null, business_id: session.business_id,
        current_step: 'queue_start', session_data: { active_capability: 'queue', capabilities: caps }, is_active: true,
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      }).select().single();

      if (newSession) {
        const { data: biz } = await supabase
          .from('businesses')
          .select('id, name, slug, category, flow_type, subscription_tier, trial_ends_at, metadata, operating_hours, country_code, payment_gateway')
          .eq('id', session.business_id).single();

        await flowExecutor.execute(from, '', newSession as unknown as BotSession, biz as BusinessRecord | null);
        return { handled: true, session: newSession as BotSession };
      }
    }
  }

  return { handled: false, session };
}
