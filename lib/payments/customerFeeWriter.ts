/**
 * The payment-time side of the pass-on payment fee: whether this payment carries the line, and
 * how big it is (requirements F1, F5–F8, F14; S3, S4, S7, S10, S11 of #1598@r2).
 *
 * The arithmetic is NOT here. `computeCustomerFeeForGoods` in `customerFeeShop.ts` already works
 * the line out, and the shop's settings screen shows its answer as a worked example. This module
 * decides whether a payment is eligible at all and feeds that one chain the real sale amount, so a
 * shop is charged by the same code that showed it the example. Nothing new computes money here.
 *
 * ## What it refuses, and how
 *
 * Two different outcomes, deliberately not merged:
 *
 *   - **Not eligible** (`{ fee: null }` with no code): the shop's switch is off, its country is
 *     shut, its route is not open, it charges tax, or this is not a payment the feature covers.
 *     The ordinary case for every shop today, and not a failure: nothing is reported.
 *   - **Eligible but unworkable** (`{ fee: null, code }`): the settings could not be read or do
 *     not make sense. The payment still goes ahead without the line and staff are told (F14, S7).
 *     The customer is never blocked and never shown a guess.
 *
 * Both return no line, so a caller that ignores the difference still cannot overcharge anyone.
 *
 * ## Why the credential is classified again
 *
 * A country opens one money route at a time (S11), and the three Paystack shapes are different
 * routes: a shop paid through Waaiio's own account is `platform`, one paid by a Paystack split is
 * `platform_split`. The payment starter's own `platform`/`byo`/`connect` is about which keys sign
 * the request, not how the shop is paid, and it cannot tell the first two apart. Mapping from it
 * would open `platform_split` wherever `platform` was opened. So the credential is classified by
 * the same `classifyBusinessPaymentCredential` the settings screen uses, and the processor is
 * checked first (v1 is Paystack-only, S16) — the same order, and the same authority, as the
 * screen. One extra read, against charging customers in a country that never opened their route.
 *
 * Nothing in this module reaches a browser (S9): it is server-side, and it returns an amount and a
 * code, never a rate, a threshold or a country's open state.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { getCurrencyCode, type CountryCode, type SubscriptionTier } from '@/lib/constants';
import { loadCountries } from '@/lib/countries';
import { resolveTrialStatus } from '@/lib/trial-status';
import { classifyBusinessPaymentCredential } from '@/lib/payments/saved-card-compat';
import { resolveBusinessGateway } from '@/lib/payments/gateway-resolver';
import type { FeeConfigSnapshot } from '@/lib/payments/calculateFee';
import {
  isCustomerFeeOpen,
  resolveCustomerFeeCountry,
  type CustomerFeeConfigSnapshot,
} from '@/lib/payments/customerFeeSettings';
import {
  computeCustomerFeeForGoods,
  customerFeeRouteFor,
  minorUnitsPerMajor,
} from '@/lib/payments/customerFeeShop';
import type { CustomerFeeFailureCode } from '@/lib/payments/customerFee';

/**
 * What one payment needs to be asked about.
 *
 * Deliberately only four things, none of them money settings: the shop, the sale, and whether the
 * payment is a kind the feature covers. Everything else — the country, the plan rate, the trial,
 * the versioned settings — is read in here, after the shop's switch has been checked, so this can
 * be called at the very start of a payment, before the amount the customer is charged is settled.
 * An ineligible shop therefore costs exactly ONE cheap query, which is every shop today.
 */
export interface CustomerFeeWriterInputs {
  businessId: string;
  /** The sale, in MAJOR units: what the customer owes the shop before the line. */
  goodsMajor: number;
  /**
   * Whether this payment is one the feature covers at all (F6). Pass false for a bank transfer, a
   * Waaiio Delivery order or anything else the caller knows the contract excludes: it refuses with
   * no code, because an excluded payment is not a failure.
   */
  eligibleKind?: boolean;
  /**
   * What kind of sale this is, as `payments.transaction_category` records it.
   *
   * The kind rules live in ONE place, `EXCLUDED_CATEGORIES` below, rather than in each caller:
   * five payment starts now ask this question, and a rule copied five times is a rule that will
   * be four-fifths right. A caller that cannot say passes nothing and is judged on the rest.
   */
  transactionCategory?: string | null;
  /**
   * A repeat payment — a subscription, recurring giving, an automatic charge (F27). Never carries
   * a line, and the repeat amount stays the goods amount.
   */
  isRepeat?: boolean;
  /**
   * A versioned settings row the caller has ALREADY read, and will itself use for this payment.
   *
   * Pass it wherever the caller pins its own fee policy from the same settings: otherwise the
   * caller and this function each read "the latest effective version" a moment apart, and a
   * version that becomes effective in between leaves the line pinned against one version and the
   * fee basis against another. Raised in review of 6a. Where it is not passed, the version this
   * function used comes back as `configVersionId` so the caller can check they agree.
   */
  configVersion?: { id: string; snapshot: unknown } | null;
  /**
   * The sale this payment pays, where the caller knows it (S29 of #1598@r6).
   *
   * Every invoice saved in naira, US or Canadian dollars or pounds stores a tax record even with
   * tax off, and so does an order made from an itemised quote. The tax path refuses a payment above
   * that record and saves the payment from a fixed list of columns, so a line on one would stop the
   * customer paying or be lost. Until S29 is built an invoice never carries a line, and an order or
   * booking carries one only when it has no tax record. A caller that passes nothing is judged on
   * the rest, as before.
   */
  entity?: { invoiceId?: string | null; orderId?: string | null; bookingId?: string | null };
}

/**
 * The sale kinds that never carry a line, whatever the shop's switch says.
 *
 * `giving` is here because the Owner's answer to Q11 (F24) makes a gift OPT-IN with the default
 * **No**: a donor has to be asked, once, after choosing the amount, and only a clear yes adds the
 * fee. Nothing asks a donor yet — the question is a surface, built in a later slice — so until it
 * exists the default answer stands and no gift is charged. The day the question is built, the
 * donor's recorded yes is what lifts this exclusion, and nothing else.
 */
const EXCLUDED_CATEGORIES: ReadonlySet<string> = new Set(['giving']);

/**
 * The line for one payment, in MAJOR units, or none.
 *
 * `fee` and `basis` are returned together on purpose: the column and its `fee_basis` key must be
 * written in the same statement or neither (F5, S10), and a caller that spreads this object into
 * one insert cannot write one without the other.
 */
export type CustomerFeeForPayment =
  | { fee: null; code?: CustomerFeeFailureCode }
  | {
      fee: number;
      /** The agreeing `fee_basis` key M709's guard requires beside the column. */
      basis: { customer_fee_amount: number };
      /**
       * The settings version this line was worked out against. A caller that pins its own fee
       * policy from a separately read version compares the two and drops the line if they differ.
       */
      configVersionId: string | null;
    };

const NOT_ELIGIBLE: CustomerFeeForPayment = { fee: null };

/**
 * Whether a line may be pinned to the settings version the caller is about to pin its fee policy
 * to (carry-forward 2 of 6a's review).
 *
 * A separate function, small as it is, because the alternative is three conditions inlined in a
 * 900-line payment starter where nothing can reach them: here the rule is stated once and tested.
 * Unknown on either side is NOT agreement — a line whose version cannot be established is dropped,
 * which is the fail-closed direction.
 */
/**
 * Whether the settings a line was worked out against are STILL the current ones, re-read now
 * (6b, closing the edge both 6a reviewers flagged).
 *
 * `customerFeeVersionAgrees` compares a line's version against one the caller has already read.
 * This asks the question a caller cannot answer from what it holds: has the version moved, or the
 * whole feature been switched off, in the moment between working the line out and writing the row?
 * On any doubt — a read that fails, a gate that is no longer strictly `true`, a version that has
 * moved — the answer is **false**, and the caller drops the line and charges the sale price only.
 *
 * It exists here rather than in one route because the three remaining payment starts each have the
 * same window and must close it the same way.
 */
export async function customerFeePolicyStillCurrent(
  supabase: SupabaseClient,
  lineVersionId: string | null | undefined,
): Promise<boolean> {
  if (!lineVersionId) return false;
  try {
    const { data, error } = await supabase
      .from('platform_config_versions')
      .select('id, config_snapshot')
      .lte('effective_from', new Date().toISOString())
      .order('effective_from', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error || !data?.config_snapshot) return false;
    const snapshot = data.config_snapshot as { fee_policy_enabled?: unknown };
    if (snapshot.fee_policy_enabled !== true) return false;
    return customerFeeVersionAgrees(lineVersionId, (data as { id?: string }).id);
  } catch {
    return false;
  }
}

export function customerFeeVersionAgrees(
  lineVersionId: string | null | undefined,
  pinnedVersionId: string | null | undefined,
): boolean {
  if (!lineVersionId || !pinnedVersionId) return false;
  return lineVersionId === pinnedVersionId;
}

/**
 * Work out this payment's line, reading only what the starter has not already read.
 *
 * Never throws: every read is checked and the one computation that can throw (an unresolvable plan
 * rate inside `calculateFee`) is already caught by the shared chain. A payment is never stopped by
 * this function (F14).
 */
export async function resolveCustomerFeeForPayment(
  supabase: SupabaseClient,
  inputs: CustomerFeeWriterInputs,
): Promise<CustomerFeeForPayment> {
  try {
    if (inputs.eligibleKind === false) return NOT_ELIGIBLE;
    // F27: a subscription, recurring giving or an automatic charge never carries a line, and the
    // repeat amount stays the goods amount.
    if (inputs.isRepeat === true) return NOT_ELIGIBLE;
    if (inputs.transactionCategory && EXCLUDED_CATEGORIES.has(inputs.transactionCategory)) {
      return NOT_ELIGIBLE;
    }
    // S29: an invoice carries no line until the tax-record work is built (see `entity`).
    if (inputs.entity?.invoiceId) return NOT_ELIGIBLE;
    if (!inputs.businessId) return NOT_ELIGIBLE;
    if (!Number.isFinite(inputs.goodsMajor) || inputs.goodsMajor <= 0) return NOT_ELIGIBLE;

    // 1. The shop's own switch. No row means off, which is every shop until its owner turns it on.
    const { data: shop, error: shopErr } = await supabase
      .from('customer_fee_shop_settings')
      .select('enabled')
      .eq('business_id', inputs.businessId)
      .maybeSingle();
    if (shopErr) return { fee: null, code: 'read_failed' };
    if (shop?.enabled !== true) return NOT_ELIGIBLE;

    // 2. The shop, and the versioned settings it is judged against. The settings are read from
    //    `platform_config_versions` directly, exactly as a payment start pins them, and never from
    //    the 60-second settings cache, so closing a country takes effect on the next payment (F8).
    const { data: biz, error: bizErr } = await supabase
      .from('businesses')
      .select('country_code, subscription_tier, custom_fee_percentage, custom_fee_flat')
      .eq('id', inputs.businessId)
      .single();
    if (bizErr || !biz) return { fee: null, code: 'read_failed' };
    const country = biz.country_code as string | null;
    if (!country) return NOT_ELIGIBLE;

    let snapshot: CustomerFeeConfigSnapshot & FeeConfigSnapshot;
    let configVersionId: string | null = null;
    if (inputs.configVersion?.snapshot) {
      // The caller has already read a version and will pin this payment to it: use that one, so
      // there is no second read and no window between them at all.
      snapshot = inputs.configVersion.snapshot as CustomerFeeConfigSnapshot & FeeConfigSnapshot;
      configVersionId = inputs.configVersion.id ?? null;
    } else {
      const { data: configVer, error: configErr } = await supabase
        .from('platform_config_versions')
        .select('id, config_snapshot')
        .lte('effective_from', new Date().toISOString())
        .order('effective_from', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (configErr || !configVer?.config_snapshot) return { fee: null, code: 'read_failed' };
      snapshot = configVer.config_snapshot as CustomerFeeConfigSnapshot & FeeConfigSnapshot;
      configVersionId = (configVer as { id?: string }).id ?? null;
    }

    // Only a v1 payment can carry the line, and nothing else here depends on that being true.
    // A v0 payment works Waaiio's fee out again from scratch at completion, so a line on one would
    // have to be honoured by a second code path; and the v0 rows are written by inserts that pin
    // `amount` to the sale price, which a line would silently contradict. Refusing here is what
    // keeps every other payment start in the codebase unchanged by this slice (S14, M-1).
    // The gate is read as the payment starter reads it: strictly `true`, anything else not v1.
    if ((snapshot as { fee_policy_enabled?: unknown }).fee_policy_enabled !== true) {
      return NOT_ELIGIBLE;
    }

    // The country. Absent, shut, or not an "allowed" reading: closed (F6, S11).
    const entry = resolveCustomerFeeCountry(snapshot, country);
    if (!entry || entry.open !== true || entry.reading?.verdict !== 'allowed') return NOT_ELIGIBLE;

    // 3. The processor, then the route — in that order, as above.
    const resolvedGateway = await resolveBusinessGateway(supabase, inputs.businessId);
    if (!resolvedGateway.gateway) return { fee: null, code: 'read_failed' };
    if (resolvedGateway.gateway !== 'paystack') return NOT_ELIGIBLE;

    const { classification } = await classifyBusinessPaymentCredential(supabase, inputs.businessId);
    if (classification === 'error' || classification === 'ambiguous') {
      return { fee: null, code: 'read_failed' };
    }
    const route = customerFeeRouteFor(classification);
    if (route === null) return NOT_ELIGIBLE;
    if (!isCustomerFeeOpen(snapshot, country, route)) return NOT_ELIGIBLE;

    // 4. A shop that adds tax to its sales is out of v1 (F6). A missing row means no tax.
    const { data: tax, error: taxErr } = await supabase
      .from('merchant_tax_settings')
      .select('enabled')
      .eq('business_id', inputs.businessId)
      .maybeSingle();
    if (taxErr) return { fee: null, code: 'read_failed' };
    if (tax?.enabled === true) return NOT_ELIGIBLE;

    // 5. The currency, and with it the one major/minor factor.
    let currency: string;
    try {
      await loadCountries();
      currency = getCurrencyCode(country as CountryCode);
    } catch {
      return { fee: null, code: 'read_failed' };
    }
    const factor = minorUnitsPerMajor(currency);
    if (factor === null) return { fee: null, code: 'setting_invalid' };

    // 6. The shared chain, at the real sale amount.
    const goodsMinor = Math.round(inputs.goodsMajor * factor);
    const tier = (biz.subscription_tier || 'free') as SubscriptionTier;
    const isInTrial = await resolveTrialStatus(supabase, inputs.businessId, tier);
    const result = computeCustomerFeeForGoods(goodsMinor, {
      entry,
      currency,
      tier,
      isInTrial,
      customFeePercentage: biz.custom_fee_percentage != null ? Number(biz.custom_fee_percentage) : null,
      customFeeFlat: biz.custom_fee_flat != null ? Number(biz.custom_fee_flat) : null,
      country,
      route,
      snapshot,
    });
    if (!result.ok) return { fee: null, code: result.code };

    // MINOR back to MAJOR, rounded here rather than left to the column. `payments.amount` and
    // `customer_fee_amount` are both numeric with two decimal places and round SILENTLY at that
    // scale, so a figure carrying a third place would be changed on the way in with no error
    // raised (S11). The line is a whole number of the country's rounding units, so this division
    // is exact at the scale the column keeps; rounding it explicitly is what makes that a property
    // of this code rather than of the column's type.
    const fee = Math.round((result.customerFeeMinor / factor) * 100) / 100;
    // The column's CHECK is `customer_fee_amount > 0 AND customer_fee_amount < amount`, where
    // `amount` is the whole charged total, goods + line. The upper half therefore holds for any
    // positive goods amount, which the early guard above has already established; what is worth checking
    // here is the lower half, so a refused insert never fails an otherwise good payment.
    if (!Number.isFinite(fee) || fee <= 0) return { fee: null, code: 'calculator_error' };

    // 7. S29: an order or booking with a tax record carries no line yet (see `entity`). Read last,
    //    so a payment with no line — every payment today — never pays for this read.
    const taxRecordTable = inputs.entity?.orderId ? 'orders' : inputs.entity?.bookingId ? 'bookings' : null;
    const taxRecordId = inputs.entity?.orderId || inputs.entity?.bookingId;
    if (taxRecordTable && taxRecordId) {
      const { data: sale, error: saleErr } = await supabase
        .from(taxRecordTable).select('tax_snapshot').eq('id', taxRecordId)
        // Defence in depth: the sale must belong to the shop this line is for.
        .eq('business_id', inputs.businessId).maybeSingle();
      if (saleErr) return { fee: null, code: 'read_failed' };
      if (sale?.tax_snapshot != null) return NOT_ELIGIBLE;
    }

    return { fee, basis: { customer_fee_amount: fee }, configVersionId };
  } catch {
    // Nothing here may stop a payment (F14). An unexpected throw is reported as a read failure.
    return { fee: null, code: 'read_failed' };
  }
}
