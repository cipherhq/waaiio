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
import { sameOrigin, clientAddress } from '@/lib/rider-dispatch/web';

export const NO_STORE = { 'Cache-Control': 'no-store' };

export const riderJson = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

/** Per address: 60 a minute for reads and changes alike (the database adds 20 sign-ins an hour per address). */
export async function riderGate(request: NextRequest, opts: { change: boolean }): Promise<SupabaseClient | NextResponse> {
  const db = createServiceClient();
  if (!(await riderDispatchOn(db))) return riderJson({ error: 'not_found' }, 404);
  if (opts.change && !sameOrigin(request)) return riderJson({ error: 'forbidden' }, 403);
  const limited = await rateLimitResponseAsync(`rider_web:ip:${hashRiderWeb('ip', clientAddress(request))}`, 60, 60_000);
  if (limited) return riderJson({ state: 'too_many' }, 429);
  return db;
}

/** Per number, for a signed-in rider's actions: 30 a minute. */
export async function riderNumberLimited(phone: string): Promise<NextResponse | null> {
  const limited = await rateLimitResponseAsync(`rider_web:num:${hashRiderWeb('ip', `n:${phone}`)}`, 30, 60_000);
  return limited ? riderJson({ state: 'too_many' }, 429) : null;
}
