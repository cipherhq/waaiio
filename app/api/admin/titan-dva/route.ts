import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { btrimSpaces, stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { isStagingTestMode } from '@/lib/staging-test-mode';
import { titanDvaStagingConfig, titanDvaWebhookSigningSecret } from '@/lib/payments/titan-dva/config';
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

/** The route never returns keys or sends provider requests. Database decisions consume their exact fresh step-up. */
export async function GET(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: ['admin', 'finance'] });
  if (!admin?.sessionId) return json(request, { error: 'Unauthorized' }, 403);
  if (!staging()) return json(request, { error: 'Titan DVA administration is staging only' }, 403);
  const service = createServiceClient();
  const { data, error } = await service.rpc('svc_dva_admin_status', {
    p_admin_id: admin.userId, p_session_id: admin.sessionId,
  });
  if (error || !data) return json(request, { error: 'Titan DVA status could not be verified' }, 503);
  const businessId = testBusiness();
  const integrationId = titanDvaStagingConfig()?.provider.integrationId ?? null;
  const { data: reviewItems, error: reviewError } = await service.rpc('svc_dva_admin_w30_list', {
    p_admin_id: admin.userId, p_session_id: admin.sessionId,
    p_test_business_id: businessId, p_integration_id: integrationId, p_limit: 100,
  });
  if (reviewError || !Array.isArray(reviewItems)) return json(request, { error: 'Titan DVA review queue could not be verified' }, 503);
  return json(request, { ...data, review_items: reviewItems, configured_test_business_id: businessId, configured_test_integration_id: integrationId });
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
  const result = data as { status?: string } | null;
  if (!result?.status) return json(request, { error: 'Titan DVA result could not be verified' }, 503);
  const accepted = ['configured','reserved','returning','provider_unclear','verified_processed','returned','refund_failed','review','declined'].includes(result.status);
  return json(request, result, accepted ? 200 : 409);
}
