import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { availabilityTimezone } from '@/lib/products/availability-today';
import { getLocalNow } from '@/lib/bot/flows/shared/table-same-day';

/** One line of the customer's last order, read for the welcome-back greeting. */
export interface LastOrderItem { name: string; quantity: number }

export interface LastOrderSummary {
  id: string;
  reference_code: string;
  created_at: string;
  /** Items with a readable product name, in order. Absent when they could not be read. */
  items?: LastOrderItem[];
  /** How many item lines the order has in total (named or not). */
  itemCount?: number;
  /** created_at as YYYY-MM-DD in the business's timezone. */
  localDate?: string;
}

export interface CustomerHistory {
  isReturning: boolean;
  totalVisits: number;
  totalSpent: number;
  ltvTier: LtvTier;
  lastServiceName: string | null;
  lastServiceId: string | null;
  lastFlowType: string | null;  // 'scheduling', 'payment', 'ticketing', etc.
  lastEntityType?: 'appointment' | 'service' | null;
  lastTransactionAt?: string | null;
  lastOrder?: LastOrderSummary | null;
  /** party_size of the last booking (used to describe table reservations). */
  lastPartySize?: number | null;
  /** location_id of the last booking, so a quick rebook keeps the same branch. */
  lastLocationId?: string | null;
  lastVisitDate: string | null;
  daysSinceLastVisit: number | null;
  favoriteServiceName: string | null;
  favoriteServiceId: string | null;
  loyaltyPoints: number | null;
}

/**
 * Look up a customer's history with a specific business.
 * Used by the bot to personalize greetings and suggest repeat bookings.
 */
export async function getCustomerHistory(
  supabase: SupabaseClient,
  phone: string,
  businessId: string,
  /** strict: throw CustomerHistoryReadError when the bookings or orders read fails,
   *  instead of answering "new customer". Default false (the greeting's behaviour). */
  opts: { strict?: boolean } = {},
): Promise<CustomerHistory> {
  const empty: CustomerHistory = {
    isReturning: false,
    totalVisits: 0,
    totalSpent: 0,
    ltvTier: 'new',
    lastServiceName: null,
    lastServiceId: null,
    lastFlowType: null,
    lastVisitDate: null,
    daysSinceLastVisit: null,
    favoriteServiceName: null,
    favoriteServiceId: null,
    loyaltyPoints: null,
  };

  try {
    // Normalize phone
    const phoneVariants = [
      phone,
      phone.startsWith('+') ? phone.slice(1) : `+${phone}`,
    ];

    // Get past bookings for this customer at this business
    const { data: bookings, error: bookingsErr } = await supabase
      .from('bookings')
      .select('id, service_id, appointment_id, flow_type, date, created_at, total_amount, status, guest_phone, party_size, location_id')
      .eq('business_id', businessId)
      .in('guest_phone', phoneVariants)
      .in('status', ['completed', 'confirmed'])
      .order('created_at', { ascending: false })
      .limit(50);

    const { data: lastOrderRow, error: lastOrderErr } = await supabase.from('orders')
      .select('id, reference_code, created_at').eq('business_id', businessId)
      .in('delivery_phone', phoneVariants).in('status', ['confirmed', 'delivered', 'ready'])
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (opts.strict && (bookingsErr || lastOrderErr)) throw new CustomerHistoryReadError();
    const lastOrder: LastOrderSummary | null = lastOrderRow
      ? await describeLastOrder(supabase, businessId, lastOrderRow as LastOrderSummary)
      : null;
    if (!bookings || bookings.length === 0) return { ...empty, isReturning: !!lastOrder, lastOrder };

    // Get service names for the bookings
    const serviceIds = [...new Set(bookings.map(b => b.service_id).filter(Boolean))];
    const { data: services } = serviceIds.length > 0
      ? await supabase.from('services').select('id, name').eq('business_id', businessId).in('id', serviceIds)
      : { data: [] };
    const serviceMap = new Map((services || []).map(s => [s.id, s.name]));

    // Also resolve appointment names for bookings that have appointment_id but no service_id
    const appointmentIds = [...new Set(bookings.filter(b => b.appointment_id && !b.service_id).map(b => b.appointment_id).filter(Boolean))];
    if (appointmentIds.length > 0) {
      const { data: appointments } = await supabase
        .from('appointments')
        .select('id, name')
        .eq('business_id', businessId).in('id', appointmentIds);
      if (appointments) {
        for (const a of appointments) serviceMap.set(a.id, a.name);
      }
    }

    // Calculate stats
    const totalVisits = bookings.length;
    const totalSpent = bookings.reduce((sum, b) => sum + (b.total_amount || 0), 0);

    // Last visit
    const lastBooking = bookings[0];
    const lastServiceName = lastBooking.service_id
      ? serviceMap.get(lastBooking.service_id) || null
      : lastBooking.appointment_id
        ? serviceMap.get(lastBooking.appointment_id) || null
        : null;
    const lastVisitDate = lastBooking.date;
    const daysSince = lastVisitDate
      ? Math.floor((Date.now() - new Date(lastVisitDate + 'T00:00').getTime()) / (1000 * 60 * 60 * 24))
      : null;

    // Favorite service (most booked) — considers both service_id and appointment_id
    const serviceCounts = new Map<string, number>();
    for (const b of bookings) {
      const itemId = b.service_id || b.appointment_id;
      if (itemId) {
        serviceCounts.set(itemId, (serviceCounts.get(itemId) || 0) + 1);
      }
    }
    let favoriteId: string | null = null;
    let maxCount = 0;
    for (const [id, count] of serviceCounts) {
      if (count > maxCount) {
        maxCount = count;
        favoriteId = id;
      }
    }

    // Loyalty points
    const { data: loyalty } = await supabase
      .from('loyalty_points')
      .select('points_balance')
      .eq('business_id', businessId)
      .in('customer_phone', phoneVariants)
      .maybeSingle();

    return {
      isReturning: true,
      totalVisits,
      totalSpent,
      ltvTier: calculateLtvTier(totalSpent, totalVisits),
      lastServiceName,
      lastEntityType: lastBooking.appointment_id && !lastBooking.service_id ? 'appointment' : 'service',
      lastTransactionAt: lastBooking.created_at || null,
      lastOrder,
      lastServiceId: lastBooking.service_id || lastBooking.appointment_id || null,
      lastFlowType: lastBooking.flow_type || null,
      lastPartySize: typeof lastBooking.party_size === 'number' && lastBooking.party_size > 0 ? lastBooking.party_size : null,
      lastLocationId: lastBooking.location_id || null,
      lastVisitDate,
      daysSinceLastVisit: daysSince,
      favoriteServiceName: favoriteId ? serviceMap.get(favoriteId) || null : null,
      favoriteServiceId: favoriteId,
      loyaltyPoints: loyalty?.points_balance || null,
    };
  } catch (err) {
    if (opts.strict && err instanceof CustomerHistoryReadError) throw err;
    logger.warn('[CUSTOMER-INTELLIGENCE] Failed to load customer profile:', err);
    return empty;
  }
}

/** The bookings or orders read failed, so "returning or not" is unknown (strict mode only). */
export class CustomerHistoryReadError extends Error {
  constructor() { super('customer_history_unavailable'); }
}

/**
 * Add the item names and the local date to the last order, for the greeting.
 * The order row is already business-scoped; items are read by that order id
 * and product names only from this business's products. Any failure leaves
 * the order as it was, so the greeting falls back to the reference code.
 */
async function describeLastOrder(
  supabase: SupabaseClient,
  businessId: string,
  order: LastOrderSummary,
): Promise<LastOrderSummary> {
  const described: LastOrderSummary = { id: order.id, reference_code: order.reference_code, created_at: order.created_at };
  try {
    const { data: biz } = await supabase.from('businesses')
      .select('timezone, country_code').eq('id', businessId).maybeSingle();
    const row = (biz || {}) as { timezone?: string | null; country_code?: string | null };
    const localDate = getLocalNow(availabilityTimezone(row.timezone, row.country_code), new Date(order.created_at))?.date;
    if (localDate) described.localDate = localDate;
  } catch { /* date falls back to the stored day */ }
  try {
    const { data: lines } = await supabase.from('order_items')
      .select('id, product_id, quantity, created_at').eq('order_id', order.id)
      // All lines of an order share one created_at; id keeps the pick stable between greetings.
      .order('created_at', { ascending: true }).order('id', { ascending: true });
    const items = (lines || []) as { product_id: string | null; quantity: number | null }[];
    if (items.length === 0) return described;
    const productIds = [...new Set(items.map(i => i.product_id).filter((id): id is string => !!id))];
    const { data: products } = productIds.length > 0
      ? await supabase.from('products').select('id, name').eq('business_id', businessId).in('id', productIds)
      : { data: [] };
    const names = new Map(((products || []) as { id: string; name: string | null }[]).map(p => [p.id, p.name]));
    described.itemCount = items.length;
    described.items = items
      .map(i => ({ name: (i.product_id && names.get(i.product_id)) || '', quantity: Number(i.quantity) || 1 }))
      .filter(i => i.name.trim().length > 0);
  } catch (err) {
    logger.warn('[CUSTOMER-INTELLIGENCE] Could not read last order items:', err);
  }
  return described;
}

/**
 * Build a personalized returning customer message.
 * Greeting varies by LTV tier:
 * - VIP: "Welcome back, [name]! Great to see you again."
 * - Regular: "Welcome back, [name]!"
 * - New: standard greeting (returns null)
 */
/**
 * Build the default (English, no-override) welcome line for a returning customer.
 * Used as the fallback when no translation override is set.
 */
export function buildDefaultWelcomeLine(
  customerName: string | null,
  ltvTier: string,
): string {
  const name = customerName ? customerName.split(' ')[0] : '';
  if (ltvTier === 'vip') {
    return name
      ? `Welcome back, *${name}*! Great to see you again. 👋`
      : 'Welcome back! Great to see you again. 👋';
  }
  return name
    ? `Welcome back, *${name}*! 👋`
    : 'Welcome back! 👋';
}

export function buildReturnGreeting(
  customerName: string | null,
  history: CustomerHistory,
  businessName: string,
  /** Override-aware welcome line. When provided, replaces the default welcome. */
  welcomeLine?: string,
): string | null {
  if (!history.isReturning || history.totalVisits < 2) return null;

  const parts: string[] = [];

  parts.push(welcomeLine ?? buildDefaultWelcomeLine(customerName, history.ltvTier));

  if (history.lastServiceName && history.daysSinceLastVisit !== null) {
    if (history.daysSinceLastVisit <= 7) {
      parts.push(`Good to see you again so soon!`);
    } else if (history.daysSinceLastVisit <= 30) {
      parts.push(`Last time you had *${history.lastServiceName}*. Want the same?`);
    } else {
      parts.push(`It's been a while! Your last visit was *${history.lastServiceName}* ${history.daysSinceLastVisit} days ago.`);
    }
  }

  if (history.loyaltyPoints && history.loyaltyPoints > 0) {
    parts.push(`\n💎 You have *${history.loyaltyPoints} loyalty points*.`);
  }

  return parts.join(' ');
}

/**
 * Calculate a simple churn risk score (0-100).
 * Higher = more likely to churn.
 */
export function calculateChurnRisk(history: CustomerHistory): number {
  if (!history.isReturning) return 0; // Can't churn if never visited

  let risk = 0;

  // Recency: more days since last visit = higher risk
  if (history.daysSinceLastVisit !== null) {
    if (history.daysSinceLastVisit > 90) risk += 40;
    else if (history.daysSinceLastVisit > 60) risk += 30;
    else if (history.daysSinceLastVisit > 30) risk += 20;
    else if (history.daysSinceLastVisit > 14) risk += 10;
  }

  // Frequency: fewer visits = higher risk
  if (history.totalVisits <= 1) risk += 30;
  else if (history.totalVisits <= 3) risk += 20;
  else if (history.totalVisits <= 5) risk += 10;

  // Monetary: lower spend = higher risk
  if (history.totalSpent === 0) risk += 20;
  else if (history.totalSpent < 5000) risk += 10;

  // Loyalty engagement reduces risk
  if (history.loyaltyPoints && history.loyaltyPoints > 0) risk -= 10;

  return Math.max(0, Math.min(100, risk));
}

/**
 * LTV tier types for customer segmentation.
 */
export type LtvTier = 'vip' | 'regular' | 'new';

/**
 * Calculate LTV tier based on spending and visit frequency.
 * - vip: total_spent >= 500,000 (minor units, e.g. ₦5,000 in kobo)
 * - regular: total_visits >= 3
 * - new: everyone else
 */
export function calculateLtvTier(
  totalSpent: number,
  totalVisits: number,
  _firstVisitAt?: string | null,
): LtvTier {
  if (totalSpent >= 500_000) return 'vip';
  if (totalVisits >= 3) return 'regular';
  return 'new';
}

/**
 * Calculate simple customer lifetime value.
 * Average spend per visit * estimated remaining visits.
 */
export function calculateCLV(history: CustomerHistory): number {
  if (!history.isReturning || history.totalVisits === 0) return 0;

  const avgSpendPerVisit = history.totalSpent / history.totalVisits;
  const churnRisk = calculateChurnRisk(history);
  const retentionProbability = (100 - churnRisk) / 100;

  // Estimate 12 more visits over next year, weighted by retention probability
  const estimatedFutureVisits = 12 * retentionProbability;
  return Math.round(avgSpendPerVisit * estimatedFutureVisits);
}
