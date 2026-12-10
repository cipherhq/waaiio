import { NextResponse, type NextRequest } from 'next/server';
import { verifyCronAuth } from '@/lib/cron-auth';
import { retryMovedForms } from '@/lib/channels/own-number-forms';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/** Nothing new starts after 200 s; one form takes at most 60 s. */
export const maxDuration = 300;

/**
 * GET /api/cron/own-number-form-retry (every 10 minutes, #1336 S12)
 *
 * For Reconnects that moved an own number to a new Meta account 6 minutes to 24 hours ago: one automatic retry of
 * each missing WhatsApp form where a retry cannot make a duplicate, then one owner email and one support alert per
 * move while forms are still missing. Counts only in the reply.
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  return NextResponse.json({ ok: true, ...await retryMovedForms() });
}
