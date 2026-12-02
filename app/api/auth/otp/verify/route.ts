import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { verifyPhoneOtp, generatePhonePassword } from '@/lib/otp-phone-token';
import { checkBruteForce, recordFailure, clearFailures } from '@/lib/brute-force';
import { bindSession } from '@/lib/security/session-bind';
import { createSecurityEvent } from '@/lib/security/create-security-event';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { signinRouteReady } from '@/lib/auth/signin-config';
import { oneTimeSignIn, phoneAlreadyConfirmed } from '@/lib/auth/one-time-signin';

export async function POST(request: NextRequest) {
  try {
    const { phone, otp, pin_id } = await request.json();

    // Rate limit: 5 verify attempts per phone per 15 minutes
    if (phone) {
      const blocked = await rateLimitResponseAsync(`otp-verify:${phone}`, 5, 15 * 60 * 1000);
      if (blocked) return blocked;
    }

    const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';

    // Brute force: check phone-level and IP-level blocks
    if (phone) {
      const phoneBf = await checkBruteForce('merchant', `otp-phone:${phone}`);
      if (phoneBf.blocked) {
        return NextResponse.json(
          { message: 'Too many failed attempts. Please try again later.' },
          { status: 429 },
        );
      }
    }
    const ipBf = await checkBruteForce('merchant', `ip:${ip}`);
    if (ipBf.blocked) {
      return NextResponse.json(
        { message: 'Too many attempts. Please try again later.' },
        { status: 429 },
      );
    }

    if (!phone || !otp || !/^\d{6}$/.test(otp) || !pin_id) {
      return NextResponse.json(
        { message: 'Phone number, 6-digit OTP, and pin_id are required' },
        { status: 400 },
      );
    }

    // Verify OTP against server-side challenge
    const result = await verifyPhoneOtp(phone, otp, pin_id);
    if (!result.valid) {
      // Record brute force failure for both phone and IP
      const phoneLock = await recordFailure('merchant', `otp-phone:${phone}`);
      const ipLock = await recordFailure('merchant', `ip:${ip}`);

      // Create security alert on lockout
      if (phoneLock.locked || ipLock.locked) {
        createSecurityEvent({
          eventType: 'security.brute_force',
          severity: 'critical',
          ip,
          metadata: { phone, phone_locked: phoneLock.locked, ip_locked: ipLock.locked },
        }).catch(() => {});
      }

      return NextResponse.json(
        { message: 'Invalid or expired OTP' },
        { status: 401 },
      );
    }

    // OTP valid — clear brute force records
    await clearFailures('merchant', `otp-phone:${phone}`);
    await clearFailures('merchant', `ip:${ip}`);

    // OTP verified — now find or create the Supabase user and create a session
    const serviceClient = createServiceClient();
    const phoneEmail = `${phone.replace(/\+/g, '')}@phone.waaiio.com`;

    // Find the account for this phone. A profile's phone column can be edited
    // and is not proof of ownership, so only an account whose own confirmed
    // auth phone equals the verified phone may be signed in.
    const { data: candidateProfiles } = await serviceClient
      .from('profiles')
      .select('id')
      .eq('phone', phone)
      .limit(5);

    const verifiedDigits = phone.replace(/\D/g, '');
    let existingProfile: { id: string } | null = null;
    let hasUnconfirmedMatch = false;
    for (const candidate of candidateProfiles ?? []) {
      const { data: candidateUser, error: candidateError } = await serviceClient.auth.admin.getUserById(candidate.id);
      if (candidateError) {
        logger.withContext({ op: 'otp-verify.candidate-lookup', ...safeLogErrorContext(candidateError) }).warn('[OTP Verify] Account lookup failed');
      }
      const authDigits = (candidateUser?.user?.phone || '').replace(/\D/g, '');
      if (authDigits && authDigits === verifiedDigits && candidateUser?.user?.phone_confirmed_at) {
        existingProfile = candidate;
        break;
      }
      hasUnconfirmedMatch = true;
    }

    if (!existingProfile && hasUnconfirmedMatch) {
      // Owner decision 2026-11-06: phone login opens only accounts whose phone
      // was confirmed. Do not create a second account for this number either.
      return NextResponse.json(
        { message: 'This phone number is not confirmed for an account. Please log in with your email instead.' },
        { status: 403 },
      );
    }

    let userId: string;
    let isNewUser = false;

    if (signinRouteReady()) {
      // #1175 C1 A: no temporary password. The account is signed in with a
      // server-issued one-time sign-in, which the password pause never counts
      // (F5) and which needs no bot pass at Supabase.
      const routed = await oneTimeSignIn(serviceClient, {
        existingUserId: existingProfile?.id ?? null,
        phone,
        phoneEmail,
      });
      if (!routed.ok) return NextResponse.json({ message: routed.message }, { status: routed.status });
      userId = routed.userId;
      isNewUser = routed.isNewUser;
    } else {

      if (existingProfile) {
        userId = existingProfile.id;
        // Update user password to allow sign-in. The phone is confirmed only
        // when it isn't already this number, confirmed: re-confirming would
        // move phone_confirmed_at to now on every sign-in.
        const tempPassword = generatePhonePassword(phone);
        const { data: authBefore } = await serviceClient.auth.admin.getUserById(userId);
        await serviceClient.auth.admin.updateUserById(userId, {
          password: tempPassword,
          ...(phoneAlreadyConfirmed(authBefore?.user, phone) ? {} : { phone, phone_confirm: true }),
        });

        // Sign in using the server client (sets cookies)
        const supabase = await createClient();
        // First we need the user's email to sign in
        const { data: userData } = await serviceClient.auth.admin.getUserById(userId);
        const userEmail = userData?.user?.email || phoneEmail;

        // Update email if it was different (e.g., user signed up with real email)
        // We still need to sign in with whatever email they have
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email: userEmail,
          password: tempPassword,
        });

        if (signInError) {
          // If sign-in fails (e.g., email was different), try with phone email
          await serviceClient.auth.admin.updateUserById(userId, {
            email: phoneEmail,
            password: tempPassword,
            email_confirm: true,
          });

          const { error: retryError } = await supabase.auth.signInWithPassword({
            email: phoneEmail,
            password: tempPassword,
          });

          if (retryError) {
            logger.withContext({ op: 'otp-verify.sign-in-retry', ...safeLogErrorContext(retryError) }).error('[OTP Verify] Sign-in failed after retry');
            return NextResponse.json(
              { message: 'Authentication failed. Please try again.' },
              { status: 500 },
            );
          }
        }
      } else {
        // New user — create account
        // Signup gate: block new user creation when signup is closed
        const { isSignupOpen } = await import('@/lib/signup-gate');
        if (!(await isSignupOpen())) {
          return NextResponse.json(
            { message: 'Public signup is not yet open. Check back at launch.' },
            { status: 403 },
          );
        }
        isNewUser = true;
        const tempPassword = generatePhonePassword(phone);

        const { data: newUser, error: createError } = await serviceClient.auth.admin.createUser({
          email: phoneEmail,
          password: tempPassword,
          phone,
          phone_confirm: true,
          email_confirm: true,
          user_metadata: { phone_verified: true },
        });

        if (createError || !newUser?.user) {
          logger.withContext({ op: 'otp-verify.create-user', ...safeLogErrorContext(createError) }).error('[OTP Verify] Failed to create user');
          return NextResponse.json(
            { message: 'Failed to create account. Please try again.' },
            { status: 500 },
          );
        }

        userId = newUser.user.id;

        // Sign in using the server client (sets cookies)
        const supabase = await createClient();
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email: phoneEmail,
          password: tempPassword,
        });

        if (signInError) {
          logger.withContext({ op: 'otp-verify.sign-in-after-create', ...safeLogErrorContext(signInError) }).error('[OTP Verify] Sign-in after create failed');
          return NextResponse.json(
            { message: 'Account created but sign-in failed. Please try again.' },
            { status: 500 },
          );
        }
      }
    }

    // Check if profile has first_name to determine if onboarding is needed
    const { data: profile } = await serviceClient
      .from('profiles')
      .select('first_name')
      .eq('id', userId)
      .maybeSingle();

    const needsOnboarding = isNewUser || !profile?.first_name;

    // Bind session for security tracking (non-blocking)
    const ua = request.headers.get('user-agent') || 'unknown';
    const country = request.headers.get('x-vercel-ip-country') || undefined;
    bindSession({
      userId,
      sessionId: `otp-${userId}-${Date.now().toString(36)}`,
      ip,
      userAgent: ua,
      country,
    }).catch(() => {});

    return NextResponse.json({
      message: 'OTP verified successfully',
      user_id: userId,
      is_new_user: needsOnboarding,
    });
  } catch (err) {
    logger.withContext({ op: 'otp-verify.error', ...safeLogErrorContext(err) }).error('[OTP Verify] Error');
    return NextResponse.json(
      { message: 'Internal server error' },
      { status: 500 },
    );
  }
}
