import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServiceClient } from '@/lib/supabase/service';
import { sendEmail } from '@/lib/email/client';
import { trialExpiringEmail, trialEndedEmail } from '@/lib/email/templates';
import { verifyCronAuth } from '@/lib/cron-auth';
import { loadPlatformSettings } from '@/lib/platformSettings';
import { liveTierFeePercentage } from '@/lib/getPlatformFees';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const supabase = createServiceClient();
  const now = new Date();
  let emailsSent = 0;

  try {
  // Feature trial (Pro/Premium, from sign-up — M525). Paid plans are not in a
  // trial, so only Starter businesses get these emails.
  // ── 1. Businesses whose trial ends in 2 days (warning email) ──
  const twoDaysFromNow = new Date(now);
  twoDaysFromNow.setDate(twoDaysFromNow.getDate() + 2);
  const twoDaysStart = twoDaysFromNow.toISOString().split('T')[0] + 'T00:00:00Z';
  const twoDaysEnd = twoDaysFromNow.toISOString().split('T')[0] + 'T23:59:59Z';

  const { data: expiringSoon } = await supabase
    .from('businesses')
    .select('id, name, owner_id, feature_trial_ends_at, country_code')
    .gte('feature_trial_ends_at', twoDaysStart)
    .lte('feature_trial_ends_at', twoDaysEnd)
    .eq('subscription_tier', 'free')
    .eq('status', 'active');

  // Price display fix (2026-12-29): the plan fees in the email are the live ones for the shop's country.
  const settings = await loadPlatformSettings({ useServiceClient: true });

  for (const biz of expiringSoon || []) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('email')
      .eq('id', biz.owner_id)
      .single();

    if (profile?.email) {
      const daysLeft = Math.ceil(
        (new Date(biz.feature_trial_ends_at).getTime() - now.getTime()) / (1000 * 60 * 60 * 24),
      );
      const fees = {
        free: liveTierFeePercentage(settings, biz.country_code, 'free'),
        growth: liveTierFeePercentage(settings, biz.country_code, 'growth'),
        business: liveTierFeePercentage(settings, biz.country_code, 'business'),
      };
      const { subject, html } = trialExpiringEmail(biz.name, Math.max(1, daysLeft), fees);
      await sendEmail({ to: profile.email, subject, html });
      emailsSent++;
    }
  }

  // ── 2. Businesses whose trial ended today (trial ended email) ──
  const yesterdayStart = new Date(now);
  yesterdayStart.setDate(yesterdayStart.getDate() - 1);
  const yStart = yesterdayStart.toISOString().split('T')[0] + 'T00:00:00Z';
  const yEnd = yesterdayStart.toISOString().split('T')[0] + 'T23:59:59Z';

  const { data: justExpired } = await supabase
    .from('businesses')
    .select('id, name, owner_id, feature_trial_ends_at')
    .gte('feature_trial_ends_at', yStart)
    .lte('feature_trial_ends_at', yEnd)
    .eq('subscription_tier', 'free')
    .eq('status', 'active');

  for (const biz of justExpired || []) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('email')
      .eq('id', biz.owner_id)
      .single();

    if (profile?.email) {
      const { subject, html } = trialEndedEmail(biz.name);
      await sendEmail({ to: profile.email, subject, html });
      emailsSent++;
    }
  }

  return NextResponse.json({
    ok: true,
    emailsSent,
    expiringSoon: expiringSoon?.length || 0,
    justExpired: justExpired?.length || 0,
  });
  } catch (err) {
    Sentry.captureException(err, { tags: { cron: 'trial-check' } });
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
