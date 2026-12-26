/**
 * The pass-on payment fee calculator (requirements F9, F10, F11; S4, S20).
 *
 * When a shop asks its customer to cover the payment fee, this works out the one extra line the
 * customer pays. It is the ONLY place that line is worked out; every payment start calls it
 * (S4). It is pure: no database, no cache, no clock, no logging (S20 — it never sees a customer
 * detail, so it cannot leak one), and it never throws.
 *
 * What the line must achieve (F10): the smallest amount, in whole steps of the country's
 * rounding unit, that leaves the shop with AT LEAST the goods amount once the gateway has taken
 * its cut at the standard local-card price and Waaiio has taken its own fee. The gateway also
 * charges on the added line, so the line has to cover the charge on itself.
 *
 *   customer pays  T = goods + line
 *   gateway takes  G(T)                      — estimated at the standard local-card price
 *   Waaiio takes   P                         — on the GOODS AMOUNT ONLY (F11, Q13)
 *   shop keeps     T − G(T) − P  ≥  goods    ⟺  line ≥ G(goods + line) + P
 *
 * So the answer is the least multiple of the rounding unit that is a fixed point of
 * `line ≥ G(goods + line) + P`. Iterating upwards from `G(goods) + P` reaches that fixed point
 * from below, and because `G` is non-decreasing the two neighbour checks at the end establish
 * minimality over every multiple of the unit, not just the neighbours.
 *
 * How fast it converges depends on the gateway's percentage, and NOT every percentage under 100
 * converges inside the iteration budget: the closer the percentage gets to 100, the more steps
 * the fixed point needs, and from roughly 88% upwards it is not reached at all and every payment
 * would fail. So the settings validator refuses an implausible percentage up front
 * (MAX_GATEWAY_PERCENTAGE below), which is the point of exporting it for save-time refusal, and
 * the loop still carries a bounded iteration count that reports a calculator error rather than
 * spinning. At any percentage the settings allow, three or four steps is normal.
 *
 * Everything is in the currency's smallest unit, as integers, so no fraction of a unit is ever
 * lost. The caller converts.
 *
 * Two things this deliberately does NOT do:
 *   - It does not resolve Waaiio's own fee. The caller passes `platformFeeMinor`, already worked
 *     out on the goods amount by `calculateFee`. Resolving it twice is the two-function trap this
 *     avoids, and it keeps the one money rule (fee on goods only) in one place.
 *   - It does not decide whether a fee applies at all. Country, money route, plan, tax, provider
 *     and payment kind are the caller's checks.
 */

/**
 * The standard local-card price of one gateway, per country (S11). Minor units throughout.
 *
 * Shape matches how card gateways publish their price: a percentage, a flat part that is waived
 * on small payments, and a ceiling. Any of the three may be absent for a given country.
 */
export interface GatewayPrice {
  /** Percentage of the charged total, 0 to under 100. Up to three decimal places. */
  percentage: number;
  /** The flat part, in minor units. 0 for none. */
  flatMinor: number;
  /**
   * The flat part is not charged when the charged total is strictly below this, in minor units.
   * 0 means the flat part always applies.
   */
  flatWaivedBelowMinor: number;
  /** Ceiling on the whole gateway fee, in minor units. `null` for no ceiling. */
  capMinor: number | null;
}

export interface CustomerFeeInputs {
  /** What the customer owes the shop, before the line. Minor units, integer, 0 or more. */
  goodsMinor: number;
  /**
   * Waaiio's own fee for this payment, worked out on the GOODS AMOUNT ONLY (F11).
   * Minor units, integer, 0 or more.
   */
  platformFeeMinor: number;
  /** The standard local-card price for the country the shop is paid in. */
  gatewayPrice: GatewayPrice;
  /**
   * The step the line is rounded up to, in minor units (S11). A whole currency unit is 100 where
   * the minor unit is a hundredth. Integer, 1 or more. Never hard-coded: it is a country setting,
   * so a later country never inherits another's rounding.
   */
  roundingUnitMinor: number;
}

/**
 * The four codes F14/S26 report when no line could be worked out.
 *
 * `read_failed` belongs to the caller: it is raised when the settings read itself fails, before
 * this function is reached, so `computeCustomerFee` never returns it. It lives here so there is
 * one list of codes and no second one is invented at the call sites.
 */
export type CustomerFeeFailureCode =
  | 'setting_missing'
  | 'setting_invalid'
  | 'read_failed'
  | 'calculator_error';

export interface CustomerFeeAmounts {
  /** The line the customer pays, in minor units. A whole number of rounding units. */
  customerFeeMinor: number;
  /** goodsMinor + customerFeeMinor: what the customer is charged, in minor units. */
  totalMinor: number;
  /** The estimated gateway fee on `totalMinor`, in minor units. */
  gatewayFeeMinor: number;
  /**
   * totalMinor − gatewayFeeMinor − platformFeeMinor, in minor units. Never below `goodsMinor`,
   * and never a whole rounding unit above it (F10).
   */
  shopKeepsMinor: number;
}

export type CustomerFeeResult =
  | ({ ok: true } & CustomerFeeAmounts)
  | { ok: false; code: Exclude<CustomerFeeFailureCode, 'read_failed'> };

/** Percentages are scaled to integers by this much, so three decimal places stay exact. */
const PERCENT_SCALE = 1000;

/**
 * The largest charged total this works with. Above it the integer arithmetic below could lose
 * precision, so the calculator refuses rather than return a wrong figure.
 * (limit × 100 × PERCENT_SCALE stays well inside an exact integer: 9e9 × 1e5 = 9e14, against a
 * safe-integer ceiling of about 9.007e15.)
 */
const MAX_TOTAL_MINOR = 9_000_000_000;

/** Iterations before the fixed point is called unreachable. Three or four are normal. */
const MAX_ITERATIONS = 64;

/**
 * The highest gateway percentage the settings will accept, as a percentage.
 *
 * This is a sanity bound, not a price: no card scheme or acquirer anywhere charges a local-card
 * rate in double digits, so 20 is several times the worst real rate and cannot refuse a genuine
 * setting. It is also deep inside the region where the fixed point is reached quickly: the line
 * converges geometrically in the percentage, so at 20% it settles in a handful of steps, against
 * a measured failure onset around 88%. Refusing above it at save time is what stops a mis-set
 * country from failing on every single payment instead of once, at the save.
 */
export const MAX_GATEWAY_PERCENTAGE = 20;

const isWholeAtLeast = (n: unknown, min: number): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= min;

/**
 * The gateway's estimated fee on a charged total, in minor units.
 *
 * Rounded to the nearest minor unit, halves up, before the flat part is added and the ceiling
 * applied. Exported because the fee line and the shop's share must be worked out from the same
 * estimate, and because the splits and reports quote it.
 *
 * Assumes a price already checked by `gatewayPriceProblem`.
 */
export function estimateGatewayFeeMinor(totalMinor: number, price: GatewayPrice): number {
  if (totalMinor <= 0) return 0;
  const scaled = Math.round(price.percentage * PERCENT_SCALE);
  // Half-up on exact integers: no floating-point tie to land the wrong way.
  const percentPart = Math.floor(
    (totalMinor * scaled + (100 * PERCENT_SCALE) / 2) / (100 * PERCENT_SCALE),
  );
  const flatPart = totalMinor < price.flatWaivedBelowMinor ? 0 : price.flatMinor;
  const fee = percentPart + flatPart;
  return price.capMinor !== null && fee > price.capMinor ? price.capMinor : fee;
}

/**
 * Why a gateway price cannot be used, or `null` when it can.
 * Exported so the settings writers and the admin screen can refuse a bad price on save, rather
 * than letting a payment start discover it.
 */
export function gatewayPriceProblem(price: unknown): string | null {
  if (!price || typeof price !== 'object') return 'gateway price must be an object';
  const p = price as Partial<GatewayPrice>;
  if (typeof p.percentage !== 'number' || !Number.isFinite(p.percentage)) {
    return 'percentage must be a number';
  }
  // 100% or more has no fixed point at all (the line would have to cover a charge as large as
  // itself), and well below 100 the fixed point stops being reachable inside the iteration budget,
  // so a percentage above the sanity bound is refused here rather than failing on every payment.
  if (p.percentage < 0 || p.percentage > MAX_GATEWAY_PERCENTAGE) {
    return `percentage must be between 0 and ${MAX_GATEWAY_PERCENTAGE}`;
  }
  if (Math.abs(p.percentage * PERCENT_SCALE - Math.round(p.percentage * PERCENT_SCALE)) > 1e-6) {
    return 'percentage must have at most three decimal places';
  }
  if (!isWholeAtLeast(p.flatMinor, 0)) return 'flat part must be a whole number of minor units';
  if (!isWholeAtLeast(p.flatWaivedBelowMinor, 0)) {
    return 'flat-part threshold must be a whole number of minor units';
  }
  if (p.capMinor !== null && !isWholeAtLeast(p.capMinor, 0)) {
    return 'cap must be null or a whole number of minor units';
  }
  return null;
}

/**
 * The payment fee line for one payment, or the reason there is none.
 *
 * Never throws: a caller that gets `ok: false` lets the payment go ahead with no line and reports
 * the code (F14, S26).
 */
export function computeCustomerFee(inputs: CustomerFeeInputs | null | undefined): CustomerFeeResult {
  if (!inputs || typeof inputs !== 'object') return { ok: false, code: 'setting_missing' };

  const { goodsMinor, platformFeeMinor, gatewayPrice, roundingUnitMinor } = inputs;

  if (gatewayPrice === undefined || gatewayPrice === null) {
    return { ok: false, code: 'setting_missing' };
  }
  if (gatewayPriceProblem(gatewayPrice) !== null) return { ok: false, code: 'setting_invalid' };
  if (!isWholeAtLeast(roundingUnitMinor, 1)) return { ok: false, code: 'setting_invalid' };
  if (!isWholeAtLeast(goodsMinor, 0)) return { ok: false, code: 'setting_invalid' };
  if (!isWholeAtLeast(platformFeeMinor, 0)) return { ok: false, code: 'setting_invalid' };
  if (goodsMinor > MAX_TOTAL_MINOR) return { ok: false, code: 'setting_invalid' };

  // A sale of nothing is not a payment, and reporting it as one would be the single path where
  // the returned shop share is not a true statement: with a platform fee the documented identity
  // gives the shop a negative share, not the zero this used to return. Refuse it instead.
  if (goodsMinor === 0) return { ok: false, code: 'setting_invalid' };

  const ceilToUnit = (n: number) => Math.ceil(n / roundingUnitMinor) * roundingUnitMinor;
  /** What the line must be at least, if it were this big: G(goods + line) + P. */
  const needed = (line: number) =>
    estimateGatewayFeeMinor(goodsMinor + line, gatewayPrice) + platformFeeMinor;

  let line = ceilToUnit(needed(0));
  let settled = false;
  for (let i = 0; i < MAX_ITERATIONS; i += 1) {
    const next = ceilToUnit(needed(line));
    if (next <= line) {
      settled = true;
      break;
    }
    line = next;
    if (goodsMinor + line > MAX_TOTAL_MINOR) return { ok: false, code: 'calculator_error' };
  }
  if (!settled) return { ok: false, code: 'calculator_error' };

  // Prove what was asked for, rather than trust the loop: the line covers both fees, and one
  // rounding unit less would not (F10). Either failing is a defect in this function, not bad
  // input, so it reports as a calculator error and the payment goes on without a line.
  if (line < needed(line)) return { ok: false, code: 'calculator_error' };
  if (line >= roundingUnitMinor && line - roundingUnitMinor >= needed(line - roundingUnitMinor)) {
    return { ok: false, code: 'calculator_error' };
  }

  const totalMinor = goodsMinor + line;
  if (totalMinor > MAX_TOTAL_MINOR) return { ok: false, code: 'calculator_error' };
  const gatewayFeeMinor = estimateGatewayFeeMinor(totalMinor, gatewayPrice);

  return {
    ok: true,
    customerFeeMinor: line,
    totalMinor,
    gatewayFeeMinor,
    shopKeepsMinor: totalMinor - gatewayFeeMinor - platformFeeMinor,
  };
}
