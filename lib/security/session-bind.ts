import { createServiceClient } from '@/lib/supabase/service';
import { createSecurityEvent } from './create-security-event';
import { sendEmail } from '@/lib/email/client';
import { newDeviceSignInEmail } from '@/lib/email/templates';
import { logger } from '@/lib/logger';

/** How far back a device counts as "seen before" for the sign-in email. */
const KNOWN_DEVICE_WINDOW_DAYS = 90;

/**
 * Hash a string using SHA-256 (for storage).
 */
async function sha256(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Browser updates change the version numbers in the user agent every few
 * weeks. Dropping the numbers keeps "same browser on same device" stable,
 * so an update alone does not look like a new device.
 */
export function normalizeUserAgent(userAgent: string): string {
  return userAgent.replace(/\d+([._]\d+)*/g, '').replace(/\s+/g, ' ').trim();
}

interface BindSessionParams {
  userId: string;
  sessionId: string;
  ip: string;
  userAgent: string;
  country?: string;
  /** Sign-in email address, when the caller already has it. */
  email?: string | null;
  /** Event type to record when the device is new (admin sign-ins use their own). */
  newDeviceEventType?: string;
}

export interface BindSessionResult {
  newDevice: boolean;
}

/**
 * Record a login session and check for suspicious activity.
 * Called after successful authentication (email login, OTP verify, admin console).
 * Emails the user only when the sign-in comes from a device not seen in the
 * last 90 days; a first-ever sign-in is not emailed.
 */
export async function bindSession(params: BindSessionParams): Promise<BindSessionResult> {
  const { userId, sessionId, ip, userAgent, country } = params;
  let newDevice = false;

  try {
    const supabase = createServiceClient();
    // Stored hash ignores version numbers. Rows written before this change
    // hold the raw hash, so both are accepted as "known".
    const uaHash = await sha256(normalizeUserAgent(userAgent));
    const rawUaHash = await sha256(userAgent);

    // 0. Has this user signed in from this device before? (checked before the
    //    new row is written so the current sign-in never counts itself).
    //    Only a first-ever sign-in is exempt: an account whose last sign-in
    //    was more than 90 days ago still gets the notice on any device.
    const since = new Date(Date.now() - KNOWN_DEVICE_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const [{ data: recent, error: recentError }, { data: earlier, error: earlierError }] = await Promise.all([
      supabase
        .from('security_sessions')
        .select('user_agent_hash')
        .eq('user_id', userId)
        .gte('created_at', since)
        .limit(500),
      supabase
        .from('security_sessions')
        .select('id')
        .eq('user_id', userId)
        .limit(1),
    ]);
    const signedInBefore = !earlierError && !!earlier && earlier.length > 0;
    const knownDevice = !recentError && !!recent
      && recent.some(h => h.user_agent_hash === uaHash || h.user_agent_hash === rawUaHash);
    newDevice = signedInBefore && !recentError && !knownDevice;

    // 1. Record the session. The only unique index on session_id is partial
    //    (WHERE is_active, M201), which an upsert on session_id cannot target,
    //    so insert, and refresh the active row if this session is already there.
    const sessionRow = {
      session_id: sessionId,
      user_id: userId,
      ip_address: ip,
      user_agent_hash: uaHash,
      country: country || null,
      last_seen_at: new Date().toISOString(),
      is_active: true,
    };
    const { error: insertError } = await supabase.from('security_sessions').insert(sessionRow);
    if (insertError?.code === '23505') {
      await supabase
        .from('security_sessions')
        .update({ ip_address: ip, user_agent_hash: uaHash, country: country || null, last_seen_at: sessionRow.last_seen_at })
        .eq('session_id', sessionId)
        .eq('is_active', true);
    } else if (insertError) {
      logger.error('[SECURITY] Session record insert failed:', insertError.message);
    }

    // 2. Update last_login_at on profile
    await supabase
      .from('profiles')
      .update({ last_login_at: new Date().toISOString() })
      .eq('id', userId);

    // 3. Check if this IP+UA is new for this user (suspicious login)
    const { data: previousSessions } = await supabase
      .from('security_sessions')
      .select('ip_address, user_agent_hash')
      .eq('user_id', userId)
      .eq('is_active', true)
      .neq('session_id', sessionId)
      .limit(20);

    const knownIPs = new Set(previousSessions?.map(s => s.ip_address) || []);
    const knownUAs = new Set(previousSessions?.map(s => s.user_agent_hash) || []);

    // If user has previous sessions and this IP+UA combo is new, flag it
    if (previousSessions && previousSessions.length > 0 && !knownIPs.has(ip) && !knownUAs.has(uaHash) && !knownUAs.has(rawUaHash)) {
      // Look up user's business for the alert
      const businessId = await getUserBusinessId(supabase, userId);

      await createSecurityEvent({
        userId,
        businessId: businessId || undefined,
        eventType: 'security.suspicious_login',
        severity: 'warning',
        ip,
        userAgent,
        metadata: { country, session_id: sessionId },
      });
    }

    // 4. Check for concurrent sessions from different IPs
    const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const { data: activeSessions } = await supabase
      .from('security_sessions')
      .select('ip_address, session_id')
      .eq('user_id', userId)
      .eq('is_active', true)
      .gte('last_seen_at', thirtyMinAgo);

    if (activeSessions && activeSessions.length >= 2) {
      const uniqueIPs = new Set(activeSessions.map(s => s.ip_address));
      if (uniqueIPs.size >= 2) {
        const businessId = await getUserBusinessId(supabase, userId);

        await createSecurityEvent({
          userId,
          businessId: businessId || undefined,
          eventType: 'security.concurrent_sessions',
          severity: 'critical',
          ip,
          userAgent,
          metadata: {
            active_sessions: activeSessions.length,
            unique_ips: Array.from(uniqueIPs),
            country,
          },
        });
      }
    }

    // 5. New device: record it and tell the account holder.
    if (newDevice) {
      await createSecurityEvent({
        userId,
        eventType: params.newDeviceEventType || 'security.new_device_sign_in',
        severity: 'info',
        ip,
        userAgent,
        metadata: { country, session_id: sessionId },
      });
      await sendNewDeviceEmail(supabase, params);
    }
  } catch (err) {
    // Non-blocking — don't fail the login
    logger.error('[SECURITY] Session bind error:', err);
  }
  return { newDevice };
}

async function sendNewDeviceEmail(
  supabase: ReturnType<typeof createServiceClient>,
  params: BindSessionParams,
): Promise<void> {
  try {
    let email = params.email || null;
    if (!email) {
      const { data } = await supabase.auth.admin.getUserById(params.userId);
      email = data?.user?.email || null;
    }
    if (!email) return;

    const { data: profile } = await supabase
      .from('profiles')
      .select('first_name')
      .eq('id', params.userId)
      .maybeSingle();

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
    const mail = newDeviceSignInEmail({
      name: profile?.first_name || 'there',
      time: new Date().toUTCString(),
      ip: params.ip,
      device: /Mobile|Android|iPhone/i.test(params.userAgent) ? 'Mobile device' : 'Desktop/Laptop',
      location: params.country || 'Unknown location',
      resetUrl: `${appUrl}/forgot-password`,
    });
    await sendEmail({ to: email, subject: mail.subject, html: mail.html });
  } catch (err) {
    logger.error('[SECURITY] New-device email error:', err);
  }
}

/**
 * Update last_seen_at for a session (debounced by caller).
 */
export async function touchSession(sessionId: string, ip: string): Promise<void> {
  try {
    const supabase = createServiceClient();
    await supabase
      .from('security_sessions')
      .update({ last_seen_at: new Date().toISOString(), ip_address: ip })
      .eq('session_id', sessionId)
      .eq('is_active', true);
  } catch {
    // Silent — non-critical
  }
}

/**
 * Revoke a session (on logout or forced by admin/security).
 */
export async function revokeSession(sessionId: string, reason: string): Promise<void> {
  try {
    const supabase = createServiceClient();
    await supabase
      .from('security_sessions')
      .update({ is_active: false, revoked_at: new Date().toISOString(), revoke_reason: reason })
      .eq('session_id', sessionId);
  } catch {
    // Silent
  }
}

async function getUserBusinessId(supabase: ReturnType<typeof createServiceClient>, userId: string): Promise<string | null> {
  const { data } = await supabase
    .from('businesses')
    .select('id')
    .eq('owner_id', userId)
    .limit(1)
    .maybeSingle();
  return data?.id || null;
}
