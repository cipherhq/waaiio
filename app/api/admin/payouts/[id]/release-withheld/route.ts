import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';

/**
 * POST /api/admin/payouts/[id]/release-withheld  { stepUpId }
 *
 * Releases money an admin withheld when rejecting a payout (B16, N17, refund
 * fix PR 5). The database function consumes a fresh step-up (action
 * payout_release_withheld, bound to the payout's amount) and marks the
 * release; the money joins the shop's next payout, created held (F65).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  const { id } = await params;
  let body: { stepUpId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;

  const { data, error } = await createServiceClient().rpc('svc_release_withheld_payout', {
    p_payout_id: id, p_admin_id: admin.userId, p_session_id: admin.sessionId, p_step_up_id: body.stepUpId,
  });
  if (error) {
    const stepUp = stepUpDbError(error.message);
    if (stepUp) return stepUp;
    const refused = /release_refused: ([a-z_]+)/.exec(error.message || '');
    if (refused) {
      const status = refused[1] === 'not_found' ? 404 : 409;
      // Owner-approved words (wording card B5, B6); an unknown code shows as it is.
      const words: Record<string, string> = { not_withheld: 'This payout is no longer withheld.', not_found: 'Payout not found.' };
      return NextResponse.json({ error: words[refused[1]] ?? refused[1], code: `release_${refused[1]}` }, { status });
    }
    logger.withContext({ op: 'payout.release_withheld', payoutId: id, ...safeLogErrorContext(error) }).error('[PAYOUT] Release of withheld money failed');
    return NextResponse.json({ error: 'The money was not released. Please try again.' }, { status: 500 });
  }
  const r = (data ?? {}) as { status?: string; amount?: number };
  return NextResponse.json({ success: true, status: 'released', amount: Number(r.amount ?? 0) });
}
