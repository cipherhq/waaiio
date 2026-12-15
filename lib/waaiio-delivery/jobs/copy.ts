/**
 * Waaiio Delivery PR-5a: the words of a pool job (requirements r3.1 §6). Customer lines W-D11, W-D20–W-D22, W-D24;
 * pool rider lines W-D64, W-D65. Rider job details, picked up, delivered and code lines reuse the approved step 1
 * wording (RIDER_WA, requirements r9.1 §3): r3.1 §6 says on the way / delivered / code are step 1 unchanged.
 * English only (Lagos pilot). Change these strings only with an Owner decision.
 */
import { naira, km } from '@/lib/waaiio-delivery/bot-copy';

export const WDJ_COPY = {
  /** W-D11 (rider accepted). */
  accepted: (rider: string, shop: string) =>
    `${rider} will deliver your order from ${shop}. Your delivery code is in the next message when it's on the way.`,
  /** W-D20 (no rider, 30 min); exactly these two buttons (Q5b = A). */
  noRider: (shop: string) => `Sorry, no rider has taken your order from ${shop} yet. What would you like to do?`,
  pickupMyself: 'Pick up myself',
  feeBack: 'Get my fee back',
  /** W-D21 (pickup chosen). */
  pickup: (feeMinor: number, address: string, ref: string) =>
    `Okay. Your ${naira(feeMinor)} delivery fee is being refunded. Collect your order at ${address}. Your order: ${ref}.`,
  /** W-D22 (fee back chosen; goods sentence DECIDED Q18 (d)). */
  feeBackChosen: (feeMinor: number, shop: string) =>
    `Your ${naira(feeMinor)} delivery fee is being refunded. ${shop} will keep your order for you to collect, or will message you if it has to cancel it.`,
  /** W-D24 (the shop sets delivered/shipped on a Waaiio job; the database refuses with this text). */
  deliveredByWaaiio: 'This order is being delivered by Waaiio.',
  /** The shop moves a paid Waaiio Delivery order back to pending (the database refuses with this text). */
  noBackToPending: 'A paid Waaiio Delivery order can\u2019t go back to pending.',
  /** W-D64 (offer). */
  offer: (o: { pickupArea: string; dropoffArea: string; tenths: number; ready: string; riderPayMinor: number }) =>
    `New delivery near you\nPickup: ${o.pickupArea}\nDrop-off: ${o.dropoffArea} (${km(o.tenths)} km)\nReady: ${o.ready}\nYour pay: ${naira(o.riderPayMinor)}`,
  accept: 'Accept',
  noThanks: 'No thanks',
  /** W-D65. */
  moved: 'This job was moved to another rider.',
} as const;

/** Utility templates for a customer outside their 24-hour window (WD-F29a). Not submitted to Meta in this PR. */
export const WDJ_TEMPLATES = {
  /** W-D20: {{1}} shop. Quick replies: Pick up myself, Get my fee back. */
  noRider: 'waaiio_delivery_no_rider',
  /** W-D30: {{1}} amount. */
  refund: 'waaiio_delivery_refund',
} as const;

/** Button ids. Pool rider: wdj:<offer token>:acc|dec. Customer: wdc:<customer token>:p|f. */
export const wdjRiderButton = (token: string, a: 'acc' | 'dec') => `wdj:${token}:${a}`;
export const wdjCustomerButton = (token: string, c: 'p' | 'f') => `wdc:${token}:${c}`;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const RIDER_TAP = new RegExp(`^wdj:(${UUID}):(acc|dec)$`);
const CUSTOMER_TAP = /^wdc:([A-Za-z0-9_-]{8,128}):(p|f)$/;

export function parseWdjRiderTap(id: string): { token: string; action: 'accept' | 'decline' } | null {
  const m = RIDER_TAP.exec(id);
  return m ? { token: m[1], action: m[2] === 'acc' ? 'accept' : 'decline' } : null;
}
export function parseWdjCustomerTap(id: string): { token: string; choice: 'pickup' | 'fee_back' } | null {
  const m = CUSTOMER_TAP.exec(id);
  return m ? { token: m[1], choice: m[2] === 'p' ? 'pickup' : 'fee_back' } : null;
}

/** The database's W-D24 refusal (M617 orders_waaiio_delivery_guard), from a Supabase error. */
export function isWaaiioDeliveryRefusal(err: { message?: string | null } | null | undefined): boolean {
  return waaiioDeliveryRefusalMessage(err) !== null;
}

/** The shop-facing text for a Waaiio Delivery refusal from the orders guards, or null for any other error. */
export function waaiioDeliveryRefusalMessage(err: { message?: string | null } | null | undefined): string | null {
  const m = err?.message ?? '';
  if (m.includes("A paid Waaiio Delivery order can't go back to pending.")) return WDJ_COPY.noBackToPending;
  return m.includes(WDJ_COPY.deliveredByWaaiio) ? WDJ_COPY.deliveredByWaaiio : null;
}
