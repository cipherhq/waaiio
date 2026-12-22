import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { isStagingTestMode } from '@/lib/staging-test-mode';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyPaystackSplitQa } from '@/lib/payments/provider-adapters';

const ORIGIN = 'https://admin-staging.waaiio.com';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_WINDOW_MS = 2 * 60 * 60 * 1000;
const KEYS = ['paymentId', 'businessId', 'connectionId', 'invoiceId', 'reference', 'amountMinor', 'currency', 'gatewayFeeMinor', 'merchantMinor', 'waaiioMinor', 'issuedAt', 'expiresAt'];

type Pin = { paymentId: string; businessId: string; connectionId: string; invoiceId: string; reference: string; amountMinor: number; currency: 'NGN'; gatewayFeeMinor: number; merchantMinor: number; waaiioMinor: number; issuedAt: string; expiresAt: string };
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
function instant(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
function readPin(): Pin | null {
  if (process.env.WAAIIO_ENVIRONMENT !== 'staging' || process.env.VERCEL_ENV !== 'production'
    || !isStagingTestMode() || process.env.ENABLE_PAYOUTS === 'true') return null;
  try {
    const p = JSON.parse(process.env.PAYOUT_BYO_PROVIDER_QA_PIN || 'null') as Pin;
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).length !== KEYS.length || KEYS.some(k => !Object.hasOwn(p,k))) return null;
    if (![p.paymentId,p.businessId,p.connectionId,p.invoiceId].every(isUuid)
      || typeof p.reference !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(p.reference) || p.currency !== 'NGN'
      || p.amountMinor !== 100000 || p.gatewayFeeMinor !== 1500 || p.waaiioMinor !== 1000 || p.merchantMinor !== 97500
      || !instant(p.issuedAt) || !instant(p.expiresAt)) return null;
    const issued = Date.parse(p.issuedAt), expires = Date.parse(p.expiresAt), now = Date.now();
    return issued <= now && expires > now && expires > issued && expires - issued <= MAX_WINDOW_MS ? p : null;
  } catch { return null; }
}
function samePin(pin: Pin): boolean { const fresh = readPin(); return !!fresh && KEYS.every(k => pin[k as keyof Pin] === fresh[k as keyof Pin]); }

// Select only scope/proof fields, including explicit routing metadata projections.
async function verifiedPaymentSnapshot(db: SupabaseClient, pin: Pin): Promise<string | null> {
  const [payment,business,invoice,fees] = await Promise.all([
    db.from('payments').select('id,business_id,invoice_id,gateway,gateway_reference,amount,currency,status,finalization_completed_at,gateway_fee,gateway_fee_contract_version,verified_gateway_fee,gateway_fee_claim_sealed_at,gateway_fee_claim_snapshot,refund_amount,refunded_at,payment_origin:metadata->>payment_origin,provider_connection_id:metadata->>provider_connection_id,byo_business_id:metadata->>byo_business_id').eq('id',pin.paymentId).eq('business_id',pin.businessId).maybeSingle(),
    db.from('businesses').select('id,name,status,country_code,owner_id').eq('id',pin.businessId).maybeSingle(),
    db.from('invoices').select('id,business_id,status,reference_code,currency,total_amount,amount_paid').eq('id',pin.invoiceId).eq('business_id',pin.businessId).maybeSingle(),
    db.from('platform_fees').select('id,payment_id,business_id,is_direct_transfer,fee_total,gateway_fee,transaction_amount,waived,refunded_at').eq('payment_id',pin.paymentId).eq('business_id',pin.businessId),
  ]);
  if ([payment,business,invoice,fees].some(r=>r.error) || !payment.data || !business.data || !invoice.data || !Array.isArray(fees.data) || fees.data.length !== 1) return null;
  const p=payment.data, b=business.data, i=invoice.data, f=fees.data[0];
  const minor=(value: unknown) => value!=null && Number.isFinite(Number(value)) ? Math.round(Number(value)*100) : null;
  if (p.id!==pin.paymentId || p.business_id!==pin.businessId || p.invoice_id!==pin.invoiceId || p.gateway!=='paystack'
    || p.gateway_reference!==pin.reference || p.currency!==pin.currency || p.status!=='success' || !p.finalization_completed_at
    || p.refunded_at!==null || Number(p.refund_amount||0)!==0 || minor(p.amount)!==pin.amountMinor || !p.gateway_fee_claim_sealed_at
    || p.gateway_fee_contract_version!==1 || minor(p.gateway_fee)!==pin.gatewayFeeMinor || minor(p.verified_gateway_fee)!==pin.gatewayFeeMinor || minor(p.gateway_fee_claim_snapshot)!==pin.gatewayFeeMinor
    || p.payment_origin!=='byo' || p.provider_connection_id!==pin.connectionId || p.byo_business_id!==pin.businessId
    || b.id!==pin.businessId || b.name!=='TestBiz' || b.status!=='active' || b.country_code!=='NG' || !isUuid(b.owner_id)
    || i.id!==pin.invoiceId || i.business_id!==pin.businessId || i.status!=='paid' || i.reference_code!=='WA-IN-1272'
    || i.currency!==pin.currency || minor(i.total_amount)!==pin.amountMinor || minor(i.amount_paid)!==pin.amountMinor
    || f.payment_id!==pin.paymentId || f.business_id!==pin.businessId || f.is_direct_transfer!==true || f.waived!==false
    || f.refunded_at!==null || minor(f.transaction_amount)!==pin.amountMinor || minor(f.gateway_fee)!==pin.gatewayFeeMinor || minor(f.fee_total)!==pin.waaiioMinor) return null;
  return JSON.stringify([p.id,p.business_id,p.invoice_id,p.status,p.gateway_reference,p.amount,p.currency,p.finalization_completed_at,p.gateway_fee_claim_sealed_at,p.gateway_fee_claim_snapshot,p.verified_gateway_fee,p.gateway_fee,p.gateway_fee_contract_version,p.payment_origin,p.provider_connection_id,p.byo_business_id,b.owner_id,i.id,i.status,i.currency,i.total_amount,i.amount_paid,f]);
}
function reply(request: NextRequest, body: object, status=200) {
  return NextResponse.json(body, { status, headers: {...adminCorsHeaders(ORIGIN,'GET, OPTIONS'), 'Cache-Control':'no-store, private'} });
}
export function OPTIONS(request: NextRequest) {
  return new NextResponse(null, {status: request.headers.get('origin')===ORIGIN?204:403,headers:{...adminCorsHeaders(ORIGIN,'GET, OPTIONS'),'Cache-Control':'no-store, private'}});
}
export async function GET(request: NextRequest) {
  const pin=readPin();
  if (!pin || request.nextUrl.search || request.headers.get('origin')!==ORIGIN || !/^Bearer [^\s]+$/.test(request.headers.get('authorization')||'')) return reply(request,{status:'unavailable'},403);
  try {
    const admin=await requirePlatformAdmin(request,{requiredRole:'admin'});
    if (!admin || admin.role!=='admin' || admin.aal!=='aal2' || !admin.sessionId || !samePin(pin)) return reply(request,{status:'unavailable'},403);
    const db=createServiceClient();
    const initial=await verifiedPaymentSnapshot(db,pin);
    if (!initial) return reply(request,{status:'scope_changed'},409);
    const current=async()=>{
      if (!samePin(pin)) return false;
      const [a,snapshot]=await Promise.all([requirePlatformAdmin(request,{requiredRole:'admin'}),verifiedPaymentSnapshot(db,pin)]);
      return samePin(pin) && a?.id===admin.id && a.role==='admin' && a.aal==='aal2' && a.sessionId===admin.sessionId && snapshot===initial;
    };
    const result=await verifyPaystackSplitQa(db,pin,current,()=>samePin(pin));
    return reply(request,result,result.status==='scope_changed'?409:200);
  } catch { return reply(request,{status:'unavailable'},503); }
}
