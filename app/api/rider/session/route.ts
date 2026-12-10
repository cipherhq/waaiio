/**
 * Rider dispatch slice D, F55/F57/F68: GET is everything the signed-in rider's page shows, read for this
 * number only; DELETE signs out (this device, or every device with ?all=1). An ended session (signed out,
 * 12 h, suspended, no Invited/Active/Paused link left) answers 401 and clears the cookie; a failed session
 * read answers 503 and keeps it.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { RIDER_SESSION_COOKIE, RiderSessionUnavailable, cookieOptions, loadRiderOverview, readRiderSession, type RiderWebSession } from '@/lib/rider-dispatch/web';
import { riderGate, riderJson, riderUnavailable } from '@/lib/rider-dispatch/web-http';

function ended(state: 'signed_out' | 'ended' = 'ended') {
  const res = riderJson({ state }, 401);
  res.cookies.set(RIDER_SESSION_COOKIE, '', cookieOptions(0));
  return res;
}

export async function GET(request: NextRequest) {
  const gate = await riderGate(request, { change: false });
  if (gate instanceof NextResponse) return gate;
  const hadCookie = !!request.cookies.get(RIDER_SESSION_COOKIE)?.value;
  let session: RiderWebSession | null;
  try { session = await readRiderSession(gate, request); } catch (err) {
    if (err instanceof RiderSessionUnavailable) return riderUnavailable();
    throw err;
  }
  if (!session) return hadCookie ? ended('ended') : riderJson({ state: 'signed_out' }, 401);
  try {
    return riderJson({ state: 'signed_in', ...(await loadRiderOverview(gate, session)) });
  } catch (err) {
    logger.withContext({ op: 'rider_web.overview', ...safeLogErrorContext(err) }).error('[RIDER-WEB] Page read failed');
    return riderJson({ error: 'unavailable' }, 503);
  }
}

export async function DELETE(request: NextRequest) {
  const gate = await riderGate(request, { change: true });
  if (gate instanceof NextResponse) return gate;
  let session: RiderWebSession | null;
  // A failed read must not report "signed out" while the session still stands (B P2-1).
  try { session = await readRiderSession(gate, request); } catch (err) {
    if (err instanceof RiderSessionUnavailable) return riderUnavailable();
    throw err;
  }
  if (session) {
    const all = request.nextUrl.searchParams.get('all') === '1';
    const { error } = await gate.rpc('svc_rider_web_sessions_revoke', { p_phone: session.phone, p_session_id: all ? null : session.sessionId });
    if (error) {
      logger.withContext({ op: 'rider_web.sign_out', ...safeLogErrorContext(error) }).error('[RIDER-WEB] Sign out failed');
      return riderJson({ error: 'unavailable' }, 503);
    }
  }
  return ended('signed_out');
}
