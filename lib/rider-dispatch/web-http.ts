/**
 * Rider dispatch slice D: what every /api/rider/* route does first (S23). The platform switch (off → 404,
 * as if the page did not exist), the same-origin check on every change (CSRF), a per-address limit, and
 * no-store answers. Rider routes use only the service client and the rider cookie: they never read the
 * Supabase sign-in cookie.
 */
import { NextResponse, type NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { riderDispatchOn, hashRiderWeb } from '@/lib/rider-dispatch/server';
import { sameOrigin, clientAddress, isUuid, RIDER_SESSION_COOKIE, RIDER_LOGIN_COOKIE } from '@/lib/rider-dispatch/web';

export const NO_STORE = { 'Cache-Control': 'no-store' };

export const riderJson = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

/**
 * Limits (A P2-A): many riders can share one public address (mobile carrier NAT, a hub's Wi-Fi), so each
 * address gets a wide ceiling of 600 a minute, and each rider a bucket of 60 a minute keyed by their own
 * session or sign-in cookie (by the address when there is no cookie). A per-minute refusal answers
 * `slow_down`; the database's hourly sign-in limits answer `too_many` (S-W64).
 */
const ADDRESS_CEILING = 600;
const PER_RIDER = 60;

function riderKey(request: NextRequest): string {
  const session = request.cookies.get(RIDER_SESSION_COOKIE)?.value;
  if (session && /^[A-Za-z0-9_-]{43}$/.test(session)) return `s:${hashRiderWeb('session', session)}`;
  const login = request.cookies.get(RIDER_LOGIN_COOKIE)?.value?.split('.')[0];
  if (login && isUuid(login)) return `l:${login}`;
  return `a:${hashRiderWeb('ip', clientAddress(request))}`;
}

export async function riderGate(request: NextRequest, opts: { change: boolean }): Promise<SupabaseClient | NextResponse> {
  const db = createServiceClient();
  if (!(await riderDispatchOn(db))) return riderJson({ error: 'not_found' }, 404);
  if (opts.change && !sameOrigin(request)) return riderJson({ error: 'forbidden' }, 403);
  const address = await rateLimitResponseAsync(`rider_web:ip:${hashRiderWeb('ip', clientAddress(request))}`, ADDRESS_CEILING, 60_000);
  if (address) return riderJson({ state: 'slow_down' }, 429);
  const rider = await rateLimitResponseAsync(`rider_web:key:${riderKey(request)}`, PER_RIDER, 60_000);
  if (rider) return riderJson({ state: 'slow_down' }, 429);
  return db;
}

/** Per number, for a signed-in rider's actions: 30 a minute. */
export async function riderNumberLimited(phone: string): Promise<NextResponse | null> {
  const limited = await rateLimitResponseAsync(`rider_web:num:${hashRiderWeb('ip', `n:${phone}`)}`, 30, 60_000);
  return limited ? riderJson({ state: 'slow_down' }, 429) : null;
}

/** The session read failed (not ended): answer 503 and keep the cookie (B P2-1). */
export const riderUnavailable = () => riderJson({ error: 'unavailable' }, 503);
