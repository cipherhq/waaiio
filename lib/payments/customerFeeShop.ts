/**
 * The shop's side of the pass-on payment fee: whether a shop may turn it on, the statement it
 * ticks, and the worked example it is shown (requirements F1, F2, F3, F4, F7, F53, S10, S30; M706).
 *
 * Everything here is pure. The route does the reading and the writing; this module decides,
 * from values already read, whether the switch is available and what the example comes to. That
 * split is deliberate: the decision is the part worth testing exhaustively, and the hardest thing
 * to be sure of by reading a route handler.
 *
 * ## The unit boundary
 *
 * This module is where the two money representations in the codebase meet, and both reviewers of
 * the calculator called that out as the most dangerous line in the whole build:
 *
 *   - `calculateFee` works in MAJOR units (naira, dollars) and rounds to two decimal places.
 *   - `computeCustomerFee` works in MINOR units (kobo, cents) as whole numbers.
 *
 * A missed conversion between them is a hundred-fold money error that nothing downstream would
 * notice. So the conversion happens in exactly one place in this file, `platformFeeMinorForGoods`,
 * the factor comes from the currency rather than a constant, and a currency whose factor is not
 * known is refused outright instead of assumed to be a hundredth. `customer-fee-shop.test.ts`
 * pins a real conversion end to end and checks that every currency Waaiio supports has a factor.
 *
 * ## Why the shop's own fee is never passed in from outside
 *
 * `computeCustomerFee` takes Waaiio's fee as a number and cannot tell whether the caller worked it
 * out on the goods amount or on something larger. Nothing in its signature prevents a caller
 * passing a fee that already includes delivery, which would quietly overcharge the customer. Here
 * the fee is derived inside the same function as the goods amount it belongs to, from that same
 * number, so there is no argument a caller could get wrong (F11).
 */

import type { SubscriptionTier } from '@/lib/constants';
import { calculateFee, type FeeBasis, type FeeConfigSnapshot } from './calculateFee';
import {
  computeCustomerFee,
  type CustomerFeeFailureCode,
  type GatewayPrice,
} from './customerFee';
import type { CustomerFeeCountry, CustomerFeeRoute } from './customerFeeSettings';

/**
 * The statement the owner ticks to turn the fee on, and its version (F3).
 *
 * The version is recorded with every change (M706), so it must never be bumped without changing
 * the text, and the text must never change without bumping the version: a stored version is a
 * claim about exactly which words someone agreed to. They live together here for that reason.
 */
export const CUSTOMER_FEE_STATEMENT_VERSION = 1;

/** Version 1 of the statement, approved by the Owner on 2026-12-25 (section 2.9). */
export const CUSTOMER_FEE_STATEMENT =
  'I understand my customers will pay this fee, that they will see it before paying, and that I '
  + 'must return it when I refund them.';

/** Why a shop cannot turn the fee on. `null` means it can. */
export type CustomerFeeLockReason =
  /** The shop's country has no "allowed" reading, or is not open (F4, F6, B5). */
  | 'country_closed'
  /** The shop's country is open but not on the way this shop is paid (S11, S16). */
  | 'route_closed'
  /** The shop adds tax to its sales, which v1 does not cover (F30). */
  | 'tax_enabled'
  /** The shop is paid in a way v1 does not reach at all — Stripe, Connect, Square (S16). */
  | 'route_unsupported'
  /** The shop's currency has no known minor unit, so no figure can be worked out safely. */
  | 'currency_unsupported'
  /** The shop's plan or the settings could not be read, so no figure may be guessed (F53). */
  | 'unreadable';

/**
 * The approved words for each reason (section 2.9). The server sends the words rather than the
 * code so that one place owns the wording and the settings page cannot invent its own.
 */
export const CUSTOMER_FEE_LOCK_TEXT: Record<CustomerFeeLockReason, string> = {
  // A closed country shows the shop nothing at all (F4), so this text is for staff and logs only.
  country_closed: 'This is not available in your country yet.',
  route_closed: 'This is not available yet for the way your payments are set up.',
  tax_enabled: 'This is not available yet for shops that add tax to their sales.',
  route_unsupported: 'This is not available yet for the way your payments are set up.',
  currency_unsupported: 'This is not available yet for the way your payments are set up.',
  unreadable: 'We could not check this just now. Please try again.',
};

/**
 * How many minor units make one major unit, by currency.
 *
 * An allowlist, not a calculation. Every currency Waaiio supports today is a hundredth, but
 * writing `100` into the conversion would be the same mistake as hard-coding naira rounding: the
 * first currency that is not a hundredth would be out by a hundred times with nothing to catch it.
 * A currency that is not listed is refused (`currency_unsupported`), and the test checks that
 * every currency in `COUNTRIES` appears here, so adding a country without a factor fails a test
 * rather than mis-converting someone's money.
 */
const MINOR_UNITS_PER_MAJOR: Readonly<Record<string, number>> = {
  NGN: 100,
  GHS: 100,
  USD: 100,
  GBP: 100,
  CAD: 100,
};

/** The factor for one currency, or `null` when it is not known. */
export function minorUnitsPerMajor(currency: string | null | undefined): number | null {
  if (typeof currency !== 'string') return null;
  return MINOR_UNITS_PER_MAJOR[currency.toUpperCase()] ?? null;
}

/**
 * The rest of the approved shop wording (section 2.9), kept here beside the statement and the
 * lock text so that one module owns every word the shop is shown. A screen that writes its own
 * version of one of these is a wording change the Owner never approved.
 */
export const CUSTOMER_FEE_SWITCH_LABEL = 'Ask customers to pay the payment fee';

export const CUSTOMER_FEE_HELP_TEXT =
  'When this is on, your customer sees a payment fee added to their total before they pay. It is '
  + 'an estimate of the fees on a normal local card. Foreign cards cost more, and you pay the '
  + 'difference. If a payment costs less, you keep the difference. The fee follows your plan, so '
  + 'if your plan changes, what your customers pay changes too.';

/** What the section says the switch is doing right now (F1). */
export const CUSTOMER_FEE_STATE_TEXT = {
  on: 'On. Your customers pay the fee.',
  off: 'Off. The fees come out of your sales.',
} as const;

/**
 * F30: the switch is on and the shop has since turned tax on. Without this the screen would show
 * "On. Your customers pay the fee." beside the tax refusal — two contradictory statements about
 * the same money. Approved wording, section 2.9. Raised by review on PR #1591.
 */
export const CUSTOMER_FEE_PAUSED_TEXT =
  'Paused while you add tax to your sales. Your customers are not paying the fee.';

/** Shown to a shop on its own Paystack account before it switches on. */
export const CUSTOMER_FEE_OWN_ACCOUNT_WARNING =
  'If your Paystack account already adds charges for customers, turn that off first. Otherwise '
  + 'customers may be charged twice.';

/** The one message for a save that did not happen (F3). */
export const CUSTOMER_FEE_SAVE_FAILED =
  'We could not save this, so nothing has changed. Please try again.';

/** The dashboard notice (F56). Its figure is the shop's own, so the text takes it as a word. */
export const CUSTOMER_FEE_NOTICE = {
  title: 'The payment fee is off.',
  body: (feeOnExample: string, exampleSale: string) =>
    `Payment fees come out of your sales. You can ask your customers to pay them instead: about ${feeOnExample} on a ${exampleSale} sale.`,
  turnOn: 'Turn it on',
  notNow: 'Not now',
} as const;

/**
 * How a shop's payment credential classification maps to the money routes a country opens one at
 * a time (S11).
 *
 * `connect`, `ambiguous` and `error` map to nothing: v1 reaches only the three Paystack shapes
 * (S16), and an unclear credential is never treated as a known route.
 */
export function customerFeeRouteFor(
  classification: string | null | undefined,
): CustomerFeeRoute | null {
  switch (classification) {
    case 'platform': return 'platform';
    case 'platform_subaccount': return 'platform_split';
    case 'byo': return 'byo';
    default: return null;
  }
}

/** What the shop's switch currently is. */
export interface CustomerFeeShopState {
  enabled: boolean;
  statementVersion: number | null;
  acceptedAt: string | null;
  /** Whether it has ever been on, from the change history (S24, S30). */
  hasBeenOn: boolean;
}

/** The worked example a shop is shown before and after turning the fee on (F2). */
export interface CustomerFeeExample {
  /** The example sale, in minor units: the country's own figure, never a built-in one (S11). */
  goodsMinor: number;
  /** What the customer would pay on top. */
  customerFeeMinor: number;
  /** What the customer would be charged in total. */
  totalMinor: number;
  /** Waaiio's own fee on this sale, worked out on the goods amount only (F11). */
  platformFeeMinor: number;
  /** The estimated gateway fee on the whole charged total. */
  gatewayFeeMinor: number;
  /** What the shop would keep. */
  shopKeepsMinor: number;
}

export type CustomerFeeExampleResult =
  | ({ ok: true } & CustomerFeeExample)
  | { ok: false; code: CustomerFeeFailureCode };

/** The country's stored price, in the shape the calculator takes. */
export function gatewayPriceFromCountry(entry: CustomerFeeCountry): GatewayPrice {
  return {
    percentage: entry.price.percentage,
    flatMinor: entry.price.flat_minor,
    flatWaivedBelowMinor: entry.price.flat_waived_below_minor,
    capMinor: entry.price.cap_minor,
  };
}

/** What the example needs to know about the shop, all of it already read by the caller. */
export interface CustomerFeeExampleInputs {
  entry: CustomerFeeCountry;
  currency: string;
  tier: SubscriptionTier;
  isInTrial: boolean;
  customFeePercentage: number | null;
  customFeeFlat: number | null;
  /** The shop's country, pinned the same way a payment pins it (M689). */
  country: string | null;
  route: CustomerFeeRoute;
  snapshot: FeeConfigSnapshot;
}

/**
 * Waaiio's own fee for one sale, in minor units, worked out on the goods amount only (F11, F53).
 *
 * The only place major units become minor units. `calculateFee` throws on a snapshot it cannot
 * resolve a rate from; the throw is caught by `buildCustomerFeeExample`, which is the one caller.
 */
function platformFeeMinorForGoods(
  goodsMinor: number,
  factor: number,
  inputs: CustomerFeeExampleInputs,
): number {
  const basis: FeeBasis = {
    // The three routes v1 can reach are all `platform` or `byo` to the fee calculator; the fee is
    // the same on every route in any case (Owner, 2026-11-08), so this never changes the figure.
    payment_routing: inputs.route === 'byo' ? 'byo' : 'platform',
    tier: inputs.tier,
    is_in_trial: inputs.isInTrial,
    custom_fee_percentage: inputs.customFeePercentage,
    custom_fee_flat: inputs.customFeeFlat,
    country: inputs.country,
  };
  // MAJOR units in, MAJOR units out. The example is not a sale of any one kind, so no category.
  const goodsMajor = goodsMinor / factor;
  const { feeTotal } = calculateFee(goodsMajor, basis, null, inputs.snapshot);
  // MAJOR back to MINOR. calculateFee has already rounded to two decimal places.
  return Math.round(feeTotal * factor);
}

/**
 * The worked example for one shop at its own current plan rate (F2, F53).
 *
 * Never throws: `calculateFee` throws on an unresolvable plan rate and `computeCustomerFee`
 * reports its own refusals, and both come back as a code the caller reports and shows nothing for.
 * A shop is never shown a guessed figure (F14, F53).
 */
export function buildCustomerFeeExample(
  inputs: CustomerFeeExampleInputs,
): CustomerFeeExampleResult {
  return computeCustomerFeeForGoods(inputs.entry.example_sale_minor, inputs);
}

/**
 * The same chain for one real sale (F8–F11, S3, S4).
 *
 * `buildCustomerFeeExample` is this function at the country's example sale, and a real payment is
 * this function at the amount the customer actually owes. They are deliberately the one piece of
 * code: a shop that is shown an example and then charged by a second, separately written chain
 * would be shown a figure its own payments do not honour. Added for the payment-time writer
 * (slice 6a); the example's behaviour is unchanged.
 *
 * `goodsMinor` is what the customer owes the shop before the line, in minor units. Everything else
 * — the country's price, the shop's plan rate, the rounding unit — comes from `inputs`, so there
 * is no payment-only path through the arithmetic.
 */
export function computeCustomerFeeForGoods(
  goodsMinor: number,
  inputs: CustomerFeeExampleInputs,
): CustomerFeeExampleResult {
  const factor = minorUnitsPerMajor(inputs.currency);
  if (factor === null) return { ok: false, code: 'setting_invalid' };

  let platformFeeMinor: number;
  try {
    platformFeeMinor = platformFeeMinorForGoods(goodsMinor, factor, inputs);
  } catch {
    // An unresolvable plan rate. Not the shop's fault and not something to guess around (F53).
    return { ok: false, code: 'calculator_error' };
  }
  if (!Number.isSafeInteger(platformFeeMinor) || platformFeeMinor < 0) {
    return { ok: false, code: 'calculator_error' };
  }

  const fee = computeCustomerFee({
    goodsMinor,
    platformFeeMinor,
    gatewayPrice: gatewayPriceFromCountry(inputs.entry),
    roundingUnitMinor: inputs.entry.rounding_unit_minor,
  });
  if (!fee.ok) return fee;

  return {
    ok: true,
    goodsMinor,
    customerFeeMinor: fee.customerFeeMinor,
    totalMinor: fee.totalMinor,
    platformFeeMinor,
    gatewayFeeMinor: fee.gatewayFeeMinor,
    shopKeepsMinor: fee.shopKeepsMinor,
  };
}
