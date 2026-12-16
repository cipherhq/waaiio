import { NextRequest, NextResponse } from 'next/server';
import { isPlatformAdminRole, requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUp, StepUpError } from '@/lib/admin-step-up';
import { logAdminAudit } from '@/lib/admin-audit';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { createServiceClient } from '@/lib/supabase/service';
import { findAuthUserByEmail } from '@/lib/onboarding/auth-user';
import { sendEmail } from '@/lib/email/client';
import { sendPlatformTemplate } from '@/lib/auth/platform-whatsapp';
import { PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/auth/signin-pause-notice';
import { readSigninEnv, signinRouteReady } from '@/lib/auth/signin-config';
import { StoreUnavailableError, clearPause, normaliseEmail } from '@/lib/auth/signin-pause';
import {
  FACTOR_REMOVED_TEMPLATE, PAUSE_CLEARED_TEMPLATE,
  PHONE_CHANGE_WARNING_DAYS, RecoveryStoreUnavailable, closeRequest, getRequest, identityChecksReady, listPendingRequests,
  phoneChangedRecently,
} from '@/lib/auth/two-step-recovery';
import { NEW_W13_SUBJECT, NEW_W14_SUBJECT, w13Removed, w14PauseCleared } from '@/lib/auth/recovery-messages';
import { logger } from '@/lib/logger';
import { wrap } from '@/lib/email/templates';

/**
 * Admin sign-in recovery (#1175 F16, F17, S18). Admin role only, aal2
 * (requirePlatformAdmin), a single-use step-up bound to the operation
 * (SEC-005; M560 actions), an audit record written before the change, and a
 * notice to the account owner. An admin can never act on their own account.
 *
 * GET                → lost-authenticator requests waiting for an admin.
 * POST clear_pause   → end a merchant's or another admin's sign-in pause (F16, W14).
 * POST remove_factor → remove a merchant's lost authenticator (F17, W13), only
 *                      when the identity checks are done: WhatsApp code plus
 *                      email link, or for no email the code plus the admin's
 *                      call and recent-activity confirmation (Q16).
 */

const realEmail = (email: string | null | undefined) => {
  const e = (email || '').toLowerCase();
  return e && !e.endsWith(PLACEHOLDER_EMAIL_DOMAIN) ? e : null;
};
/** A notice that fails never turns a finished change into an error; the admin is told instead. */
async function tryNotice(send: () => Promise<boolean>): Promise<boolean> {
  try { return await send(); } catch { logger.warn('[ADMIN-SIGNIN-RECOVERY] Notice not sent'); return false; }
}
const dateParam = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

/** When the business phone (the earliest business, where the code went) last changed; null = not known (M561). */
async function businessPhoneChangedAt(service: ReturnType<typeof createServiceClient>, userId: string): Promise<string | null> {
  const { data, error } = await service
    .from('businesses').select('phone_changed_at').eq('owner_id', userId)
    .order('created_at', { ascending: true }).limit(1).maybeSingle();
  if (error) throw new Error('business unreadable');
  return (data?.phone_changed_at as string | null | undefined) ?? null;
}

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: adminCorsHeaders(request.headers.get('origin'), 'GET, POST, OPTIONS') });
}

export async function GET(request: NextRequest) {
  const cors = adminCorsHeaders(request.headers.get('origin'), 'GET, POST, OPTIONS');
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403, headers: cors });
  try {
    const requests = await listPendingRequests();
    const service = createServiceClient();
    const changed = await Promise.all(requests.map(r => businessPhoneChangedAt(service, r.userId)));
    return NextResponse.json({
      phoneChangeWarningDays: PHONE_CHANGE_WARNING_DAYS,
      requests: requests.map((r, i) => ({
        requestId: r.id,
        userId: r.userId,
        email: r.email,
        businessName: r.businessName,
        phoneLast4: r.phone.replace(/\D/g, '').slice(-4),
        hasEmail: !!r.email,
        codeConfirmed: r.codeConfirmed,
        emailConfirmed: r.emailConfirmed,
        createdAt: new Date(r.createdAt).toISOString(),
        phoneChangedAt: changed[i],
        phoneChangedRecently: phoneChangedRecently(changed[i]),
      })),
    }, { headers: { ...cors, 'Cache-Control': 'no-store' } });
  } catch {
    // The store or the business lookup is down: same answer either way.
    return NextResponse.json({ error: 'Recovery requests are unavailable right now.' }, { status: 503, headers: cors });
  }
}

export async function POST(request: NextRequest) {
  const cors = adminCorsHeaders(request.headers.get('origin'), 'GET, POST, OPTIONS');
  const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers: cors });
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return fail('Unauthorized', 403);

  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return fail('Invalid request', 400); }
  const stepUpId = typeof body.stepUpId === 'string' ? body.stepUpId : '';
  if (!stepUpId) return fail('Step-up required', 403);
  const service = createServiceClient();

  try {
    if (body.action === 'clear_pause') {
      const email = typeof body.email === 'string' ? normaliseEmail(body.email) : '';
      const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
      if (!email || !reason) return fail('Email and reason are required', 400);
      if (!signinRouteReady()) return fail('Sign-in pauses are not switched on yet.', 409);
      const target = await findAuthUserByEmail(service, email);
      if (!target) return fail('No account with that email', 404);
      if (target.id === admin.userId) return fail('You cannot clear your own sign-in pause.', 403);

      // Bound to the normalised email the admin confirmed, and the reason.
      await consumeStepUp(admin, stepUpId, 'signin_pause_clear', email, { email, reason });
      const { error: auditError } = await logAdminAudit({
        actorId: admin.userId, action: 'signin_pause_cleared', entityType: 'user', entityId: target.id,
        details: { reason }, ipAddress: request.headers.get('x-real-ip'),
      });
      if (auditError) return fail('The audit record could not be written; nothing was changed.', 500);
      await clearPause(readSigninEnv().supabaseSecretKey, email);

      const notice = w14PauseCleared(new Date());
      const to = realEmail(target.email);
      let notified = false;
      if (to) notified = await tryNotice(async () => (await sendEmail({ to, subject: NEW_W14_SUBJECT, html: wrap(`<p>${notice}</p>`) })).success);
      else if (target.phone_confirmed_at && target.phone) {
        const phone = target.phone;
        notified = await tryNotice(() => sendPlatformTemplate(phone, PAUSE_CLEARED_TEMPLATE, [dateParam(new Date())], 'signin-pause-cleared'));
      }
      return NextResponse.json({ cleared: true, notified }, { headers: cors });
    }

    if (body.action === 'remove_factor') {
      const rec = typeof body.requestId === 'string' ? await getRequest(body.requestId) : null;
      if (!rec) return fail('Request not found or expired', 404);
      if (rec.userId === admin.userId) return fail('You cannot remove your own authenticator.', 403);
      // F17 covers merchants only: never remove another admin's authenticator here.
      const { data: targetData, error: targetError } = await service.auth.admin.getUserById(rec.userId);
      if (targetError || !targetData?.user) return fail('Request not found or expired', 404);
      if (isPlatformAdminRole(targetData.user.app_metadata?.role)) return fail('This is a Waaiio admin account. It cannot be changed here.', 403);
      const calledNumber = body.calledNumber === true;
      const activityConfirmed = body.activityConfirmed === true;
      const freshIdentityCheck = body.freshIdentityCheck === true;
      if (!identityChecksReady(rec)) return fail('The merchant has not finished the identity checks.', 409);
      if (!rec.email && !(calledNumber && activityConfirmed)) {
        return fail('Call the registered number and confirm recent account activity first.', 409);
      }
      // A recent phone change: the code and the callback went to the new number.
      const recentPhoneChange = phoneChangedRecently(await businessPhoneChangedAt(service, rec.userId));
      if (!rec.email && recentPhoneChange && !freshIdentityCheck) {
        return fail('The business phone changed recently. Do a fresh identity check first.', 409);
      }

      await consumeStepUp(admin, stepUpId, 'mfa_factor_remove', rec.userId, { requestId: rec.id, calledNumber, activityConfirmed, freshIdentityCheck });
      // The audit stores that the checks were done, never what was discussed.
      const { error: auditError } = await logAdminAudit({
        actorId: admin.userId, action: 'mfa_factor_removed', entityType: 'user', entityId: rec.userId,
        details: {
          request_id: rec.id, has_email: !!rec.email, code_confirmed: rec.codeConfirmed,
          email_confirmed: rec.emailConfirmed, called_number: calledNumber, activity_confirmed: activityConfirmed,
          phone_changed_recently: recentPhoneChange, fresh_identity_check: freshIdentityCheck,
        },
        ipAddress: request.headers.get('x-real-ip'),
      });
      if (auditError) return fail('The audit record could not be written; nothing was changed.', 500);

      const { data: factorData, error: listError } = await service.auth.admin.mfa.listFactors({ userId: rec.userId });
      if (listError) return fail('Could not read the authenticators. Try again.', 503);
      for (const factor of factorData?.factors ?? []) {
        if (factor.factor_type !== 'totp') continue;
        const { error } = await service.auth.admin.mfa.deleteFactor({ userId: rec.userId, id: factor.id });
        if (error) return fail('Could not remove the authenticator. Try again.', 503);
      }
      // Bring back the two-step reminder (F17: asked to set it up again).
      const meta = { ...(targetData.user.user_metadata ?? {}), two_step_reminder_dismissed: false };
      await service.auth.admin.updateUserById(rec.userId, { user_metadata: meta });
      await closeRequest(rec);

      // The owner is told by every route we have; the admin sees if none got through.
      const notice = w13Removed(new Date());
      const email = rec.email;
      const byEmail = email ? await tryNotice(async () => (await sendEmail({ to: email, subject: NEW_W13_SUBJECT, html: wrap(`<p>${notice}</p>`) })).success) : false;
      const byWhatsApp = await tryNotice(() => sendPlatformTemplate(rec.phone, FACTOR_REMOVED_TEMPLATE, [dateParam(new Date())], 'two-step-removed'));
      return NextResponse.json({ removed: true, notified: byEmail || byWhatsApp }, { headers: cors });
    }

    return fail('Invalid action', 400);
  } catch (err) {
    if (err instanceof StepUpError) return fail(err.message, 403);
    if (err instanceof RecoveryStoreUnavailable || err instanceof StoreUnavailableError) {
      return fail('Recovery is unavailable right now.', 503);
    }
    logger.error('[ADMIN-SIGNIN-RECOVERY] Unexpected error');
    return fail('Internal error', 500);
  }
}
