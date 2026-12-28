import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUp, StepUpError } from '@/lib/admin-step-up';
import { logAdminAudit } from '@/lib/admin-audit';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { customerFeePublicFrom } from '@/lib/payments/customerFeePublic';
import {
  customerFeeNoticeProblem, customerFeeNoticeStatus, customerFeeNoticeWaiverReasonProblem, runCustomerFeeNotice,
  CUSTOMER_FEE_NOTICE_KIND,
} from '@/lib/payments/customerFeeNotice';

/**
 * Telling a country's shops before it opens the payment fee (fee pass-on F57, S31).
 *
 * POST mode='preview': any admin. Who in the country is told, to be sent, to be retried, or
 *   started with no result. Sends nothing.
 * POST mode='send': full admin, with the second-step check ('admin_broadcast', bound to this
 *   country and opening date). Sends to shops not yet told and retries known failures, one batch;
 *   run again for the rest. Refused until the public words are live, because the email says the
 *   terms have been updated.
 *
 * The opening must be at least 30 days away. The one exception is `withoutNotice: true`, which a
 * full admin chooses on purpose with a reason (Owner decision 2026-12-28, "open at release"): the
 * opening may then be today or later. On send the choice and the reason are bound to the security
 * check and kept in the admin audit record. Shops still turn the fee on themselves.
 */

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const METHODS = 'POST, OPTIONS';

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: adminCorsHeaders(request.headers.get('origin'), METHODS) });
}

export async function POST(request: NextRequest) {
  const cors = adminCorsHeaders(request.headers.get('origin'), METHODS);
  try {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const mode = body?.mode;
    if (mode !== 'preview' && mode !== 'send') {
      return NextResponse.json({ error: "mode must be 'preview' or 'send'" }, { status: 400, headers: cors });
    }
    const admin = await requirePlatformAdmin(request, mode === 'send' ? { requiredRole: 'admin' } : undefined);
    if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403, headers: cors });

    const country = body!.country;
    const opensOn = body!.opensOn;
    if (body!.withoutNotice !== undefined && typeof body!.withoutNotice !== 'boolean') {
      return NextResponse.json({ error: 'withoutNotice must be true or false.', code: 'validation_error' }, { status: 400, headers: cors });
    }
    const withoutNotice = body!.withoutNotice === true;
    const problem = customerFeeNoticeProblem(country, opensOn, undefined, { withoutNotice });
    if (problem) return NextResponse.json({ error: problem, code: 'validation_error' }, { status: 400, headers: cors });
    const cc = country as string;
    const opens = opensOn as string;
    const publicFrom = customerFeePublicFrom();
    const db = createServiceClient();

    if (mode === 'preview') {
      const shops = await customerFeeNoticeStatus(db, cc);
      return NextResponse.json({ country: cc, opensOn: opens, publicFrom, shops }, { headers: cors });
    }

    const reasonProblem = withoutNotice ? customerFeeNoticeWaiverReasonProblem(body!.withoutNoticeReason) : null;
    if (reasonProblem) return NextResponse.json({ error: reasonProblem, code: 'validation_error' }, { status: 400, headers: cors });
    const waiverReason = withoutNotice ? (body!.withoutNoticeReason as string).trim() : null;

    if (!publicFrom) {
      return NextResponse.json({
        error: 'The public pages do not mention the payment fee yet, so the shops cannot be told that the terms have changed.',
        code: 'public_words_off',
      }, { status: 409, headers: cors });
    }

    try {
      await consumeStepUp(admin, typeof body!.stepUpId === 'string' ? body!.stepUpId : '', 'admin_broadcast', null, {
        kind: CUSTOMER_FEE_NOTICE_KIND, country: cc, opens_on: opens,
        // Only when chosen, so the default check is bound exactly as before.
        ...(withoutNotice ? { without_notice: true, without_notice_reason: waiverReason } : {}),
      });
    } catch (err) {
      const msg = err instanceof StepUpError ? err.message : 'Step-up authorization required';
      return NextResponse.json({ error: msg, code: 'step_up_required' }, { status: 403, headers: cors });
    }

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
    const result = await runCustomerFeeNotice(db, { country: cc, opensOn: opens, appUrl });

    const { error: auditError } = await logAdminAudit({
      actorId: admin.userId,
      action: 'customer_fee_notice_sent',
      entityType: 'customer_fee_notice',
      entityId: null,
      details: {
        country: cc, opens_on: opens, without_notice: withoutNotice, without_notice_reason: waiverReason,
        sent: result.sent, failed: result.failed.length,
        started_no_result: result.startedNoResult.length, remaining: result.remaining,
        stopped: result.stoppedReason ?? null,
      },
    });
    if (auditError) logger.error('[CUSTOMER_FEE_NOTICE] audit failed', { message: String(auditError) });

    return NextResponse.json(result, { status: result.stoppedReason ? 500 : 200, headers: cors });
  } catch (err) {
    logger.error('[CUSTOMER_FEE_NOTICE] failed', { message: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: 'Could not tell the shops. Nothing more was sent.' }, { status: 500, headers: cors });
  }
}
