/**
 * Late payment part 3 (L3): the approved, shared wording and labels for a late or
 * payment-review payment, used by the return page (F17), the no-second-charge
 * chat guard (F19), the shop alert/email (F20) and the admin list (F21/F24).
 *
 * Words are exactly the Owner-approved texts (r6.1 §7.1: LW3, LW10, LW10r, LW18
 * approved 2026-11-30; LU2, LU5 approved 2026-12-03 Q10c). English only, like
 * today's return page, shop emails and admin texts (r6.1 §6.4 "Languages").
 * This module holds no database or network calls.
 */

/**
 * The reason stored on a late/payment-review record. This must list every value
 * the `late_payments.reason` CHECK allows — M601's original set plus the three
 * `stage2_*` values M607 added — so the type matches the database. The customer-
 * and shop-facing text only ever varies on the first three; the rest map to the
 * neutral "closed"/"second payment" wording (see `lateVariant` / `kindLabel`).
 */
export type LateReason =
  | 'order_closed' | 'paid_by_transfer' | 'paid_online'
  | 'balance_closed' | 'held_marker_closed' | 'pending_order_closed' | 'order_moved_closed'
  | 'two_orders' | 'business_mismatch'
  | 'stage2_real_sale' | 'stage2_taxed' | 'stage2_refused';

export type LateKind = 'late' | 'payment_review' | 'internal_review';
export type LateCustody = 'merchant_own' | 'merchant_split' | 'waaiio_held' | 'unknown';

/** Q6 = A: a late record's customer-facing variant. */
export type LateVariant = 'closed' | 'transfer' | 'online';

/** The three late reasons the customer sees; everything else is payment review / internal. */
export function lateVariant(reason: LateReason): LateVariant {
  if (reason === 'paid_by_transfer') return 'transfer';
  if (reason === 'paid_online') return 'online';
  return 'closed';
}

/**
 * B13: customers are shown a date five working days (Mon–Fri) out from the case.
 * Computed from the record's creation day; weekends are skipped. Deterministic:
 * pass `from` in tests. Returned as e.g. "Monday 22 December".
 */
export function lateDueDate(createdAt: string | Date, locale = 'en-GB'): string {
  const base = typeof createdAt === 'string' ? new Date(createdAt) : createdAt;
  // Work in UTC date terms so the result does not shift with the server clock.
  const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()));
  let added = 0;
  while (added < 5) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) added++;
  }
  return d.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}

/** Customer end sentence D (r6.1 §7.1). */
export function sentenceD(biz: string, date: string): string {
  return `If you don't hear by ${date}, contact *${biz}*.`;
}

/**
 * LU2 custody labels (approved). The "Not known" label is admins only; a shop never
 * sees custody (M601 column grant hides it), so the shop path must not call this with
 * `admin` false for an `unknown` record — guarded by returning null there.
 */
export function custodyLabel(custody: LateCustody, opts: { admin: boolean }): string | null {
  switch (custody) {
    case 'merchant_own': return 'Held by you';
    case 'merchant_split': return 'Shared by the payment company';
    case 'waaiio_held': return 'Held by Waaiio';
    case 'unknown': return opts.admin ? 'Not known' : null;
  }
}

/** LU5 admin list kinds (approved). */
export function kindLabel(kind: LateKind, reason: LateReason): string {
  if (kind === 'payment_review') return 'Payment to check';
  if (kind === 'internal_review') return 'Staff check';
  // kind === 'late'
  return reason === 'order_closed' ? 'Closed order' : 'Second payment';
}

/**
 * LW3 — the return page, late (F17). Heading, body and the browser tab title, by variant.
 * `date` is `lateDueDate(record.created_at)`.
 */
export function lw3(reason: LateReason, p: { ref: string; biz: string; date: string }): { heading: string; body: string; tab: string } {
  const d = sentenceD(p.biz, p.date);
  if (lateVariant(reason) === 'closed') {
    return {
      heading: 'We got your payment, but this order is closed',
      body: `Order ${p.ref} was not confirmed. Please don't pay again. A person has been asked to arrange your refund. ${d}`,
      tab: 'Payment received — order closed',
    };
  }
  const how = reason === 'paid_by_transfer' ? 'by bank transfer' : 'online';
  return {
    heading: 'This order was already paid',
    body: `Order ${p.ref} was already paid ${how} and is not affected. Your second payment also arrived. Please don't pay again. A person has been asked to arrange its refund. ${d}`,
    tab: 'Payment received — order already paid',
  };
}

/** LW18 — payment review, on the return page and instead of a new link in chat (F17/F19). */
export function lw18(p: { ref: string; biz: string; date: string }): string {
  return `We can see a payment for order *${p.ref}* and it is being checked by a person. Please don't pay again. ${sentenceD(p.biz, p.date)}`;
}

/**
 * F17 return-page content for a late / payment-review payment. Late shows LW3's
 * warning heading, body and tab; payment review shows LW18 with a neutral heading
 * and a matching tab. Internal review is never rendered here (page unchanged).
 */
export function returnPageContent(
  kind: 'late' | 'payment_review',
  reason: LateReason,
  p: { ref: string; biz: string; date: string },
): { mark: string; heading: string; body: string; tab: string } {
  if (kind === 'payment_review') {
    return { mark: '', heading: 'Payment received', body: lw18(p), tab: 'Payment received — being checked' };
  }
  const { heading, body, tab } = lw3(reason, p);
  return { mark: '⚠', heading, body, tab };
}

/** The browser tab title for the return page, without needing the due date (F17). */
export function returnPageTab(kind: 'late' | 'payment_review', reason: LateReason): string {
  if (kind === 'payment_review') return 'Payment received — being checked';
  return lateVariant(reason) === 'closed'
    ? 'Payment received — order closed'
    : 'Payment received — order already paid';
}

/**
 * The chat text for a blocked second charge (F19): payment review → LW18; late → LW3's
 * body text for its reason. Bold the order ref for WhatsApp, matching LW18.
 */
export function noSecondChargeChatText(
  kind: 'late' | 'payment_review',
  reason: LateReason,
  p: { ref: string; biz: string; date: string },
): string {
  if (kind === 'payment_review') return lw18(p);
  const { heading, body } = lw3(reason, p);
  return `⚠️ *${heading}*\n\n${body.replace(`Order ${p.ref}`, `Order *${p.ref}*`)}`;
}

/**
 * LW10 / LW10r — the shop alert and email (F20). `amount` is the already-formatted
 * money string (e.g. "₦10,000"). The custody sentence is appended to a late notice
 * exactly as approved; a payment-review notice (LW10r) carries none. The same
 * {title, body} is used for the dashboard alert and the email.
 */
export function shopNoticeWords(
  kind: 'late' | 'payment_review',
  reason: LateReason,
  custody: LateCustody,
  p: { ref: string; amount: string },
): { title: string; body: string } {
  if (kind === 'payment_review') {
    return {
      title: 'Payment to check',
      body: `${p.amount} was paid for order ${p.ref}, but Waaiio could not match it safely, so the order was not confirmed by it. Please don't send goods because of this payment, and don't ask the customer to pay again or promise a refund yet. Waaiio will contact you.`,
    };
  }
  // The custody sentence (approved, LW10): own → Paystack; split/unknown → Waaiio contacts; held → Waaiio holds.
  const custodySentence =
    custody === 'merchant_own'
      ? 'It is in your Paystack account. Please refund it in your Paystack dashboard, then tell Waaiio support.'
      : custody === 'waaiio_held'
        ? 'Waaiio holds this payment and will arrange the refund.'
        : 'Waaiio will contact you to arrange the refund.';
  if (lateVariant(reason) === 'closed') {
    return {
      title: 'Payment for a closed order',
      body: `${p.amount} was paid for order ${p.ref} after it was closed. Please don't send the goods. ${custodySentence}`,
    };
  }
  const how = reason === 'paid_by_transfer' ? 'by bank transfer' : 'online';
  return {
    title: 'Second payment for a paid order',
    body: `Order ${p.ref} was already paid ${how}. A second payment of ${p.amount} arrived. Fulfil the order as normal; only the second payment must be refunded. ${custodySentence}`,
  };
}

/**
 * LU1 — the admin email to the Q8a address (R9: shop name, order reference and amount
 * only; no customer details, no link, no token). `amount` is the formatted money string.
 */
export function adminEmailWords(p: { shop: string; ref: string; amount: string }): { subject: string; text: string } {
  return {
    subject: `Payment for a closed order: ${p.shop}`,
    text: `${p.shop} received a payment of ${p.amount} for order ${p.ref} that cannot be used. See Admin, Late payments.`,
  };
}

// ── Late payment part 4 (L4) words, approved by the Owner 2026-12-13 (Q10b) ──

/** Customer custody sentence C (r6.1 §7.2): who has been asked to arrange the refund. */
export function sentenceC(custody: LateCustody, biz: string): string {
  if (custody === 'merchant_own') return `*${biz}* received the money and has been asked to refund you.`;
  if (custody === 'waaiio_held') return `Waaiio received the money for *${biz}* and has been asked to refund you.`;
  return `*${biz}* and Waaiio have been asked to arrange your refund.`;
}

const howPaid = (reason: LateReason) => (reason === 'paid_by_transfer' ? 'by bank transfer' : 'online');

/**
 * LW2 / LW2r: the one customer message (F16). Late → LW2 by reason and custody;
 * payment review → LW2r (= LW18). `amount` is the formatted money string.
 */
export function customerNoticeText(
  kind: 'late' | 'payment_review',
  reason: LateReason,
  custody: LateCustody,
  p: { ref: string; biz: string; amount: string; date: string },
): string {
  if (kind === 'payment_review') return lw18(p);
  const c = sentenceC(custody, p.biz);
  const d = sentenceD(p.biz, p.date);
  if (lateVariant(reason) === 'closed') {
    return `Your payment of *${p.amount}* for order *${p.ref}* at *${p.biz}* arrived after the order was closed, so it is not confirmed. Please don't pay again. ${c} ${d}`;
  }
  return `Order *${p.ref}* at *${p.biz}* was already paid ${howPaid(reason)} and is not affected. Your second payment of *${p.amount}* also arrived. Please don't pay again. ${c} ${d}`;
}

/** LW5 / LW18: the answer to "I've Paid" for a late or payment-review payment (F18). */
export function ivePaidText(
  kind: 'late' | 'payment_review',
  reason: LateReason,
  custody: LateCustody,
  p: { ref: string; biz: string; date: string },
): string {
  if (kind === 'payment_review') return lw18(p);
  const c = sentenceC(custody, p.biz);
  const d = sentenceD(p.biz, p.date);
  if (lateVariant(reason) === 'closed') {
    return `We found your payment for order *${p.ref}*, but the order is closed. Please don't pay again. ${c} ${d}`;
  }
  return `Order *${p.ref}* was already paid and is not affected. We also found a second payment. Please don't pay again. ${c} ${d}`;
}

/** True once a case is resolved: nothing leaves `refunded` or `closed_by_hand` (S6a). */
export function isResolvedLateState(state: string): boolean {
  return state === 'refunded' || state === 'closed_by_hand';
}

/** LW3d: the return page once the case is resolved (refunded or closed by hand). */
export function resolvedReturnPage(biz: string): { heading: string; body: string; tab: string } {
  return { heading: 'This payment has been settled.', body: `If you have a question, contact ${biz}.`, tab: 'This payment has been settled.' };
}

/**
 * LW3d's words in chat: the answer to "I've Paid" once the case is resolved (refunded or
 * closed by hand), so the customer is not told to tap "I've Paid" again or promised a
 * refund that is already settled. Bold business name as in the r6.1 word table.
 */
export function resolvedChatText(biz: string): string {
  return `This payment has been settled. If you have a question, contact *${biz}*.`;
}

/** LW10o: added to the shop alert and email when the customer sent STOP (Q13 = A). */
export const LW10O = 'This customer asked not to get WhatsApp messages, so please contact them directly.';

/** The custody sentence of LW10, reused by LW11 (approved). */
export function shopCustodySentence(custody: LateCustody): string {
  if (custody === 'merchant_own') return 'It is in your Paystack account. Please refund it in your Paystack dashboard, then tell Waaiio support.';
  if (custody === 'waaiio_held') return 'Waaiio holds this payment and will arrange the refund.';
  return 'Waaiio will contact you to arrange the refund.';
}

/**
 * LW11: the order panel for the shop (F37). `date` is r6.1 §7's `{date}`, "the B13 date":
 * `lateDueDate(record.created_at)`, five working days after the case, as the customer is told.
 */
export function orderPanelText(
  kind: 'late' | 'payment_review',
  reason: LateReason,
  custody: LateCustody,
  p: { amount: string; date: string },
): string {
  if (kind === 'payment_review') return `A payment of ${p.amount} is being checked by Waaiio.`;
  const tail = shopCustodySentence(custody);
  if (lateVariant(reason) === 'closed') return `Payment for a closed order: ${p.amount}, ${p.date}. Not a sale. ${tail}`;
  return `Second payment ${p.amount}, ${p.date}. The order is paid; this payment is not a sale. ${tail}`;
}

/** LW13 / LW13r: a cancelled order with an open case cannot be reopened (F23). */
export function reopenRefusedText(kind: 'late' | 'payment_review'): string {
  return kind === 'payment_review'
    ? 'Waaiio is checking a payment for this order. Please wait for Waaiio to contact you.'
    : 'This order has a payment for a closed order that must be settled first. Ask the customer to place a new order.';
}

/** LU6: the status after a hand-close. */
export const LU6 = 'Closed by hand';

/**
 * The status of a case the provider confirmed refunded (r6.1 F30: "Refunded" only when
 * the provider confirmed it; a hand-close shows LU6, never "Refunded"). Same word as the
 * existing refunded payment status label.
 */
export const REFUNDED_STATUS = 'Refunded';

/** The reopen guard's database error (M622, SQLSTATE WA622), mapped to LW13 / LW13r; null otherwise. */
export function reopenRefusal(err: { code?: string; message?: string } | null | undefined): string | null {
  if (!err) return null;
  const m = /late_payment_reopen_blocked: (late|payment_review)/.exec(err.message || '');
  if (err.code !== 'WA622' && !m) return null;
  return reopenRefusedText(m?.[1] === 'payment_review' ? 'payment_review' : 'late');
}
