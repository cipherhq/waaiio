import { NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createClient } from '@/lib/supabase/server';
import { readSigninEnv, signinRouteReady } from '@/lib/auth/signin-config';
import { StoreUnavailableError, clearPause } from '@/lib/auth/signin-pause';

/**
 * POST /api/auth/sign-in/clear-pause (#1175 C4 A, S7).
 *
 * Called by the set-new-password page after a successful reset. Ends the
 * signed-in user's own sign-in pause. Signed-in user only; it only ever
 * touches the pause of the account in the session, never one named in the body.
 */
export async function POST() {
  const supabase = await createClient();
  const { data: { user }, error } = await supabase.auth.getUser();
  if (error || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });

  // Before route mode there is no pause to clear.
  if (!signinRouteReady() || !user.email) {
    return NextResponse.json({ cleared: false }, { headers: { 'Cache-Control': 'no-store' } });
  }
  try {
    await clearPause(readSigninEnv().supabaseSecretKey, user.email);
  } catch (err) {
    if (!(err instanceof StoreUnavailableError)) throw err;
    Sentry.captureMessage('Sign-in pause store unreachable during pause clear', { level: 'error', tags: { component: 'signin-pause', operation: 'clear-pause' } });
    return NextResponse.json({ cleared: false }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
  return NextResponse.json({ cleared: true }, { headers: { 'Cache-Control': 'no-store' } });
}
