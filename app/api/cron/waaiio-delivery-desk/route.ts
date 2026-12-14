/**
 * Waaiio Delivery PR-5b (M618): the per-minute desk timer: stop checks (SC4/SC5/SC6), the daily reconciliation (SC1),
 * WhatsApp desk alerts, their email backup and the daily Owner report (lib/waaiio-delivery/desk-alerts.ts). Off (one
 * setting read) while waaiio_delivery_enabled is off. Emails go only to the address set on the desk page.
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
    if (!(await waaiioDeliveryOn(db))) return NextResponse.json({ enabled: false });
    return NextResponse.json({ enabled: true, ...(await runDeskTimer(db, 40_000)) });
  } catch (err) {
    logger.withContext({ op: 'waaiio_delivery.desk_cron', ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Desk timer failed');
    return NextResponse.json({ error: 'Waaiio Delivery desk run could not complete' }, { status: 503 });
  }
}
