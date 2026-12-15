import type { SupabaseClient } from '@supabase/supabase-js';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { ORDER_ALERT_TEMPLATE } from './types';

/**
 * Rich new-order alert (Owner approved 2026-12-10: customer first name, items, total, payment,
 * delivery area or pickup). A Meta UTILITY template on the shared Waaiio number. When it is not
 * approved on that account, or the order cannot be read, the deliverer sends the v1 alert instead.
 */
export { ORDER_ALERT_TEMPLATE };
export const ORDER_ALERT_TEMPLATE_LANGUAGE = 'en';

const BODY = [
  '🛒 *New order for {{1}}*',
  '',
  'Order {{2}} was placed by {{3}}.',
  '',
  '📦 Items: {{4}}',
  '💰 Total: {{5}}, payment: {{6}}',
  '🚚 Delivery or pickup: {{7}}',
  '',
  'Please open your Waaiio dashboard to accept or manage this order.',
].join('\n');

/** The longest value each variable can carry (enforced below), used for the 1024-character check. */
export const ORDER_ALERT_PARAM_MAX = [60, 20, 40, 300, 30, 40, 80] as const;

export interface TemplateComponent {
  type: 'HEADER' | 'BODY' | 'FOOTER' | 'BUTTONS';
  text?: string;
  example?: { body_text: string[][] };
  buttons?: Array<{ type: 'URL' | 'QUICK_REPLY'; text: string; url?: string }>;
}
export interface TemplateDefinition {
  name: string;
  category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  language: string;
  components: TemplateComponent[];
}

/** The exact definition to submit to Meta (only with the Owner's OK; nothing in the app creates it). */
export const ORDER_ALERT_TEMPLATE_DEFINITION: TemplateDefinition = {
  name: ORDER_ALERT_TEMPLATE,
  category: 'UTILITY',
  language: ORDER_ALERT_TEMPLATE_LANGUAGE,
  components: [
    { type: 'BODY', text: BODY, example: { body_text: [['Mama Put Kitchen', 'WA-OR-5988', 'Ada', '2 × Jollof rice, 1 × Grilled chicken', '₦12,500', 'paid ✅', 'Delivery to Lekki Phase 1']] } },
    { type: 'FOOTER', text: 'Reply STOP to stop these alerts' },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'View orders', url: 'https://www.waaiio.com/dashboard/orders' }] },
  ],
};

// Promotional wording risks MARKETING; code/password wording risks AUTHENTICATION (#1343 INCORRECT_CATEGORY).
const RISKY_WORDS = /\b(offer|discount|sale|deal|promo|coupon|free gift|limited time|buy now|code|otp|password|verify|verification)\b|%/i;

/**
 * Meta's template rules we can check before submitting (#1343: several creates failed with
 * "Invalid parameter"). Returns the problems found; an empty list means the definition passes.
 */
export function lintTemplateDefinition(def: TemplateDefinition, paramMax: readonly number[] = []): string[] {
  const problems: string[] = [];
  const body = def.components.find(c => c.type === 'BODY');
  if (!/^[a-z0-9_]{1,512}$/.test(def.name)) problems.push('name must be lowercase letters, digits and underscores');
  if (!body?.text) return [...problems, 'body text missing'];
  const text = body.text;
  const vars = [...text.matchAll(/\{\{(\d+)\}\}/g)].map(m => Number(m[1]));
  vars.forEach((v, i) => { if (v !== i + 1) problems.push(`variables must run {{1}}..{{n}} in order (found {{${v}}} at position ${i + 1})`); });
  if (/^\s*\{\{\d+\}\}/.test(text)) problems.push('body must not start with a variable');
  if (/\{\{\d+\}\}[\s.!?]*$/.test(text)) problems.push('body must not end with a variable');
  if (/\}\}\s*\{\{/.test(text)) problems.push('two variables must not sit side by side');
  if (/\n\s*\n\s*\n/.test(text)) problems.push('at most one blank line in a row');
  const fixedWords = text.replace(/\{\{\d+\}\}/g, ' ').split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length;
  if (vars.length && fixedWords < vars.length * 3) problems.push(`too many variables for the fixed text (${fixedWords} words, ${vars.length} variables)`);
  if (RISKY_WORDS.test(text)) problems.push('body has promotional or code wording');
  const example = body.example?.body_text?.[0] ?? [];
  if (example.length !== vars.length) problems.push(`example needs ${vars.length} values, has ${example.length}`);
  example.forEach((value, i) => {
    if (!value.trim()) problems.push(`example ${i + 1} is empty`);
    if (/[\n\t]| {4,}/.test(value)) problems.push(`example ${i + 1} has a new line, tab or 4+ spaces`);
  });
  const filledMax = text.replace(/\{\{(\d+)\}\}/g, (_m, n) => 'x'.repeat(paramMax[Number(n) - 1] ?? 0));
  if (text.length > 1024 || filledMax.length > 1024) problems.push('body longer than 1024 characters when filled');
  for (const c of def.components) {
    if (c.type === 'FOOTER' && (!c.text || c.text.length > 60 || /\{\{/.test(c.text))) problems.push('footer must be 1–60 characters with no variables');
    if (c.type === 'BUTTONS') for (const b of c.buttons ?? []) {
      if (!b.text || b.text.length > 25) problems.push('button text must be 1–25 characters');
      if (b.type === 'URL' && (!b.url?.startsWith('https://') || /\{\{/.test(b.url))) problems.push('URL button must be a fixed https link');
    }
  }
  return problems;
}

/** Cut to at most `max` characters without splitting an emoji or other surrogate pair. */
export function cutChars(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join('');
}
/** One line of plain text: no control characters, single spaces, at most `max` characters. */
export function oneLine(value: unknown, max: number): string {
  return cutChars(String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim(), max).trim();
}

/** The shop name sits inside the bold "*New order for {{1}}*": WhatsApp markers would break it (reviewer P3). */
export function shopNameForHeading(name: unknown): string {
  return oneLine(String(name ?? '').replace(/[*_~`]+/g, ' '), ORDER_ALERT_PARAM_MAX[0]) || 'your shop';
}

/** Customer-editable, so only the first word of letters: no links, digits or symbols (#811 amendment). */
export function customerFirstName(firstName: unknown): string {
  const word = String(firstName ?? '').replace(/https?:\/\/\S+|www\.\S+/gi, ' ').replace(/[^\p{L}\p{M}'’ -]/gu, ' ').trim().split(/\s+/)[0] ?? '';
  const clean = cutChars(word.replace(/^['’-]+|['’-]+$/g, ''), 40);
  return /\p{L}/u.test(clean) ? clean : 'a customer';
}

interface ItemLine { quantity: number | null; name: string; variant?: string | null }
/** "2 × Jollof rice, 1 × Grilled chicken (large)", five lines at most then "… and N more", ≤300 chars. */
export function itemsLine(items: ItemLine[], totalLines: number = items.length): string {
  if (!items.length) return 'see your dashboard';
  // A missing or non-positive quantity shows the name alone, never "null ×" (reviewer P3).
  const parts = items.map(i => `${Number.isFinite(i.quantity) && Number(i.quantity) > 0 ? `${i.quantity} × ` : ''}${oneLine(i.name, 80) || 'item'}${i.variant ? ` (${oneLine(i.variant, 40)})` : ''}`);
  const shown: string[] = [];
  for (const part of parts.slice(0, 5)) {
    if ([...shown, part].join(', ').length > 270) break;
    shown.push(part);
  }
  if (!shown.length) shown.push(cutChars(parts[0], 260));
  const more = Math.max(totalLines, parts.length) - shown.length;
  return more > 0 ? `${shown.join(', ')} … and ${more} more` : shown.join(', ');
}

interface OrderRow {
  id: string; reference_code: string; status: string; total_amount: number | null; user_id: string | null;
  notes: string | null; delivery_address: string | null; delivery_zone_name: string | null; dropoff_address: string | null;
  payment_due: string | null; balance_amount: number | null; balance_paid_at: string | null;
}

export function paymentWords(order: Pick<OrderRow, 'status' | 'total_amount' | 'balance_amount' | 'balance_paid_at'>, hasSuccessfulPayment: boolean): string {
  if (order.status === 'paid_pending_approval') return 'paid, waiting for your approval';
  if (!(Number(order.total_amount) > 0)) return 'free';
  if (!hasSuccessfulPayment) return 'not paid yet';
  if (Number(order.balance_amount) > 0 && !order.balance_paid_at) return 'deposit paid, balance due';
  return 'paid ✅';
}

export function fulfilmentWords(order: Pick<OrderRow, 'notes' | 'payment_due' | 'delivery_zone_name' | 'delivery_address' | 'dropoff_address'>): string {
  if (order.notes === 'Pickup order' || order.payment_due === 'at_pickup') return 'Pickup at your shop';
  const zone = oneLine(order.delivery_zone_name, 60);
  // Area only: the street address stays in the dashboard (#811 amendment, Owner 2026-12-10).
  if (zone) return `Delivery to ${zone}`;
  if (order.delivery_address || order.dropoff_address) return 'Delivery';
  return 'Delivery details in your dashboard';
}

/**
 * The seven order-template values for a delivery, read before the dispatch fence. Every read is
 * scoped to the alert's business. Returns null (so the v1 alert is sent) when anything is missing.
 */
export async function loadOrderAlertParams(
  db: SupabaseClient, businessId: string, orderId: string, businessName: string, countryCode: string | null,
): Promise<string[] | null> {
  try {
    const { data: order, error } = await db.from('orders')
      .select('id,reference_code,status,total_amount,user_id,notes,delivery_address,delivery_zone_name,dropoff_address,payment_due,balance_amount,balance_paid_at')
      .eq('id', orderId).eq('business_id', businessId).maybeSingle();
    if (error || !order) return null;
    const o = order as OrderRow;
    const [itemsRes, payRes, profileRes] = await Promise.all([
      db.from('order_items').select('product_id,quantity,variant_label', { count: 'exact' }).eq('order_id', o.id).limit(50),
      // The order is already business-checked; payments.business_id is null on older rows.
      db.from('payments').select('id').eq('order_id', o.id).eq('status', 'success').limit(1),
      o.user_id ? db.from('profiles').select('first_name').eq('id', o.user_id).maybeSingle() : Promise.resolve({ data: null, error: null }),
    ]);
    if (itemsRes.error || payRes.error || profileRes.error) return null;
    const rows = (itemsRes.data ?? []) as Array<{ product_id: string; quantity: number | null; variant_label: string | null }>;
    const productIds = [...new Set(rows.map(r => r.product_id))];
    const names = new Map<string, string>();
    if (productIds.length) {
      const { data: products, error: productError } = await db.from('products').select('id,name').in('id', productIds).eq('business_id', businessId);
      if (productError) return null;
      for (const p of (products ?? []) as Array<{ id: string; name: string }>) names.set(p.id, p.name);
    }
    const items = rows.map(r => ({ quantity: r.quantity, name: names.get(r.product_id) ?? 'item', variant: r.variant_label }));
    const total = formatCurrency(Number(o.total_amount) || 0, (countryCode || 'NG') as CountryCode);
    const values = [
      shopNameForHeading(businessName),
      oneLine(o.reference_code, ORDER_ALERT_PARAM_MAX[1]),
      customerFirstName((profileRes.data as { first_name?: string } | null)?.first_name),
      itemsLine(items, itemsRes.count ?? items.length),
      oneLine(total, ORDER_ALERT_PARAM_MAX[4]),
      paymentWords(o, (payRes.data ?? []).length > 0),
      fulfilmentWords(o),
    ];
    return values.every(v => v.length > 0) ? values : null;
  } catch {
    return null;
  }
}
