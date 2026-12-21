import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { btrimSpaces, stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { isStagingTestMode } from '@/lib/staging-test-mode';
import { titanDvaStagingConfig, titanDvaWebhookSigningSecret } from '@/lib/payments/titan-dva/config';
import { finalizeTitanDvaPayment } from '@/lib/payments/titan-dva/finalization-service';
import { TitanDvaPaystack } from '@/lib/payments/titan-dva/paystack';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { parseTaxRefundSelection } from '@/lib/tax/refund-selection';
import { createServiceClient } from '@/lib/supabase/service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const uuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const hash = (v: unknown): v is string => typeof v === 'string' && SHA256.test(v);
const staging = () => process.env.WAAIIO_ENVIRONMENT === 'staging' && isStagingTestMode();
const testBusiness = () => {
  const id = process.env.TITAN_DVA_STAGING_TEST_BUSINESS_ID;
  return uuid(id) ? id.toLowerCase() : null;
};
// An absent or malformed deployment allowlist disables the recovery operation.
function heldRecoveryPin() {
  const transferId = process.env.TITAN_DVA_STAGING_HELD_RECOVERY_TRANSFER_ID;
  const orderId = process.env.TITAN_DVA_STAGING_HELD_RECOVERY_ORDER_ID;
  const proofSha256 = process.env.TITAN_DVA_STAGING_HELD_RECOVERY_PROOF_SHA256;
  return uuid(transferId) && uuid(orderId) && hash(proofSha256)
    ? {transferId: transferId.toLowerCase(), orderId: orderId.toLowerCase(), proofSha256} : null;
}
// The historical repair also requires its separately approved evidence and exact payment.
function confirmationRepairPin() {
  const held = heldRecoveryPin();
  const paymentId = process.env.TITAN_DVA_STAGING_CONFIRMATION_REPAIR_PAYMENT_ID;
  const evidenceSha256 = process.env.TITAN_DVA_STAGING_CONFIRMATION_REPAIR_EVIDENCE_SHA256;
  return held && uuid(paymentId) && hash(evidenceSha256)
    ? {...held, paymentId: paymentId.toLowerCase(), evidenceSha256} : null;
}
const json = (request: NextRequest, body: unknown, status = 200) => NextResponse.json(body, {
  status, headers: adminCorsHeaders(request.headers.get('origin')),
});
function cors(request: NextRequest, result: NextResponse) {
  for (const [key, value] of Object.entries(adminCorsHeaders(request.headers.get('origin')))) result.headers.set(key, value as string);
  return result;
}

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: adminCorsHeaders(request.headers.get('origin')) });
}

/** The explicit readiness check only reads the isolated test provider. Database decisions retain fresh step-up. */
export async function GET(request: NextRequest) {
  const query = Array.from(request.nextUrl.searchParams.entries());
  const probe = query.length > 0;
  const reply = (body: unknown, status = 200) => {
    const response = json(request, body, status);
    if (probe) response.headers.set('Cache-Control', 'no-store');
    return response;
  };
  // Only the explicit authenticated check reaches the provider; cookie-based
  // browsing and the ordinary status GET cannot cause a provider request.
  if (probe && (query.length !== 1 || query[0][0] !== 'check' || query[0][1] !== 'provider-readiness')) {
    return reply({ error: 'Invalid test provider check' }, 400);
  }
  if (probe && !/^Bearer [^\s]+$/.test(request.headers.get('Authorization') ?? '')) {
    return reply({ error: 'Unauthorized' }, 403);
  }
  const admin = await requirePlatformAdmin(request, { requiredRole: ['admin', 'finance'] });
  if (!admin?.sessionId) return reply({ error: 'Unauthorized' }, 403);
  if (!staging()) return reply({ error: 'Titan DVA administration is staging only' }, 403);
  const service = createServiceClient();
  let statusResult;
  try {
    statusResult = await service.rpc('svc_dva_admin_status', { p_admin_id: admin.userId, p_session_id: admin.sessionId });
  } catch (error) {
    if (!probe) throw error;
    return reply({ error: 'Titan DVA status could not be verified' }, 503);
  }
  if (statusResult.error || !statusResult.data) return reply({ error: 'Titan DVA status could not be verified' }, 503);
  const { data } = statusResult;
  if (probe) {
    // The existing M665 status function independently checks the current
    // role and AAL2 session against the database before any provider read.
    if (data.status !== 'ok') return reply({ error: 'Titan DVA status could not be verified' }, 503);
    return checkProviderReadiness(reply);
  }
  const businessId = testBusiness();
  const integrationId = titanDvaStagingConfig()?.provider.integrationId ?? null;
  const { data: reviewItems, error: reviewError } = await service.rpc('svc_dva_admin_w30_list', {
    p_admin_id: admin.userId, p_session_id: admin.sessionId,
    p_test_business_id: businessId, p_integration_id: integrationId, p_limit: 100,
  });
  if (reviewError || !Array.isArray(reviewItems)) return json(request, { error: 'Titan DVA review queue could not be verified' }, 503);
  let feePolicyReady = false;
  let feeConfigVersionId: string | null = null;
  if (data.status === 'ok' && businessId) {
    try {
      const fee = await service.rpc('svc_dva_fee_preflight', {p_business_id: businessId});
      if (!fee.error && fee.data?.ready === true && uuid(fee.data.config_version_id)) {
        feePolicyReady = true;
        feeConfigVersionId = fee.data.config_version_id;
      }
    } catch { /* Keep pause/removal and review available. */ }
  }
  const pin = heldRecoveryPin();
  const held = pin && reviewItems.find(item => item.business_id === businessId
    && item.transfer_id === pin.transferId && item.matched_order_id === pin.orderId
    && item.recovery_proof_sha256 === pin.proofSha256 && uuid(item.recovery_config_version_id));
  const heldRecovery = held ? {
    transfer_id: held.transfer_id, order_id: held.matched_order_id,
    proof_sha256: held.recovery_proof_sha256, config_version_id: held.recovery_config_version_id,
    amount_kobo: held.amount_kobo, grant_state: held.recovery_grant_state ?? null,
    request_id: held.recovery_request_id ?? null,
  } : null;
  // Preserve the existing review history, without exposing recovery metadata
  // for any receipt outside the deployment's exact scoped authorization.
  const reviewHistory = reviewItems.map(({matched_order_id, recovery_proof_sha256, recovery_config_version_id,
    recovery_grant_state, recovery_request_id, ...item}) => item);
  let confirmationRepair = null;
  const repairPin = confirmationRepairPin();
  if (repairPin && businessId && integrationId !== null && data.status === 'ok') {
    const result = await service.rpc('svc_dva_test_confirmation_repair_status', {
      p_admin_id: admin.userId, p_session_id: admin.sessionId, p_business_id: businessId, p_integration_id: integrationId,
    });
    const candidate = result.data?.candidate;
    if (!result.error && candidate && candidate.transfer_id === repairPin.transferId
      && candidate.payment_id === repairPin.paymentId && candidate.proof_sha256 === repairPin.proofSha256
      && candidate.evidence_sha256 === repairPin.evidenceSha256 && ['ready','applied'].includes(candidate.state)) {
      confirmationRepair = {transfer_id: repairPin.transferId, payment_id: repairPin.paymentId,
        proof_sha256: repairPin.proofSha256, evidence_sha256: repairPin.evidenceSha256, state: candidate.state};
    }
  }
  const response = json(request, { ...data, review_items: reviewHistory, confirmation_repair: confirmationRepair,
    configured_test_business_id: businessId, configured_test_integration_id: integrationId,
    fee_policy_ready: feePolicyReady, fee_config_version_id: feeConfigVersionId, held_recovery: heldRecovery });
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

/** Readiness is a separate observation, never a certification or rollout decision. */
async function checkProviderReadiness(reply: (body: unknown, status?: number) => NextResponse) {
  const config = titanDvaStagingConfig();
  const businessId = testBusiness();
  if (!config || config.provider.domain !== 'test' || !businessId || !titanDvaWebhookSigningSecret()) {
    return reply({ error: 'Staging test provider configuration unavailable' }, 409);
  }
  const integrationId = config.provider.integrationId;
  try {
    const limited = await rateLimitResponseAsync(`titan-dva-provider-readiness:${integrationId}`, 3, 60_000);
    if (limited) {
      const response = reply({ error: 'Too many test provider checks. Please try again later.' }, 429);
      const retry = limited.headers.get('Retry-After');
      if (retry && /^\d+$/.test(retry)) response.headers.set('Retry-After', retry);
      return response;
    }
  } catch {
    return reply({ error: 'Test provider check unavailable' }, 503);
  }

  let available: boolean | null = null;
  try {
    available = await new TitanDvaPaystack(config.provider).checkAvailability();
  } catch { /* The configured key or provider could not establish a verified result. */ }
  return reply({
    status: available === null ? 'unverified' : available ? 'available' : 'not_available',
    configured_test_business_id: businessId,
    configured_test_integration_id: integrationId,
    provider_domain: 'test',
    identity_verified: available !== null,
    provider_available: available,
    checked_at: new Date().toISOString(),
  }, available === null ? 503 : 200);
}

/** POST actions use the server-bound synthetic merchant and test integration.
 * Step-up parameters contain the same snake_case fields as each SQL canonical
 * descriptor (business_id/integration_id/evidence_sha256/reason, shop
 * business_id/enabled/reason, rollout enabled/integration_id/acceptance_sha256/reason,
 * refund business_id/request_id/amount_kobo/reason/tax_selection).
 */
export async function POST(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: ['admin', 'finance'] });
  if (!admin?.sessionId) return json(request, { error: 'Unauthorized' }, 403);
  if (!staging()) return json(request, { error: 'Titan DVA administration is staging only' }, 403);
  let body: Record<string, unknown>;
  try {
    const value: unknown = await request.json();
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid body');
    body = value as Record<string, unknown>;
  } catch { return json(request, { error: 'Invalid JSON' }, 400); }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return cors(request, missing);
  const reason = typeof body.reason === 'string' ? btrimSpaces(body.reason) : '';
  if (reason.length < 3 || reason.length > 500 || /[\u0000-\u001f\u007f]/.test(reason)) return json(request, { error: 'Valid reason required' }, 400);
  const config = titanDvaStagingConfig();
  const webhookConfigured = titanDvaWebhookSigningSecret() !== null;
  const businessId = testBusiness();
  const service = createServiceClient();
  const common = { p_admin_id: admin.userId, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId, p_reason: reason };
  let call: PromiseLike<{ data: unknown; error: { message?: string } | null }>;
  switch (body.action) {
    case 'configure_test':
      if (!config || !webhookConfigured || !businessId || body.businessId !== businessId || body.integrationId !== config.provider.integrationId || !hash(body.evidenceSha256)) return json(request, { error: 'Exact staging test configuration and evidence required' }, 409);
      call = service.rpc('svc_dva_admin_configure_test', { ...common, p_test_business_id: businessId, p_integration_id: config.provider.integrationId, p_evidence_sha256: body.evidenceSha256 });
      break;
    case 'set_shop':
      if (!businessId || body.businessId !== businessId || typeof body.enabled !== 'boolean' || body.enabled && (!config || !webhookConfigured)) return json(request, { error: 'Exact staging test shop required' }, 409);
      call = service.rpc('svc_dva_admin_set_shop', { ...common, p_business_id: businessId, p_enabled: body.enabled });
      break;
    case 'set_rollout': {
      if (typeof body.enabled !== 'boolean' || body.enabled && (!config || !webhookConfigured || !businessId || !hash(body.acceptanceSha256))
        || !body.enabled && body.acceptanceSha256 != null && !hash(body.acceptanceSha256)) return json(request, { error: 'Test certification acceptance required' }, 409);
      const integrationId = config?.provider.integrationId ?? null;
      if ((body.integrationId ?? null) !== integrationId) return json(request, { error: 'Test integration changed' }, 409);
      call = service.rpc('svc_dva_admin_set_rollout', { ...common, p_enabled: body.enabled, p_integration_id: integrationId, p_acceptance_sha256: body.acceptanceSha256 ?? null });
      break;
    }
    case 'authorize_held_recovery':
    case 'reconcile_held_recovery': {
      const pin = heldRecoveryPin();
      if (!/^Bearer [^\s]+$/.test(request.headers.get('Authorization') ?? '') || !config || !webhookConfigured
        || !businessId || !pin || body.businessId !== businessId || body.integrationId !== config.provider.integrationId
        || body.transferId !== pin.transferId || body.orderId !== pin.orderId || body.proofSha256 !== pin.proofSha256
        || !uuid(body.requestId) || !uuid(body.configVersionId)) {
        return json(request, {error: 'Exact authorized staging recovery scope required'}, 409);
      }
      const rpc = body.action === 'authorize_held_recovery'
        ? 'svc_dva_authorize_held_test_recovery' : 'svc_dva_reconcile_held_test_receipt';
      call = service.rpc(rpc, {...common, p_business_id: businessId, p_integration_id: config.provider.integrationId,
        p_transfer_id: pin.transferId, p_order_id: pin.orderId, p_request_id: body.requestId,
        p_proof_sha256: pin.proofSha256, p_config_version_id: body.configVersionId});
      break;
    }
    case 'repair_confirmation': {
      const pin = confirmationRepairPin();
      if (!/^Bearer [^\s]+$/.test(request.headers.get('Authorization') ?? '') || !config || !webhookConfigured
        || !businessId || !pin || body.businessId !== businessId || body.integrationId !== config.provider.integrationId
        || body.transferId !== pin.transferId || body.paymentId !== pin.paymentId || body.proofSha256 !== pin.proofSha256
        || body.evidenceSha256 !== pin.evidenceSha256 || !uuid(body.requestId)) {
        return json(request, {error: 'Exact authorized staging confirmation repair required'}, 409);
      }
      call = service.rpc('svc_dva_test_repair_confirmation', {...common, p_business_id: businessId,
        p_integration_id: config.provider.integrationId, p_transfer_id: pin.transferId, p_payment_id: pin.paymentId,
        p_request_id: body.requestId, p_proof_sha256: pin.proofSha256, p_evidence_sha256: pin.evidenceSha256});
      break;
    }
    case 'reserve_refund': {
      if (!config || !businessId || body.businessId !== businessId || !uuid(body.transferId) || !uuid(body.requestId) ||
          typeof body.amountKobo !== 'number' || !Number.isSafeInteger(body.amountKobo) || body.amountKobo <= 0) return json(request, { error: 'Exact test refund request required' }, 409);
      let selection;
      try { selection = parseTaxRefundSelection(body.taxSelection); } catch { return json(request, { error: 'Invalid refund item selection' }, 400); }
      call = service.rpc('svc_dva_reserve_admin_refund', { ...common, p_transfer_id: body.transferId, p_business_id: businessId, p_request_id: body.requestId, p_amount_kobo: body.amountKobo, p_tax_selection: selection ?? null });
      break;
    }
    default: return json(request, { error: 'Unknown action' }, 400);
  }
  const { data, error } = await call;
  if (error) {
    const stepFailure = stepUpDbError(error.message);
    if (stepFailure) return cors(request, stepFailure);
    return json(request, { error: 'Titan DVA action could not be completed' }, 503);
  }
  const result = data as { status?: string; payment_id?: string; transfer_id?: string; order_id?: string; request_id?: string; replay?: boolean; finalized?: boolean } | null;
  if (!result?.status) return json(request, { error: 'Titan DVA result could not be verified' }, 503);
  if (body.action === 'authorize_held_recovery') {
    if (result.status !== 'authorized' || result.request_id !== body.requestId) return json(request, {error: 'Recovery authorization refused'}, 409);
    return json(request, {status:'authorized', request_id: result.request_id});
  }
  if (body.action === 'reconcile_held_recovery') {
    if (result.status !== 'applied' || result.transfer_id !== body.transferId || result.order_id !== body.orderId || !uuid(result.payment_id)) {
      return json(request, {error: 'Recovery could not be confirmed'}, 409);
    }
    if (result.replay === true) return json(request, {status:'applied', transfer_id: result.transfer_id,
      order_id: result.order_id, replay: true, finalization_status: result.finalized === true ? 'completed' : 'processing'});
    if (result.replay !== false) return json(request, {error: 'Recovery result could not be verified'}, 503);
    const finalization = await finalizeTitanDvaPayment(service, result.payment_id, true);
    return json(request, {status:'applied', transfer_id: result.transfer_id, order_id: result.order_id,
      finalization_status: finalization.status});
  }
  if (body.action === 'repair_confirmation') {
    if (result.status !== 'applied' || !uuid(result.payment_id) || result.payment_id !== body.paymentId || result.transfer_id !== body.transferId) {
      return json(request, {error: 'Confirmation repair could not be confirmed'}, 409);
    }
    if (result.replay === true) return json(request, {status:'applied', payment_id:result.payment_id,
      transfer_id:result.transfer_id, replay:true});
    if (result.replay !== false) return json(request, {error:'Repair result could not be verified'}, 503);
    // Resume the existing finalized confirmation authority. The master/manifest
    // claims deduplicate against the normal cron; no direct provider call here.
    const finalization = await finalizeTitanDvaPayment(service, result.payment_id, true);
    return json(request, {status:'applied', payment_id:result.payment_id, transfer_id:result.transfer_id,
      finalization_status:finalization.status});
  }
  const accepted = ['configured','reserved','returning','provider_unclear','verified_processed','returned','refund_failed','review','declined'].includes(result.status);
  return json(request, result, accepted ? 200 : 409);
}
