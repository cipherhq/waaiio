/**
 * Wording for the returning-customer greeting (Owner decision 2026-11-29):
 * describe the last purchase by what it was (items + date, "Table for N"),
 * not by its reference code. Pure functions, no database access.
 */
import type { CustomerHistory, LastOrderSummary } from './customer-intelligence';

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-11-29" → "29 Nov". Returns null for anything that is not a YYYY-MM-DD date. */
export function formatShortDate(isoDate: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate || '');
  if (!m) return null;
  const month = SHORT_MONTHS[Number(m[2]) - 1];
  return month ? `${Number(m[3])} ${month}` : null;
}

/** Longest product name shown in the greeting; keeps the message well within WhatsApp's body limit. */
const MAX_ITEM_NAME_LENGTH = 40;

function shortItemName(name: string): string {
  const clean = name.replace(/\s+/g, ' ').trim();
  return clean.length <= MAX_ITEM_NAME_LENGTH ? clean : `${clean.slice(0, MAX_ITEM_NAME_LENGTH - 1).trimEnd()}…`;
}

/**
 * Welcome-back text for a customer whose last purchase was an order.
 * Names up to two items (×qty only when more than one), then "+ N more".
 * Falls back to the reference-code text when no item names can be read.
 */
export function buildLastOrderGreeting(businessName: string, order: LastOrderSummary): string {
  const items = order.items || [];
  if (items.length === 0) {
    return `Welcome back to ${businessName}! Review your last order (${order.reference_code}, ${order.created_at.slice(0, 10)}) again? You'll confirm current items and prices before ordering.`;
  }
  const shown = items.slice(0, 2).map(i => `${shortItemName(i.name)}${i.quantity > 1 ? ` ×${i.quantity}` : ''}`);
  const more = Math.max(0, (order.itemCount ?? items.length) - shown.length);
  const list = more > 0 ? `${shown.join(', ')} + ${more} more` : shown.join(' and ');
  const day = formatShortDate(order.localDate || order.created_at);
  return `Welcome back to ${businessName}! Order again? Last time: ${list}${day ? ` (${day})` : ''}. You'll confirm current items and prices before ordering.`;
}

/** Table reservations are described by party size ("Table for 7 (29 Nov)") instead of a service name. */
export function describeTableRebook(history: Pick<CustomerHistory, 'lastFlowType' | 'lastPartySize' | 'lastVisitDate'>): string | null {
  // Only table bookings: flow_type 'reservation' is a stay (apartment), which keeps its own name.
  if (history.lastFlowType !== 'table_reservation') return null;
  if (!history.lastPartySize || history.lastPartySize < 1) return null;
  const day = formatShortDate(history.lastVisitDate);
  return `Table for ${history.lastPartySize}${day ? ` (${day})` : ''}`;
}
