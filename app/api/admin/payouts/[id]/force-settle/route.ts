import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';

/**
 * POST /api/admin/payouts/[id]/force-settle — retired (refund fix PR 4).
 *
 * It recorded an already-sent bank transfer whose confirmation failed by
 * writing a shortfall line with no source, which the database now refuses
 * (one source per line, M570). Manual settlement of Waaiio-held money stays
 * through /api/admin/payouts/[id]/confirm-settlement; when that refuses
 * because a refund changed what the shop is owed, the admin answers "I already
 * sent it" or "I have not sent it" (record sent / cancel unsent, M572).
 * Nothing is read or written here and no step-up is consumed.
 */
export async function POST(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  }
  return NextResponse.json({
    error: 'This action has been retired. Confirm the settlement instead; if it is refused, record whether the transfer was already sent.',
    code: 'route_retired',
  }, { status: 410 });
}
