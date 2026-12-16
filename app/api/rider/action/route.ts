/**
 * Rider dispatch slice D, F55–F57: one rider action from the web page — answer an invite, On duty / Off duty
 * / Leave for one of the rider's own shops (named by the rider's own link id, never a business id), Accept /
 * Can't take it / Show pickup code / Delivered on a job, or the customer's delivery code. The session is
 * re-checked first and again inside each svc_ function; the same functions and the same atomic claim as
 * WhatsApp decide (S6), so a web tap racing a WhatsApp tap still has one winner.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { RIDER_SESSION_COOKIE, RiderSessionUnavailable, cookieOptions, parseAction, readRiderSession, runAction, type RiderWebSession } from '@/lib/rider-dispatch/web';
import { riderGate, riderJson, riderNumberLimited, riderUnavailable } from '@/lib/rider-dispatch/web-http';

function ended() {
  const res = riderJson({ state: 'ended' }, 401);
  res.cookies.set(RIDER_SESSION_COOKIE, '', cookieOptions(0));
  return res;
}

export async function POST(request: NextRequest) {
  const gate = await riderGate(request, { change: true });
  if (gate instanceof NextResponse) return gate;
  let session: RiderWebSession | null;
  try { session = await readRiderSession(gate, request); } catch (err) {
    if (err instanceof RiderSessionUnavailable) return riderUnavailable(); // B P2-1: keep the cookie
    throw err;
  }
  if (!session) return ended();
  const limited = await riderNumberLimited(session.phone);
  if (limited) return limited;
  let body: unknown;
  try { body = await request.json(); } catch { return riderJson({ error: 'invalid' }, 400); }
  const action = parseAction(body);
  if (!action) return riderJson({ error: 'invalid' }, 400);
  try {
    const result = await runAction(gate, session, action);
    if (result.ended) return ended();
    return riderJson(result);
  } catch (err) {
    logger.withContext({ op: 'rider_web.action', type: action.type, ...safeLogErrorContext(err) }).error('[RIDER-WEB] Action failed');
    return riderJson({ error: 'unavailable' }, 503);
  }
}
