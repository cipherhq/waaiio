/**
 * Waaiio Delivery PR-6 (M624): the per-minute rider payout run (lib/waaiio-delivery/payouts/worker.ts). Does nothing
 * while waaiio_delivery_enabled is off or PAYSTACK_RIDER_PAYOUT_SECRET_KEY is missing (fails closed).
 */
import { NextResponse, type NextRequest } from 'next/server';
import { verifyCronAuth } from '@/lib/cron-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { runRiderPayouts } from '@/lib/waaiio-delivery/payouts/worker';

export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  try {
    const result = await runRiderPayouts(createServiceClient(), { limit: 20, budgetMs: 45_000 });
    return NextResponse.json(result);
  } catch (err) {
    logger.withContext({ op: 'waaiio_delivery.payouts.cron', ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Payout run failed');
    return NextResponse.json({ error: 'Payout run could not complete' }, { status: 503 });
  }
}
