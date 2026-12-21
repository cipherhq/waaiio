import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver, type ResolvedChannel } from './channel-resolver';
import { channelAccessToken, isOwnNumber } from './channel-key';
import { observeTemplateReadiness, readCompleteTemplateInventory } from './template-inventory';
import { formatCurrencyCode } from '@/lib/constants';
import { businessChatWindowState } from '@/lib/forms/form-send';
import { MetaApiError } from './meta-api-error';
import { isAcceptedWhatsAppSend } from './single-attempt-send';

const TEMPLATE_NAME = 'order_status_update';
const LANGUAGE = 'en_US';
const META_ID = /^[1-9][0-9]*$/;
const PHONE = /^\+?[1-9][0-9]{6,14}$/;
const INVENTORY_TIMEOUT_MS = 8_000;

type TemplatePayload = { templateName: string; languageCode: string; templateParams: string[]; messageCategory: 'utility' };
type Business = { id: string; name: string; country_code: string | null; status: string;
  assigned_channel_id: string | null; whatsapp_channel_id: string | null; wa_method: string | null };
type Order = { id: string; business_id: string; user_id: string | null; delivery_phone: string | null;
  reference_code: string; status: string; total_amount: number | string | null; channel: string | null;
  tracking_revision: number; shipping_carrier: string | null; tracking_number: string | null };
type Channel = ResolvedChannel['channel'];
type Binding = { business: Business; channel: Channel; credential: string; resolved: ResolvedChannel };

export interface OrderStatusScope {
  businessId: string;
  orderId: string;
  status: string;
  expectedPhone?: string;
  expectedReference?: string;
  tracking?: { revision?: number; carrier: string | null; trackingNumber: string | null };
}

export interface PreparedOrderStatusNotice {
  scope: OrderStatusScope;
  phone: string;
  reference: string;
  businessName: string;
  template: TemplatePayload | null;
  sender: ResolvedChannel['sender'];
  /** Internal server-only snapshots. Never serialize or log the prepared notice. */
  binding: Binding;
  order: Order;
  full: { currency: string; total: string } | null;
}

const BUSINESS_FIELDS = 'id,name,country_code,status,assigned_channel_id,whatsapp_channel_id,wa_method';
const CHANNEL_FIELDS = 'id,country_code,phone_number,channel_type,business_id,is_active,connection_status,connection_method,provider,waba_id,phone_number_id,meta_access_token,meta_token_expires_at,shared_routing_priority';
const ORDER_FIELDS = 'id,business_id,user_id,delivery_phone,reference_code,status,total_amount,channel,tracking_revision,shipping_carrier,tracking_number';

function phoneDigits(phone: string | null | undefined): string | null {
  return typeof phone === 'string' && PHONE.test(phone) ? phone.replace(/^\+/, '') : null;
}

function usableCredential(channel: Channel): string | null {
  if (!channel.waba_id || !channel.phone_number_id || !META_ID.test(channel.waba_id) || !META_ID.test(channel.phone_number_id)
    || (channel.meta_token_expires_at && !(Date.parse(channel.meta_token_expires_at) > Date.now()))) return null;
  if (channel.meta_access_token || isOwnNumber(channel)) return channelAccessToken(channel);
  const platformToken = process.env.META_CLOUD_ACCESS_TOKEN?.trim();
  if (!platformToken) return null;
  if (channel.channel_type === 'shared') return platformToken;
  return channel.connection_method === 'waaiio_hosted' && channel.waba_id === process.env.META_CLOUD_WABA_ID
    ? platformToken : null;
}

function sameChannel(a: Channel, b: Channel): boolean {
  return a.id === b.id && a.channel_type === b.channel_type && a.provider === b.provider
    && (a.channel_type === 'shared' || a.business_id === b.business_id)
    && a.is_active === b.is_active && a.connection_status === b.connection_status
    && a.connection_method === b.connection_method && a.waba_id === b.waba_id
    && a.phone_number_id === b.phone_number_id && a.meta_access_token === b.meta_access_token
    && a.meta_token_expires_at === b.meta_token_expires_at;
}

function sameBinding(a: Binding, b: Binding): boolean {
  return a.business.id === b.business.id && a.business.status === b.business.status
    && a.business.assigned_channel_id === b.business.assigned_channel_id
    && a.business.whatsapp_channel_id === b.business.whatsapp_channel_id && a.business.wa_method === b.business.wa_method
    && a.business.name === b.business.name && a.business.country_code === b.business.country_code
    && a.credential === b.credential && sameChannel(a.channel, b.channel);
}

async function readBinding(db: SupabaseClient, businessId: string): Promise<Binding | null> {
  const [businessResult, resolved] = await Promise.all([
    db.from('businesses').select(BUSINESS_FIELDS).eq('id', businessId).maybeSingle(),
    new ChannelResolver(db).resolveByBusinessId(businessId, true),
  ]);
  const business = businessResult.data as Business | null;
  if (businessResult.error || !business || business.id !== businessId || business.status !== 'active'
    || !resolved || resolved.retiredPass) return null;
  const assigned = business.assigned_channel_id || business.whatsapp_channel_id;
  if (assigned && resolved.channel.id !== assigned) return null;
  const { data, error } = await db.from('whatsapp_channels').select(CHANNEL_FIELDS)
    .eq('id', resolved.channel.id).maybeSingle();
  const channel = data as Channel | null;
  if (error || !channel || !sameChannel(channel, resolved.channel) || !channel.is_active
    || channel.connection_status !== 'active' || channel.provider !== 'meta_cloud'
    || (channel.channel_type === 'dedicated' ? channel.business_id !== businessId : channel.channel_type !== 'shared')) return null;
  const credential = usableCredential(channel);
  if (!credential || (resolved.sender.sendTemplate && !resolved.cloud)) return null;
  return { business, channel, credential, resolved };
}

async function readOrder(db: SupabaseClient, scope: OrderStatusScope): Promise<Order | null> {
  const { data, error } = await db.from('orders').select(ORDER_FIELDS)
    .eq('id', scope.orderId).eq('business_id', scope.businessId).maybeSingle();
  const order = data as Order | null;
  if (error || !order || order.id !== scope.orderId || order.business_id !== scope.businessId
    || !order.reference_code || !phoneDigits(order.delivery_phone)
    || (scope.expectedPhone !== undefined && phoneDigits(order.delivery_phone) !== phoneDigits(scope.expectedPhone))
    || (scope.expectedReference !== undefined && order.reference_code !== scope.expectedReference)) return null;
  if (scope.tracking) {
    const { revision, carrier, trackingNumber } = scope.tracking;
    if ((order.shipping_carrier || null) !== carrier || (order.tracking_number || null) !== trackingNumber) return null;
    if (revision === undefined ? order.status !== scope.status
      : order.tracking_revision !== revision || !['shipped', 'delivered'].includes(order.status)) return null;
  } else if (order.status !== scope.status) return null;
  return order;
}

function sameOrder(a: Order, b: Order): boolean {
  return a.id === b.id && a.business_id === b.business_id && a.user_id === b.user_id
    && a.delivery_phone === b.delivery_phone && a.reference_code === b.reference_code && a.status === b.status
    && a.total_amount === b.total_amount && a.channel === b.channel && a.tracking_revision === b.tracking_revision
    && a.shipping_carrier === b.shipping_carrier && a.tracking_number === b.tracking_number;
}

/** The order buyer's currently verified phone or the exact used web checkout phone proves association. */
async function verifiedRecipient(db: SupabaseClient, order: Order, phone: string): Promise<boolean> {
  // A guest may have a verified checkout contact and an email-only Auth
  // identity, but the order must still identify an existing exact Auth user.
  if (!order.user_id) return false;
  const { data: auth, error: authError } = await db.auth.admin.getUserById(order.user_id);
  const user = auth?.user;
  if (authError || !user || user.id !== order.user_id) return false;
  const authMatches = Boolean(user.phone_confirmed_at && user.phone && phoneDigits(user.phone) === phone);
  if (user.phone_confirmed_at && user.phone && !authMatches) return false;
  if (order.channel !== 'web') return authMatches;
  const { data: tender, error: tenderError } = await db.from('web_order_tenders')
    .select('business_id,order_id,customer_user_id,verified_phone')
    .eq('business_id', order.business_id).eq('order_id', order.id).maybeSingle();
  if (tenderError) return false;
  if (tender) return tender.business_id === order.business_id && tender.order_id === order.id
    && tender.customer_user_id === order.user_id && phoneDigits(tender.verified_phone) === phone;
  const { data, error } = await db.from('web_checkout_tokens').select('business_id,order_id,phone_e164,phone_verified,used_at')
    .eq('business_id', order.business_id).eq('order_id', order.id).limit(2);
  if (error || !Array.isArray(data) || data.length > 1) return false;
  if (data.length === 0) return authMatches;
  const token = data[0];
  return token.business_id === order.business_id && token.order_id === order.id && token.phone_verified === true
    && Boolean(token.used_at) && phoneDigits(token.phone_e164) === phone;
}

async function fullDetails(db: SupabaseClient, order: Order, business: Business, phone: string): Promise<PreparedOrderStatusNotice['full']> {
  if (!business.name?.trim() || !business.country_code || order.total_amount === null
    || (typeof order.total_amount === 'string' && !order.total_amount.trim())
    || !Number.isFinite(Number(order.total_amount)) || Number(order.total_amount) < 0
    || !await verifiedRecipient(db, order, phone)) return null;
  const { data: country, error } = await db.from('countries').select('currency_code,is_active')
    .eq('code', business.country_code).maybeSingle();
  if (error || !country?.is_active || !/^[A-Z]{3}$/.test(country.currency_code)) return null;
  return { currency: country.currency_code, total: formatCurrencyCode(Number(order.total_amount), country.currency_code) };
}

/** An unavailable or ambiguous name only affects the greeting, never authority. */
async function recipientGreeting(db: SupabaseClient, businessId: string, phone: string): Promise<string> {
  try {
    const { data: profiles, error } = await db.from('customer_profiles').select('name')
      .eq('business_id', businessId).in('phone', [phone, `+${phone}`]).limit(2);
    if (!error && profiles?.length === 1 && typeof profiles[0].name === 'string' && profiles[0].name.trim()) {
      return profiles[0].name.trim();
    }
  } catch { /* A cosmetic lookup must not block verified order information. */ }
  return 'there';
}

async function selectTemplate(binding: Binding): Promise<'legacy' | 'full' | null> {
  if (!binding.resolved.cloud || !binding.resolved.sender.sendTemplate) return null;
  try {
    const templates = await readCompleteTemplateInventory(binding.resolved.cloud, AbortSignal.timeout(INVENTORY_TIMEOUT_MS));
    const row = observeTemplateReadiness(templates).rows.find(template => template.name === TEMPLATE_NAME && template.language === LANGUAGE);
    if (row?.providerStatus !== 'APPROVED' || row.category !== 'UTILITY' || row.contractMatch !== 'matching_definition') return null;
    if (row.matches.includes('shared_approved_reference') && row.matches.includes('capability_definition')) return 'full';
    return row.matches.includes('legacy_definition') ? 'legacy' : null;
  } catch { return null; }
}

/** Resolve and prepare one existing template variant before any notification claim or provider send. */
export async function prepareOrderStatusNotice(db: SupabaseClient, scope: OrderStatusScope): Promise<PreparedOrderStatusNotice | null> {
  try {
    const [binding, order] = await Promise.all([readBinding(db, scope.businessId), readOrder(db, scope)]);
    if (!binding || !order) return null;
    const phone = phoneDigits(order.delivery_phone)!;
    const variant = await selectTemplate(binding);
    const full = variant === 'full' ? await fullDetails(db, order, binding.business, phone).catch(() => null) : null;
    const parameters = variant === 'legacy' ? [order.reference_code, scope.status]
      : full ? [await recipientGreeting(db, binding.business.id, phone), binding.business.name, scope.status, order.reference_code, full.total] : null;
    const prepared: PreparedOrderStatusNotice = { scope, phone, reference: order.reference_code,
      businessName: binding.business.name || 'your store', template: parameters ? {
        templateName: TEMPLATE_NAME, languageCode: LANGUAGE, templateParams: parameters, messageCategory: 'utility',
      } : null, sender: binding.resolved.sender, binding, order, full };
    return await revalidateOrderStatusNotice(db, prepared) ? prepared : null;
  } catch { return null; }
}

/** Final scoped re-read; no provider I/O. Never re-use a stale sender or recipient. */
export async function revalidateOrderStatusNotice(db: SupabaseClient, prepared: PreparedOrderStatusNotice): Promise<boolean> {
  try {
    const [binding, order] = await Promise.all([readBinding(db, prepared.scope.businessId), readOrder(db, prepared.scope)]);
    if (!binding || !order || !sameBinding(prepared.binding, binding) || !sameOrder(prepared.order, order)) return false;
    if (!prepared.full) return true;
    const full = await fullDetails(db, order, binding.business, prepared.phone);
    if (!full || full.currency !== prepared.full.currency || full.total !== prepared.full.total) return false;
    // Customer/auth and country reads are asynchronous. Recheck the exact
    // order and sender afterwards before the caller dispatches or claims.
    const [finalBinding, finalOrder] = await Promise.all([
      readBinding(db, prepared.scope.businessId), readOrder(db, prepared.scope),
    ]);
    return Boolean(finalBinding && finalOrder && sameBinding(prepared.binding, finalBinding) && sameOrder(prepared.order, finalOrder));
  } catch { return false; }
}

/** A template attempt can only yield text fallback on an explicit template parameter rejection. */
export async function tryOrderStatusTemplate(prepared: PreparedOrderStatusNotice): Promise<'accepted' | 'text_allowed' | 'unverified'> {
  if (!prepared.template) return 'text_allowed';
  if (!prepared.sender.sendTemplate) return 'unverified';
  try {
    const result = await prepared.sender.sendTemplate({ to: prepared.phone, ...prepared.template, noRetry: true });
    return isAcceptedWhatsAppSend(result) ? 'accepted' : 'unverified';
  } catch (error) {
    if (error instanceof MetaApiError && error.httpStatus === 400
      && (error.metaErrorCode === 132000 || error.metaErrorCode === 132012)) return 'text_allowed';
    return 'unverified';
  }
}

/** An ordinary text needs a current business-scoped customer service window. */
export async function canSendOrderStatusText(db: SupabaseClient, prepared: PreparedOrderStatusNotice): Promise<boolean> {
  return await businessChatWindowState(db, prepared.scope.businessId, prepared.binding.channel, prepared.phone) === 'open'
    && await revalidateOrderStatusNotice(db, prepared);
}
