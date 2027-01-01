import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { canonicalPublicOrigin } from '@/lib/url';
import { decryptToken } from '@/lib/encryption';
import { isReservedEmailDomain } from '@/lib/bot/flows/shared/user';
import { resolveBusinessGateway } from '@/lib/payments/gateway-resolver';
import { classifyBusinessPaymentCredential, canonicalSavedCardPhone, internalPaymentEmailAlias } from '@/lib/payments/saved-card-compat';
import { paystackByoSplit, paystackMerchantSplit } from '@/lib/payments/paystack-split';
import { storedPaymentChannels, withAlwaysOnPaystackChannels } from '@/lib/payments/payment-channels';
import { mayFallbackFromLegacyPaymentMethodTypes } from '@/lib/payments/stripe-checkout-failure';
import { normalizePaystackGatewayFee, type ProviderVerificationOutcome } from '@/lib/payments/provider-adapters';
import { verifiedProviderConfig } from './web-bank-provider-config';
import { webOrderPageHref } from './shop-url';
import { bankRpc, managedBankAdmissionEnabled, managedScope, type ManagedAccess } from './web-bank-service';

type Gateway = 'paystack' | 'stripe';
type Route = {
  locator_kind: 'none' | 'credential' | 'payout_account'; locator_id: string | null;
  payment_origin: 'platform' | 'connect' | 'byo'; provider_connection_id: string | null;
  payout_destination: string | null; byo_platform_subaccount: string | null; account_identity: string;
};
type Context = {
  attempt_id: string; payment_id: string; revision: number; gateway: Gateway; state: string;
  intent_reference: string; provider_reference: string | null; amount: number; currency: string; account_identity: string;
  locator_kind: Route['locator_kind']; locator_id: string | null; payment_origin: Route['payment_origin'];
  fee_total: number; credential_revision: string | null;
  metadata_connection_id: string | null; payout_destination: string | null; byo_platform_subaccount: string | null;
};
type Attempt = { id: string; business_id: string; order_id: string; payment_id: string; gateway: Gateway; intent_reference: string };
type BoundRoute = { route: Route; gateway: Gateway; headers: Record<string,string>; key: string; live: boolean; providerAccount: string; credentialRevision: string | null };
type Dispatch = { attempt_id: string; payment_id: string; intent_reference: string; amount: number; currency: string; gateway: Gateway;
  route: Route; fee_total: number; deadline: string; customer_id: string; verified_phone: string; verified_email: string | null };
const fields = 'id,business_id,order_id,payment_id,gateway,intent_reference';
const unavailable = (): ProviderVerificationOutcome => ({ status: 'retryable_error', reason: 'managed_provider_unconfirmed' });

async function providerJson(url: string, headers: Record<string,string>, body?: string): Promise<any | null> {
  try {
    const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', headers, body, signal: AbortSignal.timeout(15000), cache: 'no-store', redirect: 'error' });
    if (!response.ok) return null;
    return await response.json();
  } catch { return null; }
}

async function authenticateRoute(gateway: Gateway, route: Omit<Route,'account_identity'>, key: string, credentialConfigId = route.locator_id): Promise<BoundRoute | null> {
  if (!key) return null;
  const config = verifiedProviderConfig(gateway, route.payment_origin === 'platform' ? 'platform' : credentialConfigId || '');
  if (!config) return null;
  const mode = /^(?:sk|rk)_(live|test)_/.exec(key)?.[1];
  if (!mode || (mode === 'live') !== config.live) return null;
  const headers: Record<string,string> = { Authorization: `Bearer ${key}` };
  if (route.payment_origin === 'connect') {
    if (!route.payout_destination) return null;
    headers[gateway === 'paystack' ? 'X-Connect-Account' : 'Stripe-Account'] = route.payout_destination;
  }
  if (gateway === 'stripe') {
    if (route.payment_origin === 'byo') return null; // No certified Stripe BYO split route.
    const account = await providerJson('https://api.stripe.com/v1/account', headers);
    if (account?.id !== config.id || (route.payment_origin === 'connect' && route.payout_destination !== config.id)) return null;
  } else {
    // Documented List Customers integration/domain fields prove the authenticated integration.
    // Discard all customer data immediately. Empty or unsupported account lookup is unavailable.
    const list = await providerJson('https://api.paystack.co/customer?perPage=1', headers);
    const first = Array.isArray(list?.data) ? list.data[0] : null;
    if (list?.status !== true || !Number.isSafeInteger(first?.integration) || String(first.integration) !== config.id
      || first.domain !== (config.live ? 'live' : 'test')) return null;
  }
  const account_identity = route.payment_origin === 'connect' ? route.payout_destination! : gateway === 'stripe' ? config.id : `paystack:${config.id}:${config.live ? 'live' : 'test'}`;
  return { route: { ...route, account_identity }, key, gateway, headers, live: config.live, providerAccount: config.id, credentialRevision: null };
}
const platformKey = (gateway: Gateway) => gateway === 'stripe' ? process.env.STRIPE_SECRET_KEY || '' : process.env.PAYSTACK_SECRET_KEY || '';
const routeMatch = (a: Route, b: Route) => (Object.keys(a) as Array<keyof Route>).every(key => a[key] === b[key]);

async function currentRoute(service: SupabaseClient, businessId: string, gateway: Gateway): Promise<BoundRoute | null> {
  const { classification, credential } = await classifyBusinessPaymentCredential(service, businessId, true);
  let key = platformKey(gateway);
  const route: Omit<Route,'account_identity'> = { locator_kind: 'none', locator_id: null, payment_origin: 'platform', provider_connection_id: null, payout_destination: null, byo_platform_subaccount: null };
  if (classification === 'error' || classification === 'ambiguous' || (credential && credential.gateway !== gateway)) return null;
  if (credential) {
    route.locator_kind = 'credential'; route.locator_id = credential.id;
    if (classification === 'connect') {
      route.payment_origin = 'connect'; route.provider_connection_id = credential.id; route.payout_destination = credential.connect_account_id || null;
    } else if (classification === 'byo') {
      if (gateway !== 'paystack' || !credential.secret_key) return null;
      key = decryptToken(credential.secret_key); route.payment_origin = 'byo'; route.provider_connection_id = credential.id;
      route.byo_platform_subaccount = credential.platform_subaccount_code || null;
    } else if (classification === 'platform_subaccount' && gateway === 'paystack') route.payout_destination = credential.platform_subaccount_code || null;
    else return null;
  } else {
    const biz = await service.from('businesses').select('payout_mode').eq('id', businessId).maybeSingle();
    if (biz.error || !biz.data) return null;
    if (biz.data.payout_mode === 'direct_split') {
      const payout = await service.from('payout_accounts').select('id,gateway,subaccount_code,stripe_account_id')
        .eq('business_id', businessId).eq('is_active', true).maybeSingle();
      if (payout.error || !payout.data || (payout.data.gateway || 'paystack') !== gateway) return null;
      route.locator_kind = 'payout_account'; route.locator_id = payout.data.id; route.provider_connection_id = payout.data.id;
      route.payout_destination = gateway === 'paystack' ? payout.data.subaccount_code : payout.data.stripe_account_id;
      if (!route.payout_destination) return null;
    } else if (biz.data.payout_mode !== 'platform_managed') return null;
  }
  const revision = credential?.web_bank_revision_651 ?? null;
  if (route.locator_kind === 'credential' && !revision) return null;
  const attested = await authenticateRoute(gateway, route, key);
  return attested ? { ...attested, credentialRevision: revision } : null;
}


function contextRoute(c: Context): Route {
  return { locator_kind: c.locator_kind, locator_id: c.locator_id, payment_origin: c.payment_origin,
    provider_connection_id: c.metadata_connection_id, payout_destination: c.payout_destination,
    byo_platform_subaccount: c.byo_platform_subaccount, account_identity: c.account_identity };
}

/** Historical BYO verification may use a rotated key only after attesting the frozen provider account.
 * Keep the original route, locator, split and payment identity for all database evidence. */
async function historicalByoRoute(service: SupabaseClient, businessId: string, gateway: Gateway, frozen: Route): Promise<BoundRoute | null> {
  const old = await service.from('business_payment_credentials')
    .select('id,gateway,secret_key')
    .eq('id', frozen.locator_id).eq('business_id', businessId).eq('gateway', gateway).maybeSingle();
  if (old.error) return null;
  const original = old.data;
  const attest = async (id: string, encrypted: string) => {
    let key: string;
    try { key = decryptToken(encrypted); } catch { return null; }
    const bound = await authenticateRoute(gateway, frozen, key, id);
    return bound && routeMatch(frozen, bound.route) ? bound : null;
  };
  // Deactivation closes new admission; the exact original credential can still
  // read its historical account when the provider independently attests it.
  if (original?.secret_key) {
    const bound = await attest(original.id, original.secret_key);
    if (bound) return bound;
  }
  // This helper selects one currently active, verified credential for the same business;
  // ambiguous, missing and failed lookups cannot fall back to a platform or another route.
  const { classification, credential } = await classifyBusinessPaymentCredential(service, businessId);
  if (classification !== 'byo' || !credential?.secret_key || credential.gateway !== gateway) return null;
  if (original?.id === credential.id && original.secret_key === credential.secret_key) return null;
  // Setup may create a new fee subaccount on rotation. The replacement key is
  // used solely for reads; the payment's original split remains frozen above.
  return attest(credential.id, credential.secret_key);
}

async function historicalRoute(service: SupabaseClient, businessId: string, c: Context): Promise<BoundRoute | null> {
  const frozen = contextRoute(c);
  const key = platformKey(c.gateway);
  if (frozen.locator_kind === 'credential') {
    if (frozen.payment_origin === 'byo') return historicalByoRoute(service, businessId, c.gateway, frozen);
    const result = await service.from('business_payment_credentials').select('id,gateway,secret_key,connect_account_id,platform_subaccount_code')
      .eq('id', frozen.locator_id).eq('business_id', businessId).eq('gateway', c.gateway).maybeSingle();
    if (result.error || !result.data) return null;
    if (frozen.payment_origin === 'connect' && (result.data.connect_account_id !== frozen.payout_destination || result.data.platform_subaccount_code != null)) return null;
    if (frozen.payment_origin === 'platform' && (result.data.secret_key || result.data.platform_subaccount_code !== frozen.payout_destination)) return null;
  } else if (frozen.locator_kind === 'payout_account') {
    const payout = await service.from('payout_accounts').select('id,gateway,subaccount_code,stripe_account_id')
      .eq('id', frozen.locator_id).eq('business_id', businessId).maybeSingle();
    const destination = c.gateway === 'paystack' ? payout.data?.subaccount_code : payout.data?.stripe_account_id;
    if (payout.error || !payout.data || (payout.data.gateway || 'paystack') !== c.gateway || destination !== frozen.payout_destination) return null;
  }
  const bound = await authenticateRoute(c.gateway, frozen, key);
  return bound && routeMatch(frozen, bound.route) ? bound : null;
}

async function context(service: SupabaseClient, attempt: Attempt) {
  return bankRpc<Context | null>(service, 'card_context', { p_business: attempt.business_id, p_order: attempt.order_id, p_attempt: attempt.id, p_payment: attempt.payment_id }, 651);
}
export async function managedAttempt(service: SupabaseClient, paymentId: string): Promise<Attempt | null> {
  const { data, error } = await service.from('web_order_card_attempts').select(fields).eq('payment_id', paymentId).maybeSingle();
  if (error) throw new Error('Managed payment lookup unavailable');
  return data as Attempt | null;
}
export async function managedStripeIntent(service: SupabaseClient, intent: string): Promise<Attempt | null> {
  if (!/^WB-[0-9a-f-]{36}-[0-9a-f-]{36}$/.test(intent)) return null;
  const { data, error } = await service.from('web_order_card_attempts').select(fields).eq('gateway', 'stripe').eq('intent_reference', intent).maybeSingle();
  if (error) throw new Error('Managed payment lookup unavailable');
  return data as Attempt | null;
}

function providerScope(a: Attempt, c: Context, reference: string) {
  return { p_business: a.business_id, p_order: a.order_id, p_revision: c.revision, p_attempt: a.id,
    p_payment: a.payment_id, p_gateway: c.gateway, p_account: c.account_identity, p_intent: c.intent_reference, p_reference: reference };
}

/**
 * The line this managed card checkout passes on, with the goods figure it was computed for and the
 * config version it was computed against, for prepare to accept or refuse (#1608@r5 S2, S2.1, S5).
 * Any read that does not answer leaves the charge at the sale alone, which is today's behaviour.
 */
async function customerFeeForManagedCard(service: SupabaseClient, businessId: string, goodsMajor: number | undefined):
  Promise<{ fee: number | null; goods: number | null; configVersionId: string | null }> {
  const none = { fee: null, goods: null, configVersionId: null };
  // The goods figure comes from the customer-scoped status payload (#1608@r6 S3.1c), because the
  // application cannot read public.orders: no role but postgres holds a privilege on that table.
  // A payload without it means no line, and the charge proceeds at the sale alone (F5).
  const goods = typeof goodsMajor === 'number' ? goodsMajor : null;
  if (goods === null || !Number.isFinite(goods) || !(goods > 0)) return none;
  const { resolveCustomerFeeForPayment } = await import('@/lib/payments/customerFeeWriter');
  const resolved = await resolveCustomerFeeForPayment(service, {
    businessId, goodsMajor: goods, eligibleKind: true, transactionCategory: 'ordering',
  });
  if (resolved.fee == null) return none;
  return { fee: resolved.fee, goods, configVersionId: resolved.configVersionId ?? null };
}

/** Pure provider create after the one DB dispatch CAS. No generic initializer or payment writes. */
export async function launchManagedCard(service: SupabaseClient, access: Extract<ManagedAccess,{kind:'managed'}>, requestId: string): Promise<string | null> {
  const { tender, status, digest } = access;
  if (!managedBankAdmissionEnabled() || status.method !== 'card' || status.state !== 'open') return null;
  if (status.checkout_url) return status.checkout_url;
  const gateway = await resolveBusinessGateway(service, tender.business_id);
  if (gateway.gateway !== 'paystack' && gateway.gateway !== 'stripe') return null;
  const route = await currentRoute(service, tender.business_id, gateway.gateway);
  if (!route) return null;
  const scope = { ...managedScope(tender, digest), p_revision: status.revision };
  // The passed-on payment fee (#1608@r6 F1, S2, S3.1c). The line is computed here, from the order
  // total the status payload carries, and prepare stores it; prepare refuses it unless that same
  // total is the one it reads itself (S2.1) and the config version matches the one this payment
  // pins (S5). Off in every country today, so `line.fee` is null and every figure below is exactly
  // what it was.
  const line = await customerFeeForManagedCard(service, tender.business_id, status.total_amount);
  const prepared = await bankRpc<{ attempt_id?: string; payment_id?: string; state?: string } | null>(service, 'card_prepare', { ...scope, p_request: requestId, p_account: route.route.account_identity, p_route: route.route, p_credential_revision: route.credentialRevision, p_customer_fee: line.fee, p_fee_goods: line.goods, p_fee_config: line.configVersionId }, 651);
  if (!prepared?.attempt_id || !prepared.payment_id || prepared.state !== 'pre_dispatch') return null;
  const a: Attempt = { id: prepared.attempt_id, payment_id: prepared.payment_id, business_id: tender.business_id, order_id: tender.order_id,
    gateway: gateway.gateway, intent_reference: '' };
  const c = await context(service, a);
  if (!c || c.gateway !== route.gateway || !routeMatch(route.route, contextRoute(c)) || c.credential_revision !== route.credentialRevision) return null;
  const dispatch = await bankRpc<Dispatch | null>(service, 'card_dispatch', { ...scope, p_attempt: a.id, p_route: route.route, p_credential_revision: route.credentialRevision }, 651);
  if (!dispatch || dispatch.gateway !== route.gateway || dispatch.payment_id !== a.payment_id || dispatch.intent_reference !== c.intent_reference
    || !routeMatch(route.route, dispatch.route) || dispatch.fee_total !== c.fee_total) return null;
  const amount = Math.round(dispatch.amount * 100), fee = Math.round(dispatch.fee_total * 100);
  if (!Number.isSafeInteger(amount) || !Number.isSafeInteger(fee) || amount <= 0 || fee < 0 || fee > amount) return null;
  /**
   * The passed-on payment fee is Waaiio's on every split route of this path (G1b).
   *
   * `amount` is the charge and `fee` is Waaiio's fee on the sale, so a split that subtracts the fee
   * from the charge (BYO), or that takes only the fee (merchant subaccount, and Stripe's
   * application fee), leaves the line with the merchant. The sale is the order total the status
   * payload carries — the same column prepare read and verified before it would accept a line
   * (#1608@r6 S2.1) — and the charge equals that total whenever no line was accepted, on a taxed
   * order included, because the attempt's amount is what every row is keyed to. So `lineMinor` is 0
   * today and on every route that carries no line, and the figures below are then unchanged.
   */
  const goodsMinor = typeof status.total_amount === 'number' ? Math.round(status.total_amount * 100) : amount;
  const lineMinor = Number.isSafeInteger(goodsMinor) && goodsMinor > 0 && amount > goodsMinor ? amount - goodsMinor : 0;
  if (fee + lineMinor > amount) return null;
  const phone = canonicalSavedCardPhone(dispatch.verified_phone);
  if (!phone) return null;
  const email = dispatch.verified_email && !isReservedEmailDomain(dispatch.verified_email) ? dispatch.verified_email : internalPaymentEmailAlias(phone);
  // #1742: back to the shop domain's order page, where the order's receipt cookie lives.
  const callback = webOrderPageHref(tender.order_id, canonicalPublicOrigin());
  let reference: string, url: string, accessCode: string | null = null;
  if (route.gateway === 'paystack') {
    const r = route.route;
    // The merchant keeps the sale net of Waaiio's fee on both shapes; Waaiio keeps its fee and the
    // line. `connect` sends no split here: that one is arranged on the account itself (G1b).
    const split = r.payment_origin === 'connect' ? {} : r.payment_origin === 'byo' && r.byo_platform_subaccount
      ? paystackByoSplit(r.byo_platform_subaccount, amount-fee-lineMinor) : r.payout_destination ? paystackMerchantSplit(r.payout_destination, fee+lineMinor) : {};
    const selected = await service.from('businesses').select('payment_channels').eq('id', tender.business_id).maybeSingle();
    if (selected.error || !selected.data) return null;
    const channels = withAlwaysOnPaystackChannels(storedPaymentChannels(selected.data.payment_channels));
    const result = await providerJson('https://api.paystack.co/transaction/initialize', { ...route.headers, 'Content-Type': 'application/json' }, JSON.stringify({
      email: r.payment_origin === 'platform' ? internalPaymentEmailAlias(phone) : email,
      amount, currency: dispatch.currency, reference: dispatch.intent_reference, callback_url: callback,
      ...(channels ? { channels } : {}), ...split,
      metadata: { order_id: tender.order_id, user_id: dispatch.customer_id, reference_code: dispatch.intent_reference, channel: 'web',
        byo: r.payment_origin === 'byo', connect: r.payment_origin === 'connect', byo_business_id: r.payment_origin === 'byo' ? tender.business_id : null },
    }));
    if (result?.status !== true || result.data?.reference !== dispatch.intent_reference || typeof result.data.authorization_url !== 'string') return null;
    reference = result.data.reference; url = result.data.authorization_url; accessCode = result.data.access_code || null;
  } else {
    const params: Record<string,string> = { mode: 'payment', 'payment_method_types[0]': 'card',
      'line_items[0][price_data][currency]': dispatch.currency.toLowerCase(), 'line_items[0][price_data][product_data][name]': 'Web shop order',
      'line_items[0][price_data][unit_amount]': String(amount), 'line_items[0][quantity]': '1',
      success_url: callback, cancel_url: callback, customer_email: internalPaymentEmailAlias(phone),
      client_reference_id: dispatch.intent_reference, 'metadata[reference_code]': dispatch.intent_reference,
      'metadata[order_id]': tender.order_id, 'metadata[user_id]': dispatch.customer_id, 'metadata[channel]': 'web' };
    // Stripe's application fee is Waaiio's cut and the connected account receives the rest of the
    // charge, so it carries the line for the same reason the Paystack shapes above do (G1b).
    if (route.route.payment_origin === 'connect') params['payment_intent_data[application_fee_amount]'] = String(fee+lineMinor);
    else if (route.route.payout_destination) { params['payment_intent_data[application_fee_amount]'] = String(fee+lineMinor); params['payment_intent_data[transfer_data][destination]'] = route.route.payout_destination; }
    else params['payment_intent_data[capture_method]'] = 'automatic';
    // Stripe's 30-minute floor may exceed the original bank cap. No cancellation or switch
    // can release this dispatched attempt without exact provider terminal evidence.
    const expires = Math.floor(Date.parse(dispatch.deadline)/1000);
    if (expires >= Math.floor(Date.now()/1000)+1830) params.expires_at = String(expires);
    const create = async (payload: Record<string,string>, suffix: string) => {
      try {
        const response = await fetch('https://api.stripe.com/v1/checkout/sessions', { method: 'POST', headers: { ...route.headers,
          'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': `checkout_${dispatch.intent_reference}${suffix}` },
          body: new URLSearchParams(payload).toString(), signal: AbortSignal.timeout(15000), cache: 'no-store', redirect: 'error' });
        const data = await response.json();
        return response.ok ? data : { ...data, __waaiio_http_status: response.status };
      } catch { return null; }
    };
    let result = await create(params, '');
    // A documented, parameter-scoped HTTP 400 proves no session was created.
    // Preserve the existing Endive compatibility without retrying ambiguity.
    if (result && mayFallbackFromLegacyPaymentMethodTypes(result, true)) {
      delete params['payment_method_types[0]']; params['allowed_payment_method_types[0]'] = 'card';
      result = await create(params, '_endive_card');
    }
    if (typeof result?.id !== 'string' || !/^cs_[A-Za-z0-9_]+$/.test(result.id) || typeof result.url !== 'string'
      || result.client_reference_id !== dispatch.intent_reference || result.metadata?.order_id !== tender.order_id
      || result.amount_total !== amount || String(result.currency).toUpperCase() !== dispatch.currency || result.livemode !== route.live) return null;
    reference = result.id; url = result.url;
  }
  const ok = await bankRpc<boolean>(service, 'card_response', { ...providerScope(a,c,reference), p_url: url, p_access_code: accessCode });
  return ok === true ? url : null;
}

/** Verify a durable attempt in its exact authenticated provider account. All unknown outcomes stay fenced. */
export async function verifyManagedCard(service: SupabaseClient, a: Attempt, recoveredStripeReference?: string, expireDue = false): Promise<ProviderVerificationOutcome> {
  try {
    const c = await context(service, a);
    if (!c || c.state === 'pre_dispatch') return unavailable();
    const route = await historicalRoute(service, a.business_id, c);
    if (!route) return unavailable();
    const reference = c.provider_reference || (c.gateway === 'paystack' ? c.intent_reference : recoveredStripeReference);
    if (!reference || (c.provider_reference && recoveredStripeReference && recoveredStripeReference !== c.provider_reference)) return unavailable();
    let providerTransactionId: string | undefined, terminal: string | undefined, paid = false, method = 'card', gatewayFee: ReturnType<typeof normalizePaystackGatewayFee> | undefined;
    const amountMinor = Math.round(c.amount * 100);
    if (c.gateway === 'paystack') {
      const response = await providerJson(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, route.headers);
      const data = response?.data;
      if (response?.status !== true || data?.reference !== reference || data.amount !== amountMinor || data.currency !== c.currency
        || data.domain !== (route.live ? 'live' : 'test')
        || (data.integration != null && String(data.integration) !== route.providerAccount)) return unavailable();
      paid = data.status === 'success'; if (['failed','abandoned'].includes(data.status)) terminal = data.status;
      providerTransactionId = data.id == null ? undefined : String(data.id); method = typeof data.channel === 'string' ? data.channel : 'card';
      gatewayFee = normalizePaystackGatewayFee(data.fees);
    } else {
      if (!/^cs_[A-Za-z0-9_]+$/.test(reference)) return unavailable();
      const url = `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(reference)}`;
      const read = () => providerJson(`${url}?expand[]=payment_intent`, route.headers);
      const exact = (data: any) => data?.id === reference && data.client_reference_id === c.intent_reference && data.metadata?.order_id === a.order_id
        && data.amount_total === amountMinor && String(data.currency).toUpperCase() === c.currency && data.livemode === route.live;
      let data = await read();
      if (!exact(data)) return unavailable();
      if (expireDue && data.status === 'open' && data.payment_status === 'unpaid') {
        const t = await service.from('web_order_tenders').select('state,method,revision,card_deadline').eq('order_id', a.order_id).eq('business_id', a.business_id).maybeSingle();
        if (!t.error && t.data?.state === 'open' && t.data.method === 'card' && t.data.revision === c.revision && Date.parse(t.data.card_deadline) <= Date.now()) {
          // Expire only the provider-authenticated exact checkout. The response alone
          // is not a terminal result; read it back and require definitive unpaid expiry.
          await providerJson(`${url}/expire`, { ...route.headers, 'Content-Type': 'application/x-www-form-urlencoded' }, '');
          data = await read();
          if (!exact(data)) return unavailable();
        }
      }
      paid = data.status === 'complete' && data.payment_status === 'paid';
      if (paid) {
        const pi = data.payment_intent;
        const expectedDestination = c.payment_origin === 'platform' ? c.payout_destination : null;
        const expectedApplicationFee = c.payment_origin === 'connect' || expectedDestination ? Math.round(c.fee_total*100) : null;
        if (!pi || typeof pi !== 'object' || pi.status !== 'succeeded' || pi.amount_received !== amountMinor
          || String(pi.currency).toUpperCase() !== c.currency || pi.livemode !== route.live
          || (pi.transfer_data?.destination ?? null) !== expectedDestination || (pi.application_fee_amount ?? null) !== expectedApplicationFee) return unavailable();
      }
      if (data.status === 'expired' && data.payment_status === 'unpaid' && (!data.payment_intent || data.payment_intent.status === 'canceled')) terminal = 'expired';
      providerTransactionId = typeof data.payment_intent === 'string' ? data.payment_intent : data.payment_intent?.id;
    }
    if (!paid && !terminal) return unavailable();
    if (!c.provider_reference && !(await bankRpc<boolean>(service, 'card_recover_reference', providerScope(a,c,reference)))) return unavailable();
    if (terminal) {
      if (c.state === 'terminal') return { status: 'not_paid', reason: 'managed_provider_terminal' };
      const observed = new Date().toISOString();
      const digest = createHash('sha256').update(JSON.stringify({ gateway:c.gateway, account:c.account_identity, reference, amountMinor, currency:c.currency, terminal })).digest('hex');
      const recorded = await bankRpc<boolean>(service, 'card_terminal', { ...providerScope(a,c,reference), p_amount: c.amount, p_currency: c.currency,
        p_evidence: randomUUID(), p_result: terminal, p_observed: observed, p_response_digest: digest });
      return recorded ? { status: 'not_paid', reason: 'managed_provider_terminal' } : unavailable();
    }
    return { status: 'verified', result: { provider: c.gateway, waaiioReference: reference, providerTransactionId, amount: c.amount,
      currency: c.currency, paymentMethod: method, verifiedGatewayFee: gatewayFee, providerStatus: 'success', verifiedAt: new Date().toISOString() } };
  } catch { return unavailable(); }
}

/** Explicit authenticated switch/cancel may abort a never-dispatched attempt,
 * or inspect an existing dispatched provider attempt. Uncertainty stays fenced. */
export async function prepareManagedCardClosure(service: SupabaseClient, access: Extract<ManagedAccess,{kind:'managed'}>): Promise<boolean> {
  if (access.status.method !== 'card') return true;
  const { data, error } = await service.from('web_order_card_attempts').select('id,business_id,order_id,payment_id,gateway,intent_reference,state')
    .eq('order_id', access.tender.order_id).eq('business_id', access.tender.business_id).eq('revision', access.status.revision)
    .in('state', ['pre_dispatch','dispatched']).maybeSingle();
  if (error) return false;
  if (!data) return true;
  if (data.state === 'pre_dispatch') {
    return await bankRpc<boolean>(service, 'card_release', { ...managedScope(access.tender, access.digest),
      p_revision: access.status.revision, p_attempt: data.id, p_expiry: false }) === true;
  }
  if (data.state !== 'dispatched' || !data.payment_id) return false;
  const outcome = await verifyManagedCard(service, data as Attempt);
  if (outcome.status === 'verified') {
    const { reconcilePayment } = await import('@/lib/payments/reconcile');
    await reconcilePayment(service, data.payment_id, 'payment_success');
  }
  return outcome.status === 'not_paid';
}
