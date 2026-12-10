/**
 * Waaiio Delivery refunds admin (M609, X8 = B; WD-M5, WD-M16; AT-14). Refunds of the delivery part only: Waaiio's own
 * money on its own Paystack (route B1), a provider partial refund. Never a merchant refund, payout line, fee return or
 * tax; a merchant "full refund" never includes it. Money out: admin + finance roles, and a step-up bound to the payment,
 * the amount in kobo, the request key and the reason (lib/waaiio-delivery/refund-step-up.ts), consumed inside
 * private.wdm_request_delivery_refund under the payment-row lock every refund of the payment takes.
 *
 *   POST { action: 'request', paymentId, amountMinor, reason, requestKey, stepUpId }   → sent to Paystack at once
 *   POST { action: 'recheck', refundId }      a refund Paystack left pending: asked again (read only)
 *
 * The desk screen that uses these is PR-5; until then the feature switch stays off and no delivery payment exists.
 */
import type { NextRequest } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import type { PlatformAdminRole } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminPreflight, adminResponder, readJsonObject, UUID_RE } from '@/lib/admin-route';
import { stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { trimSpaces } from '@/lib/waaiio-delivery/step-up-params';
import { recheckDeliveryRefund, requestDeliveryRefund } from '@/lib/waaiio-delivery/refunds';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';
const METHODS = 'POST, OPTIONS';
const MONEY: PlatformAdminRole[] = ['admin', 'finance'];
const REFUSAL = /wdm_refund_refused: ([a-z_]+)/;

export async function OPTIONS(request: NextRequest) {
  return adminPreflight(request, METHODS);
}

export async function POST(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const admin = await requirePlatformAdmin(request, { requiredRole: MONEY });
  if (!admin) return reply({ error: 'Unauthorized' }, 403);
  const body = await readJsonObject(request);
  if (!body) return reply({ error: 'Invalid request' }, 400);
  const service = createServiceClient();

  try {
    if (body.action === 'recheck') {
      if (typeof body.refundId !== 'string' || !UUID_RE.test(body.refundId)) return reply({ error: 'Invalid request' }, 400);
      return reply({ success: true, result: await recheckDeliveryRefund(service, body.refundId) });
    }
    if (body.action !== 'request') return reply({ error: 'Unknown action' }, 400);

    const missing = stepUpPresent(body.stepUpId, admin.sessionId);
    if (missing) return missing;
    if (typeof body.paymentId !== 'string' || !UUID_RE.test(body.paymentId)
      // Lowercase, as the database prints the key into the step-up text.
      || typeof body.requestKey !== 'string' || !UUID_RE.test(body.requestKey) || body.requestKey !== body.requestKey.toLowerCase()
      || !Number.isSafeInteger(body.amountMinor) || (body.amountMinor as number) <= 0
      || typeof body.reason !== 'string') {
      return reply({ error: 'Invalid request' }, 400);
    }
    const result = await requestDeliveryRefund(service, {
      requestKey: body.requestKey, paymentId: body.paymentId, amount: (body.amountMinor as number) / 100,
      reason: trimSpaces(body.reason), adminId: admin.userId, sessionId: admin.sessionId!, stepUpId: body.stepUpId as string,
    });
    if (!result.ok) {
      const stepUp = stepUpDbError(result.error.message);
      if (stepUp) return stepUp;
      const refused = REFUSAL.exec(result.error.message ?? '');
      if (refused) return reply({ error: refused[1], code: `wdm_refund_refused_${refused[1]}` }, 409);
      logger.withContext({ op: 'waaiio_delivery.refund.request', ...safeLogErrorContext(result.error) })
        .error('[WAAIIO-DELIVERY] Delivery refund request failed');
      return reply({ error: 'The refund was not saved. Please try again.' }, 500);
    }
    return reply({ success: true, result: { refundId: result.refundId, status: result.status, replay: result.replay } });
  } catch (err) {
    logger.withContext({ op: 'waaiio_delivery.refund', ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Delivery refund failed');
    return reply({ error: 'The refund could not be completed. Please check its status.' }, 500);
  }
}
