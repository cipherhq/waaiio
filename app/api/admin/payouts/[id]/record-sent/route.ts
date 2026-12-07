import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { answerChangedBankPayout } from '@/lib/payouts/changed-bank-payout';

export const dynamic = 'force-dynamic';

/** POST { reference, attestation: true, stepUpId }: "I already sent it" (W16, N5, N6). */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  return answerChangedBankPayout(request, admin, (await params).id, 'sent');
}
