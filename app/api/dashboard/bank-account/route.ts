import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { logAdminAudit } from '@/lib/admin-audit';
import { sendEmail } from '@/lib/email/client';
import { bankTransferAccountChangedEmail } from '@/lib/email/templates';
import { verifyUserPassword, requestIp } from '@/lib/security/verify-password';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { verifyPhoneOtp } from '@/lib/otp-phone-token';
import { noticeEmailFor } from '@/lib/security/notice-address';

type ConfirmBody = {
  password?: unknown;
  otpCode?: unknown;
  challengeId?: unknown;
  captchaToken?: unknown;
  forwardCaptchaToken?: unknown;
} | null;

type OwnerUser = {
  id: string;
  email?: string | null;
  email_confirmed_at?: string | null;
  phone?: string | null;
  phone_confirmed_at?: string | null;
};

/**
 * Customers pay into these accounts, so every change needs the owner to
 * confirm it is them (checked here), is audited here, and emails the owner.
 * Owner 2026-12-02: a WhatsApp code to the account's confirmed phone is the
 * main way (same check and wording as /api/account/password); the password
 * is the alternative. Returns an error response, or null when confirmed.
 */
type SessionClient = { auth: { getClaims: () => Promise<{ data: { claims?: unknown } | null; error: unknown }> } };

/**
 * When the current session signed in, in whole seconds: the earliest sign-in
 * method time in the verified token's `amr` claim. Null when it cannot be read.
 */
async function sessionSignedInAt(supabase: SessionClient): Promise<number | null> {
  try {
    const { data, error } = await supabase.auth.getClaims();
    const amr = (data?.claims as { amr?: unknown } | undefined)?.amr;
    if (error || !Array.isArray(amr)) return null;
    const times = amr
      .map(entry => (entry && typeof entry === 'object' ? Number((entry as { timestamp?: unknown }).timestamp) : NaN))
      .filter(t => Number.isFinite(t) && t > 0);
    return times.length ? Math.floor(Math.min(...times)) : null;
  } catch {
    return null;
  }
}

const confirmMethod = (body: ConfirmBody): 'whatsapp_code' | 'password' =>
  typeof body?.otpCode === 'string' && body.otpCode.length > 0 ? 'whatsapp_code' : 'password';

async function requireOwnerConfirmation(
  request: NextRequest,
  supabase: SessionClient,
  user: OwnerUser,
  body: ConfirmBody,
): Promise<Response | null> {
  const limited = await rateLimitResponseAsync(`bank-account-password:${user.id}`, 10, 15 * 60 * 1000);
  if (limited) return limited;

  const otpCode = body?.otpCode;
  if (typeof otpCode === 'string' && otpCode.length > 0) {
    // Only the phone confirmed on this account counts, never one from the browser.
    const challengeId = body?.challengeId;
    if (typeof challengeId !== 'string' || challengeId.length === 0) {
      return NextResponse.json({ error: 'Please request a new code.' }, { status: 400 });
    }
    // Bank change: a code counts only from a phone confirmed no later than
    // this session's sign-in; otherwise the password is required (CTO
    // 2026-12-02). Compared in whole seconds, because amr times are whole
    // seconds and a WhatsApp-code sign-in confirms the phone a moment before
    // its session starts, usually in the same second.
    const digits = (user.phone || '').replace(/\D/g, '');
    const phoneConfirmedAt = user.phone_confirmed_at ? Date.parse(user.phone_confirmed_at) : NaN;
    const signedInAt = digits && Number.isFinite(phoneConfirmedAt) ? await sessionSignedInAt(supabase) : null;
    if (!digits || !Number.isFinite(phoneConfirmedAt) || signedInAt === null || !(Math.floor(phoneConfirmedAt / 1000) <= signedInAt)) {
      return NextResponse.json({ error: 'Your account has no confirmed WhatsApp number. Use your current password instead.' }, { status: 400 });
    }
    const result = await verifyPhoneOtp(`+${digits}`, otpCode.trim(), challengeId);
    if (!result.valid) {
      return NextResponse.json({ error: 'That code is incorrect or has expired.' }, { status: 403 });
    }
    return null;
  }

  const password = body?.password;
  if (typeof password !== 'string' || !password) {
    return NextResponse.json({ error: 'Password required for bank account changes' }, { status: 403 });
  }
  if (!user.email) {
    return NextResponse.json({ error: 'Incorrect password' }, { status: 403 });
  }
  const checked = await verifyUserPassword({
    email: user.email,
    password,
    captchaToken: body?.captchaToken,
    forwardCaptchaToken: body?.forwardCaptchaToken,
    headers: request.headers,
    wrongPasswordMessage: 'Incorrect password',
  });
  if (!checked.ok) {
    return NextResponse.json({ error: checked.message, code: checked.code }, { status: checked.status });
  }
  return null;
}

async function recordBankAccountChange(
  request: NextRequest,
  user: OwnerUser,
  business: { id: string; name?: string | null },
  change: 'added' | 'updated' | 'removed',
  account: { account_number?: string | null; bank_name?: string | null } | null,
  accountId: string,
  method: 'whatsapp_code' | 'password',
): Promise<void> {
  const last4 = account?.account_number ? String(account.account_number).slice(-4) : null;
  await logAdminAudit({
    actorId: user.id,
    action: `bank_transfer_account_${change}`,
    entityType: 'business_bank_account',
    entityId: accountId,
    details: { business_id: business.id, account_last4: last4, bank_name: account?.bank_name ?? null, method },
    ipAddress: requestIp(request),
  });
  // Only a real, confirmed address; never the WhatsApp-sign-in placeholder.
  const to = noticeEmailFor(user);
  if (to) {
    const mail = bankTransferAccountChangedEmail(business.name || 'your business', change, last4);
    sendEmail({ to, subject: mail.subject, html: mail.html })
      .catch(err => logger.error('[BANK_ACCOUNT] Owner notification email error:', err));
  }
}

/**
 * GET /api/dashboard/bank-account?business_id=xxx
 * Returns bank accounts for a business (owner-only).
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const businessId = request.nextUrl.searchParams.get('business_id');
    if (!businessId) {
      return NextResponse.json({ error: 'business_id is required' }, { status: 400 });
    }

    // Verify ownership
    const { data: business } = await supabase
      .from('businesses')
      .select('id')
      .eq('id', businessId)
      .eq('owner_id', user.id)
      .maybeSingle();

    if (!business) {
      return NextResponse.json({ error: 'Business not found or access denied' }, { status: 403 });
    }

    const service = createServiceClient();
    const { data: accounts, error } = await service
      .from('business_bank_accounts')
      .select('id, bank_name, account_number, account_name, bank_code, is_default, is_active')
      .eq('business_id', businessId)
      .eq('is_active', true)
      .order('is_default', { ascending: false });

    if (error) {
      logger.error('[BANK_ACCOUNT] GET error:', error.message);
      return NextResponse.json({ error: 'Failed to fetch bank accounts' }, { status: 500 });
    }

    return NextResponse.json({ accounts: accounts || [] });
  } catch (err) {
    logger.error('[BANK_ACCOUNT] GET error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * POST /api/dashboard/bank-account
 * Add a new bank account for a business.
 * Requires Growth or Business tier.
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json();
    const { business_id, bank_name, account_number, account_name, bank_code } = body;

    if (!business_id) {
      return NextResponse.json({ error: 'business_id is required' }, { status: 400 });
    }

    // Verify ownership and get tier
    const { data: business } = await supabase
      .from('businesses')
      .select('id, name, subscription_tier, country_code')
      .eq('id', business_id)
      .eq('owner_id', user.id)
      .maybeSingle();

    if (!business) {
      return NextResponse.json({ error: 'Business not found or access denied' }, { status: 403 });
    }

    // Reject Free tier
    const tier = business.subscription_tier || 'free';
    if (tier === 'free') {
      return NextResponse.json(
        { error: 'Bank account management requires a Growth or Business plan' },
        { status: 403 },
      );
    }

    // Validate fields
    const errors: string[] = [];
    if (!bank_name || typeof bank_name !== 'string' || bank_name.trim().length === 0) {
      errors.push('bank_name is required');
    }
    if (!account_name || typeof account_name !== 'string' || account_name.trim().length === 0) {
      errors.push('account_name is required');
    }
    if (!account_number || typeof account_number !== 'string') {
      errors.push('account_number is required');
    } else {
      const cc = business.country_code || 'NG';
      const minLen = cc === 'GH' ? 10 : 10;
      const maxLen = cc === 'GH' ? 16 : 10;
      if (!/^\d+$/.test(account_number) || account_number.length < minLen || account_number.length > maxLen) {
        errors.push(minLen === maxLen
          ? `account_number must be exactly ${minLen} digits`
          : `account_number must be ${minLen}–${maxLen} digits`);
      }
    }

    if (errors.length > 0) {
      return NextResponse.json({ error: errors.join('; ') }, { status: 400 });
    }

    const passwordFailure = await requireOwnerConfirmation(request, supabase, user, body);
    if (passwordFailure) return passwordFailure;

    const service = createServiceClient();

    // Check if this is the first account (set as default)
    const { count } = await service
      .from('business_bank_accounts')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', business_id)
      .eq('is_active', true);

    const isFirst = (count ?? 0) === 0;

    const { data: account, error: insertError } = await service
      .from('business_bank_accounts')
      .insert({
        business_id,
        bank_name: bank_name.trim(),
        account_number,
        account_name: account_name.trim(),
        bank_code: bank_code?.trim() || null,
        is_default: isFirst,
        is_active: true,
      })
      .select('id, bank_name, account_number, account_name, bank_code, is_default, is_active')
      .single();

    if (insertError) {
      logger.error('[BANK_ACCOUNT] POST insert error:', insertError.message);
      return NextResponse.json({ error: 'Failed to add bank account' }, { status: 500 });
    }

    await recordBankAccountChange(request, user, business, 'added', account, account.id, confirmMethod(body));

    return NextResponse.json({ account }, { status: 201 });
  } catch (err) {
    logger.error('[BANK_ACCOUNT] POST error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * PUT /api/dashboard/bank-account
 * Update an existing bank account.
 */
export async function PUT(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json();
    const { id, bank_name, account_number, account_name, bank_code, is_default } = body;

    if (!id) {
      return NextResponse.json({ error: 'id is required' }, { status: 400 });
    }

    const service = createServiceClient();

    // Fetch account + verify business ownership
    const { data: existing } = await service
      .from('business_bank_accounts')
      .select('id, business_id')
      .eq('id', id)
      .eq('is_active', true)
      .maybeSingle();

    if (!existing) {
      return NextResponse.json({ error: 'Bank account not found' }, { status: 404 });
    }

    // Verify ownership
    const { data: business } = await supabase
      .from('businesses')
      .select('id, name, country_code')
      .eq('id', existing.business_id)
      .eq('owner_id', user.id)
      .maybeSingle();

    if (!business) {
      return NextResponse.json({ error: 'Access denied' }, { status: 403 });
    }

    // Validate optional fields
    const errors: string[] = [];
    if (account_number !== undefined) {
      const cc = business.country_code || 'NG';
      const minLen = cc === 'GH' ? 10 : 10;
      const maxLen = cc === 'GH' ? 16 : 10;
      if (typeof account_number !== 'string' || !/^\d+$/.test(account_number) || account_number.length < minLen || account_number.length > maxLen) {
        errors.push(minLen === maxLen
          ? `account_number must be exactly ${minLen} digits`
          : `account_number must be ${minLen}–${maxLen} digits`);
      }
    }
    if (bank_name !== undefined && (typeof bank_name !== 'string' || bank_name.trim().length === 0)) {
      errors.push('bank_name must be a non-empty string');
    }
    if (account_name !== undefined && (typeof account_name !== 'string' || account_name.trim().length === 0)) {
      errors.push('account_name must be a non-empty string');
    }
    if (errors.length > 0) {
      return NextResponse.json({ error: errors.join('; ') }, { status: 400 });
    }

    const passwordFailure = await requireOwnerConfirmation(request, supabase, user, body);
    if (passwordFailure) return passwordFailure;

    // If setting is_default=true, unset other defaults for this business
    if (is_default === true) {
      await service
        .from('business_bank_accounts')
        .update({ is_default: false })
        .eq('business_id', existing.business_id)
        .eq('is_active', true)
        .neq('id', id);
    }

    // Build update payload (only provided fields)
    const updatePayload: Record<string, unknown> = {};
    if (bank_name !== undefined) updatePayload.bank_name = bank_name.trim();
    if (account_number !== undefined) updatePayload.account_number = account_number;
    if (account_name !== undefined) updatePayload.account_name = account_name.trim();
    if (bank_code !== undefined) updatePayload.bank_code = bank_code?.trim() || null;
    if (is_default !== undefined) updatePayload.is_default = is_default;

    if (Object.keys(updatePayload).length === 0) {
      return NextResponse.json({ error: 'No fields to update' }, { status: 400 });
    }

    const { data: updated, error: updateError } = await service
      .from('business_bank_accounts')
      .update(updatePayload)
      .eq('id', id)
      .select('id, bank_name, account_number, account_name, bank_code, is_default, is_active')
      .single();

    if (updateError) {
      logger.error('[BANK_ACCOUNT] PUT update error:', updateError.message);
      return NextResponse.json({ error: 'Failed to update bank account' }, { status: 500 });
    }

    await recordBankAccountChange(request, user, business, 'updated', updated, id, confirmMethod(body));

    return NextResponse.json({ account: updated });
  } catch (err) {
    logger.error('[BANK_ACCOUNT] PUT error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * DELETE /api/dashboard/bank-account?id=xxx&business_id=xxx
 * Body: { password }
 * Soft-delete (deactivate) a bank account.
 */
export async function DELETE(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const accountId = request.nextUrl.searchParams.get('id');
    const businessId = request.nextUrl.searchParams.get('business_id');

    if (!accountId || !businessId) {
      return NextResponse.json({ error: 'id and business_id are required' }, { status: 400 });
    }

    // Verify ownership
    const { data: business } = await supabase
      .from('businesses')
      .select('id, name')
      .eq('id', businessId)
      .eq('owner_id', user.id)
      .maybeSingle();

    if (!business) {
      return NextResponse.json({ error: 'Business not found or access denied' }, { status: 403 });
    }

    const body = await request.json().catch(() => null) as ConfirmBody;
    const passwordFailure = await requireOwnerConfirmation(request, supabase, user, body);
    if (passwordFailure) return passwordFailure;

    const service = createServiceClient();
    const { data: removed, error: updateError } = await service
      .from('business_bank_accounts')
      .update({ is_active: false, is_default: false })
      .eq('id', accountId)
      .eq('business_id', businessId)
      .select('id, account_number, bank_name');

    if (updateError) {
      logger.error('[BANK_ACCOUNT] DELETE error:', updateError.message);
      return NextResponse.json({ error: 'Failed to deactivate bank account' }, { status: 500 });
    }

    if (removed && removed.length > 0) {
      await recordBankAccountChange(request, user, business, 'removed', removed[0], accountId, confirmMethod(body));
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    logger.error('[BANK_ACCOUNT] DELETE error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
