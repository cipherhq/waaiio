/**
 * Waaiio Delivery PR-5b (M618): the per-minute desk timer: stop checks (SC4/SC5/SC6), the daily reconciliation (SC1),
 * WhatsApp desk alerts, their email backup and the daily Owner report (lib/waaiio-delivery/desk-alerts.ts). It keeps
 * running while waaiio_delivery_enabled is off, like the jobs cron: jobs that already exist still finish, so their
 * problems still reach the desk and the money is still reconciled and reported (Owner default, awaiting decision).
 * Nothing new can start: no order gets a Waaiio Delivery record while the switch is off. Emails go only to the address
 * set on the desk page.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { verifyCronAuth } from '@/lib/cron-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { waaiioDeliveryOn } from '@/lib/waaiio-delivery/jobs/sender';
import { runDeskTimer } from '@/lib/waaiio-delivery/desk-alerts';

export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  try {
    const db = createServiceClient();
    const enabled = await waaiioDeliveryOn(db);
    return NextResponse.json({ enabled, ...(await runDeskTimer(db, 40_000)) });
  } catch (err) {
    logger.withContext({ op: 'waaiio_delivery.desk_cron', ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Desk timer failed');
    return NextResponse.json({ error: 'Waaiio Delivery desk run could not complete' }, { status: 503 });
  }
}
