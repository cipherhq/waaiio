/**
 * The shop's payment-fee switch (requirements F1, F2, F3, F4, F7, F53, S10, S24, S30; M706).
 *
 * GET  — what the settings section shows: whether the section appears at all, whether the fee is
 *        on, why it cannot be turned on, the worked example at this shop's own plan rate, and
 *        whether the dashboard notice should be shown.
 * PUT  — turn it on or off. Turning it on requires the tick.
 *
 * Every check lives here because the switch table grants the owner's browser no write (M706). The
 * owner can read its own row and nothing else, so these checks are not advisory: there is no other
 * way to write the switch.
 *
 * Nothing in this route can switch a fee on today. No country carries an "allowed" reading (B5),
 * so `isCustomerFeeOpen` is false for every shop and PUT refuses every attempt to enable. That is
 * the point, and `lib/__tests__/customer-fee-shop-route.test.ts` pins it on both verbs: enabling
 * with the current statement version is refused and writes nothing while no country is open, and
 * disabling succeeds regardless.
 *
 * S23: the country's own settings never leave the server. The answer carries the finished example
 * figures and a reason, never a rate, a threshold or a country's open state.
 */

import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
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
  CUSTOMER_FEE_LOCK_TEXT,
  CUSTOMER_FEE_STATEMENT,
  CUSTOMER_FEE_STATEMENT_VERSION,
  buildCustomerFeeExample,
  customerFeeRouteFor,
  minorUnitsPerMajor,
  CUSTOMER_FEE_SAVE_FAILED,
  CUSTOMER_FEE_OWN_ACCOUNT_WARNING,
  type CustomerFeeExample,
  type CustomerFeeLockReason,
} from '@/lib/payments/customerFeeShop';

type Context = { params: Promise<{ id: string }> };

const respond = (body: unknown, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });

/** The business columns both verbs need. */
const BUSINESS_COLUMNS =
  'id, country_code, subscription_tier, trial_ends_at, custom_fee_percentage, custom_fee_flat, metadata';

interface OwnedBusiness {
  id: string;
  country_code: string | null;
  subscription_tier: string | null;
  custom_fee_percentage: number | string | null;
  custom_fee_flat: number | string | null;
  metadata: Record<string, unknown> | null;
}

/** Login and ownership, exactly as the tax-settings route does it. */
async function authorize(context: Context) {
  const { id } = await context.params;
  const db = await createClient();
  const { data: { user } } = await db.auth.getUser();
  if (!user) return { response: respond({ error: 'Unauthorized' }, 401) };
  const { data: business, error } = await db.from('businesses')
    .select(BUSINESS_COLUMNS).eq('id', id).eq('owner_id', user.id).maybeSingle();
  if (error) return { response: respond({ error: 'Unable to load business' }, 503) };
  if (!business) return { response: respond({ error: 'Forbidden' }, 403) };
  return { db, user, business: business as unknown as OwnedBusiness };
}

const toNumberOrNull = (v: number | string | null): number | null =>
  v === null || v === undefined ? null : Number(v);

/**
 * What the shop may do, worked out from the versioned settings, its credential, its tax setting
 * and its plan. `available: false` means a closed country, where the section is not shown at all
 * (F4); every other refusal is shown with its reason.
 */
interface Eligibility {
  available: boolean;
  lock: CustomerFeeLockReason | null;
  example: CustomerFeeExample | null;
  /**
   * How the browser is to read the example's figures. Sent with it, rather than worked out again
   * in the browser, so one place decides both the amounts and the units they are in: a second
   * derivation is how a hundred-fold money error gets onto a screen.
   */
  money: { currency: string; unitsPerMajor: number } | null;
  /** The approved extra line for a shop on its own Paystack account, or null (section 2.9). */
  ownAccountWarning: string | null;
}

async function resolveEligibility(business: OwnedBusiness): Promise<Eligibility> {
  /**
   * `available` is whether the section appears at all. A closed country shows nothing (F4), and
   * so does a read that leaves the country's own state unknown: until the settings have been
   * read this shop may be in a closed country, and "We could not check this just now" in a
   * country that was never open is a section the requirement says should not be there.
   * `unknownCountry` marks those reads. Raised by review on PR #1589.
   */
  const shut = (lock: CustomerFeeLockReason, unknownCountry = false): Eligibility => ({
    available: lock !== 'country_closed' && !unknownCountry,
    lock,
    example: null,
    money: null,
    ownAccountWarning: null,
  });

  const service = createServiceClient();

  // The versioned settings, read the same way a payment start reads them. Admin-only by row
  // security, so this is the service client's read and never the browser's (S23).
  const { data: configVer, error: configErr } = await service
    .from('platform_config_versions')
    .select('config_snapshot')
    .lte('effective_from', new Date().toISOString())
    .order('effective_from', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (configErr || !configVer?.config_snapshot) return shut('unreadable', true);
  const snapshot = configVer.config_snapshot as CustomerFeeConfigSnapshot & FeeConfigSnapshot;

  const country = business.country_code;
  const entry = resolveCustomerFeeCountry(snapshot, country);
  // Nothing recorded for the country, or its reading does not say "allowed": the shop sees nothing.
  if (!entry || entry.open !== true || entry.reading?.verdict !== 'allowed') {
    return shut('country_closed');
  }

  // Which processor actually takes the money. The classification below says how the shop's
  // account is arranged, not who processes it, so a shop with no credentials of its own
  // classifies as `platform` whatever the country's processor is. v1 reaches Paystack only
  // (S16), so the processor is checked first and both must agree — the same order, and the same
  // authority, as `isSharedPlatformPaystackCompatible` (`lib/payments/saved-card-compat.ts:165`).
  // Raised by review on PR #1589.
  const resolvedGateway = await resolveBusinessGateway(service, business.id);
  if (!resolvedGateway.gateway) return shut('unreadable');
  if (resolvedGateway.gateway !== 'paystack') return shut('route_unsupported');

  // How this shop is paid. Only the classification is read: the routing resolver also returns
  // decrypted provider secrets, which have no business anywhere near a settings answer.
  const { classification } = await classifyBusinessPaymentCredential(service, business.id);
  if (classification === 'error' || classification === 'ambiguous') return shut('unreadable');
  const route = customerFeeRouteFor(classification);
  if (route === null) return shut('route_unsupported');
  if (!isCustomerFeeOpen(snapshot, country, route)) return shut('route_closed');

  // A shop that adds tax to its sales is out of v1 (F30). A missing row means no tax.
  const { data: tax, error: taxErr } = await service
    .from('merchant_tax_settings').select('enabled').eq('business_id', business.id).maybeSingle();
  if (taxErr) return shut('unreadable');
  if (tax?.enabled === true) return shut('tax_enabled');

  let currency: string;
  try {
    await loadCountries();
    currency = getCurrencyCode(country as CountryCode);
  } catch {
    return shut('unreadable');
  }
  const unitsPerMajor = minorUnitsPerMajor(currency);
  if (unitsPerMajor === null) return shut('currency_unsupported');

  const tier = (business.subscription_tier || 'free') as SubscriptionTier;
  let isInTrial: boolean;
  try {
    isInTrial = await resolveTrialStatus(service, business.id, tier);
  } catch {
    return shut('unreadable');
  }

  const example = buildCustomerFeeExample({
    entry,
    currency,
    tier,
    isInTrial,
    customFeePercentage: toNumberOrNull(business.custom_fee_percentage),
    customFeeFlat: toNumberOrNull(business.custom_fee_flat),
    country,
    route,
    snapshot,
  });
  // No figure is ever guessed: an unresolvable plan rate locks the switch rather than showing a
  // number the shop would act on (F53, F14).
  if (!example.ok) return shut('unreadable');

  const { ok: _ok, ...figures } = example;
  return {
    available: true,
    lock: null,
    example: figures,
    money: { currency, unitsPerMajor },
    ownAccountWarning: route === 'byo' ? CUSTOMER_FEE_OWN_ACCOUNT_WARNING : null,
  };
}

/** The switch row and whether the fee has ever been on (S24, S30). */
async function readState(businessId: string) {
  const service = createServiceClient();
  const [{ data: row, error: rowErr }, { count, error: historyErr }] = await Promise.all([
    service.from('customer_fee_shop_settings')
      .select('enabled, statement_version, accepted_at').eq('business_id', businessId).maybeSingle(),
    service.from('customer_fee_shop_changes')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', businessId).eq('now_enabled', true),
  ]);
  if (rowErr || historyErr) return null;
  return {
    enabled: row?.enabled === true,
    statementVersion: row?.statement_version ?? null,
    acceptedAt: row?.accepted_at ?? null,
    hasBeenOn: (count ?? 0) > 0,
  };
}

export async function GET(_request: NextRequest, context: Context) {
  const access = await authorize(context);
  if (access.response) return access.response;
  const business = access.business!;

  const [eligibility, state] = await Promise.all([
    resolveEligibility(business),
    readState(business.id),
  ]);
  if (!state) return respond({ error: 'Unable to load the payment fee setting' }, 503);

  // The notice (F56, S30): only where the shop could actually turn it on, only while it is off and
  // has never been on, and only until the owner has closed it. The server decides, so no country
  // setting reaches the browser.
  const dismissed = business.metadata?.customer_fee_notice_dismissed === true;
  const showNotice = eligibility.available && eligibility.lock === null
    && !state.enabled && !state.hasBeenOn && !dismissed;

  return respond({
    available: eligibility.available,
    ...state,
    lock: eligibility.lock
      ? { reason: eligibility.lock, message: CUSTOMER_FEE_LOCK_TEXT[eligibility.lock] }
      : null,
    example: eligibility.example,
    money: eligibility.money,
    ownAccountWarning: eligibility.ownAccountWarning,
    statement: { version: CUSTOMER_FEE_STATEMENT_VERSION, text: CUSTOMER_FEE_STATEMENT },
    showNotice,
  });
}

export async function PUT(request: NextRequest, context: Context) {
  const access = await authorize(context);
  if (access.response) return access.response;
  const business = access.business!;
  const user = access.user!;

  let body: unknown;
  try { body = await request.json(); }
  catch { return respond({ error: 'Invalid request' }, 400); }
  const payload = (body ?? {}) as { enabled?: unknown; statementVersion?: unknown };
  if (typeof payload.enabled !== 'boolean') {
    return respond({ error: 'Say whether the payment fee should be on or off' }, 400);
  }
  const enabled = payload.enabled;

  // The tick (F3). Only the current statement counts: an older version in a stale browser tab is
  // an agreement to words that have since changed, so it is refused rather than accepted.
  if (enabled && payload.statementVersion !== CUSTOMER_FEE_STATEMENT_VERSION) {
    return respond({ error: 'Please tick the statement to turn this on' }, 400);
  }

  // Turning it ON must pass every check. Turning it OFF never may be blocked: a shop that has
  // somehow ended up on in a country that has since closed must always be able to stop.
  if (enabled) {
    const eligibility = await resolveEligibility(business);
    if (!eligibility.available || eligibility.lock !== null) {
      const lock = eligibility.lock ?? 'country_closed';
      return respond({
        error: CUSTOMER_FEE_LOCK_TEXT[lock],
        lock: { reason: lock, message: CUSTOMER_FEE_LOCK_TEXT[lock] },
      }, 409);
    }
  }

  // One database step writes the switch and its history row, or neither (S24).
  const { error } = await createServiceClient().rpc('svc_customer_fee_set_shop_switch', {
    p_business_id: business.id,
    p_changed_by: user.id,
    p_enabled: enabled,
    p_statement_version: enabled ? CUSTOMER_FEE_STATEMENT_VERSION : null,
  });
  if (error) {
    // F3: if the record cannot be saved, nothing changed and the owner is told so plainly.
    return respond({ error: CUSTOMER_FEE_SAVE_FAILED }, 503);
  }

  const state = await readState(business.id);
  if (!state) return respond({ enabled });
  return respond(state);
}
