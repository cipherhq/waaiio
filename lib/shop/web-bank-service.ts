import { createHash, randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { managedProviderConfigured } from './web-bank-provider-config';
import type { NextRequest, NextResponse } from 'next/server';

export const managedBankAdmissionEnabled = () => process.env.WAAIIO_WEB_BANK_ENABLED === 'true';
export type ManagedMethod = 'card' | 'bank_transfer';
export type ManagedTender = {
  order_id: string;
  business_id: string;
  customer_user_id: string;
  winner_payment_id: string | null;
  verified_phone: string;
};
export type ManagedStatus = {
  order_id: string;
  reference_code: string;
  order_status: string;
  method: ManagedMethod;
  revision: number;
  state: string;
  card_deadline: string;
  bank_deadline: string | null;
  offer_id: string | null;
  offer_state: string | null;
  accepted_proof_id: string | null;
  checkout_url: string | null;
  /** The customer's own order total, from the order row the status function already reads
   *  (#1608@r6 S3.1c). Optional on purpose: a payload without it means no passed-on payment fee
   *  line is computed and the charge proceeds at the sale alone. */
  total_amount?: number;
};
export type ManagedReceipt = {
  offer_id: string; reference: string; state: string; currency: string; amount_minor: number;
  bank_name: string; account_number: string; account_name: string; expires_at: string;
  accepted_proof_id: string | null;
};
export type ManagedAccess = { kind: 'legacy' } | { kind: 'denied' } | {
  kind: 'managed'; tender: ManagedTender; digest: string; status: ManagedStatus;
};
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const cookieName = (orderId: string) => `__Secure-waaiio-bank-${orderId.toLowerCase()}`;

export function newReceiptSecret(): string { return randomBytes(32).toString('base64url'); }
export function receiptDigest(secret: string): string { return createHash('sha256').update(secret).digest('hex'); }
export function readReceiptSecret(request: NextRequest, orderId: string): string | null {
  const secret = request.cookies.get(cookieName(orderId))?.value;
  return secret && secretPattern.test(secret) ? secret : null;
}
export function setReceiptCookie(response: NextResponse, orderId: string, secret: string): NextResponse {
  if (!uuidPattern.test(orderId) || !secretPattern.test(secret)) throw new Error('Invalid receipt identity');
  response.cookies.set(cookieName(orderId), secret, { httpOnly: true, secure: true, sameSite: 'lax', path: '/api/web-shop/' });
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

/** Receipt-cookie mutations accept the same-origin JSON request shape only. */
export function managedRequestAllowed(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  const media = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  return media === 'application/json' && (!origin || origin === request.nextUrl.origin);
}

/** Every lookup classifies regardless of rollout. Failure to classify is an error, never legacy access. */
export async function managedTender(service: SupabaseClient, orderId: string): Promise<ManagedTender | null> {
  const { data, error } = await service.from('web_order_tenders')
    .select('order_id,business_id,customer_user_id,winner_payment_id,verified_phone').eq('order_id', orderId).maybeSingle();
  if (error) throw new Error('Managed payment lookup unavailable');
  if (!data) return null;
  if (data.order_id !== orderId.toLowerCase() || !uuidPattern.test(data.business_id) || !uuidPattern.test(data.customer_user_id) || typeof data.verified_phone !== 'string' || !/^\+[1-9]\d{6,14}$/.test(data.verified_phone)) {
    throw new Error('Managed payment identity unavailable');
  }
  return data as ManagedTender;
}

/** Only fixed service RPC names are selected by trusted server call sites. */
export async function bankRpc<T>(service: SupabaseClient, name: string, args: Record<string, unknown>, version: 647 | 651 = 647): Promise<T> {
  const { data, error } = await service.rpc(`svc_web_bank_${name}_${version}`, args);
  if (error) throw new Error('Managed payment service unavailable');
  return data as T;
}
export function managedScope(tender: ManagedTender, digest: string) {
  return { p_business: tender.business_id, p_order: tender.order_id, p_customer: tender.customer_user_id, p_digest: digest };
}
export async function managedAccess(service: SupabaseClient, request: NextRequest, orderId: string): Promise<ManagedAccess> {
  const tender = await managedTender(service, orderId);
  if (!tender) return { kind: 'legacy' };
  const secret = readReceiptSecret(request, orderId);
  if (!secret) return { kind: 'denied' };
  const digest = receiptDigest(secret);
  const status = await bankRpc<ManagedStatus | null>(service, 'status', managedScope(tender, digest));
  if (!status || status.order_id !== orderId.toLowerCase()) return { kind: 'denied' };
  return { kind: 'managed', tender, digest, status };
}

/** UI hint and admission cohort only. Exact price/offer eligibility remains in the DB transaction. */
export async function bankEligible(service: SupabaseClient, biz: { id: string; country_code: string; currency: string | null; gateway: string }, total: number): Promise<boolean> {
  if (!managedBankAdmissionEnabled() || biz.country_code !== 'NG' || biz.currency !== 'NGN') return false;
  if (!Number.isSafeInteger(total) || total <= 0 || total * 100 > 2147483647) return false;
  const [merchant, account, minimum] = await Promise.all([
    service.from('businesses').select('subscription_tier,metadata').eq('id', biz.id).maybeSingle(),
    service.from('business_bank_accounts').select('bank_name,account_number,account_name').eq('business_id', biz.id).eq('is_default', true).eq('is_active', true).maybeSingle(),
    service.from('platform_settings').select('value').eq('key', 'minimum_bank_transfer').maybeSingle(),
  ]);
  if (merchant.error || account.error || minimum.error) throw new Error('Managed payment eligibility unavailable');
  const min = minimum.data?.value?.NG;
  const eligible = !!merchant.data && ['growth', 'business'].includes(merchant.data.subscription_tier)
    && merchant.data.metadata?.bank_transfer_enabled === true && typeof min === 'number' && Number.isFinite(min) && min >= 0 && total >= min
    && !!account.data && (['bank_name', 'account_number', 'account_name'] as const).every(key => typeof account.data?.[key] === 'string' && account.data[key].trim());
  return eligible && await managedProviderConfigured(service, biz.id, biz.gateway);
}

export async function managedDirectRefund(service: SupabaseClient, businessId: string, paymentId: string): Promise<boolean> {
  const mode = await bankRpc<unknown>(service, 'refund_mode', { p_business: businessId, p_payment: paymentId });
  if (typeof mode !== 'boolean') throw new Error('Refund authority unavailable');
  return mode;
}
