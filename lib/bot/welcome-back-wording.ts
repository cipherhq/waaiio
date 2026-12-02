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

/** Longest names shown in the greeting; they keep the message within WhatsApp's 1024-character body limit. */
const MAX_ITEM_NAME_LENGTH = 40;
const MAX_SHOP_NAME_LENGTH = 200; // businesses.name is VARCHAR(200), so a real shop name is never shortened

/** One line, without WhatsApp formatting characters, so a name cannot break the bold or the layout. */
function plainName(name: string, maxLength: number): string {
  const clean = name.replace(/[\s*_~`]+/g, ' ').trim();
  const chars = Array.from(clean); // by character, so an emoji is never cut in half
  return chars.length <= maxLength ? clean : `${chars.slice(0, maxLength - 1).join('').trimEnd()}…`;
}

/**
 * Welcome-back text for a customer whose last purchase was an order
 * (text approved by the Owner on 2026-12-01).
 * Names up to two items (×qty only when more than one), then "• + N more".
 * Falls back to the reference-code text when no item names can be read.
 */
export function buildLastOrderGreeting(businessName: string, order: LastOrderSummary): string {
  const welcome = `👋 Welcome back to *${plainName(businessName, MAX_SHOP_NAME_LENGTH)}*!`;
  const confirm = "You'll confirm current items and prices before ordering.";
  const items = order.items || [];
  const lines = items
    .map(i => ({ name: plainName(i.name, MAX_ITEM_NAME_LENGTH), quantity: i.quantity }))
    .filter(i => i.name)
    .slice(0, 2)
    .map(i => `• ${i.name}${i.quantity > 1 ? ` ×${i.quantity}` : ''}`);
  if (lines.length === 0) {
    return `${welcome}\n\nReview your last order (${order.reference_code}, ${order.created_at.slice(0, 10)}) again?\n\n${confirm}`;
  }
  const more = (order.itemCount ?? items.length) - lines.length;
  if (more > 0) lines.push(`• + ${more} more`);
  const day = formatShortDate(order.localDate || order.created_at);
  return `${welcome}\n\n🛍️ Last time${day ? ` (${day})` : ''}:\n${lines.join('\n')}\n\nWould you like to order again? ✨\n${confirm}`;
}

/** Table reservations are described by party size ("Table for 7 (29 Nov)") instead of a service name. */
export function describeTableRebook(history: Pick<CustomerHistory, 'lastFlowType' | 'lastPartySize' | 'lastVisitDate'>): string | null {
  // Only table bookings: flow_type 'reservation' is a stay (apartment), which keeps its own name.
  if (history.lastFlowType !== 'table_reservation') return null;
  if (!history.lastPartySize || history.lastPartySize < 1) return null;
  const day = formatShortDate(history.lastVisitDate);
  return `Table for ${history.lastPartySize}${day ? ` (${day})` : ''}`;
}
