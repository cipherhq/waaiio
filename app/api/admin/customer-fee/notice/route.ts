import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUp, StepUpError } from '@/lib/admin-step-up';
import { logAdminAudit } from '@/lib/admin-audit';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { customerFeePublicFrom } from '@/lib/payments/customerFeePublic';
import {
  customerFeeNoticeProblem, customerFeeNoticeStatus, runCustomerFeeNotice, CUSTOMER_FEE_NOTICE_KIND,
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
    const problem = customerFeeNoticeProblem(country, opensOn);
    if (problem) return NextResponse.json({ error: problem, code: 'validation_error' }, { status: 400, headers: cors });
    const cc = country as string;
    const opens = opensOn as string;
    const publicFrom = customerFeePublicFrom();
    const db = createServiceClient();

    if (mode === 'preview') {
      const shops = await customerFeeNoticeStatus(db, cc);
      return NextResponse.json({ country: cc, opensOn: opens, publicFrom, shops }, { headers: cors });
    }

    if (!publicFrom) {
      return NextResponse.json({
        error: 'The public pages do not mention the payment fee yet, so the shops cannot be told that the terms have changed.',
        code: 'public_words_off',
      }, { status: 409, headers: cors });
    }

    try {
      await consumeStepUp(admin, typeof body!.stepUpId === 'string' ? body!.stepUpId : '', 'admin_broadcast', null, {
        kind: CUSTOMER_FEE_NOTICE_KIND, country: cc, opens_on: opens,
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
        country: cc, opens_on: opens, sent: result.sent, failed: result.failed.length,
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
