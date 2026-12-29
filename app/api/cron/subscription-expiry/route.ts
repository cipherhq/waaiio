import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServiceClient } from '@/lib/supabase/service';
import { sendEmail } from '@/lib/email/client';
import { subscriptionExpiringEmail, subscriptionExpiredEmail } from '@/lib/email/templates';
import { verifyCronAuth } from '@/lib/cron-auth';
import { loadPlatformSettings } from '@/lib/platformSettings';
import { liveTierFeePercentage } from '@/lib/getPlatformFees';
import { createAlert } from '@/lib/alerts/create-alert';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { recordReminder, remindersSince } from '@/lib/notifications/reminder-record';
import { runAgentCommissionMonth } from '@/lib/agents/commission';

/**
 * GET /api/cron/subscription-expiry
 *
 * Runs daily at 8am UTC. Checks active subscriptions for upcoming/past expiry:
 * - 7 days before: sends reminder email
 * - 1 day before: sends urgent reminder email
 * - Expired (current_period_end < now): downgrades to free tier, sends notification
 *
 * Dedup: checks notifications table to avoid sending the same reminder twice in 24h.
 *
 * Also runs agent pay for the month just ended (#1614 F15, M715) — here rather than in a new cron because
 * vercel.json is at the 50-cron cap. It is idempotent per shop per month, writes nothing until the Owner
 * enables a country, and a failure is reported without stopping the expiry work.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const supabase = createServiceClient();
  const now = new Date();
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
  const renewUrl = `${appUrl}/dashboard/settings`;

  let remindersSent = 0;
  let subscriptionsExpired = 0;
  let errors = 0;

  // ── 0. Agent pay: stamp clock anchors + accrue the month just ended (inert until a country is on) ──
  let agentPay: { anchorsStamped: number; accrued: number } | null = null;
  try {
    agentPay = await runAgentCommissionMonth();
  } catch (agentErr) {
    logger.error('[CRON:SUBSCRIPTION-EXPIRY] Agent pay accrual failed:', agentErr instanceof Error ? agentErr.message : String(agentErr));
    reportFailure(agentErr, { area: 'cron', op: 'agent_commission_month', job: 'subscription-expiry' });
  }

  // ── 1. Fetch all active subscriptions with a period end date ──
  const { data: subscriptions, error: fetchError } = await supabase
    .from('subscriptions')
    .select(`
      id,
      business_id,
      plan,
      current_period_end,
      gateway,
      businesses!inner (
        id,
        name,
        owner_id,
        subscription_tier,
        country_code
      )
    `)
    .eq('status', 'active')
    .not('current_period_end', 'is', null);

  if (fetchError) {
    logger.error('[CRON:SUBSCRIPTION-EXPIRY] Failed to fetch subscriptions:', fetchError.message);
    reportFailure(fetchError, { area: 'cron', op: 'fetch', job: 'subscription-expiry' });
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }

  if (!subscriptions || subscriptions.length === 0) {
    logger.info('[CRON:SUBSCRIPTION-EXPIRY] No active subscriptions with period end');
    return NextResponse.json({ ok: true, remindersSent: 0, subscriptionsExpired: 0, agentPay });
  }

  // ── 2. Check recent notifications to avoid duplicates ──
  const oneDayAgo = new Date(now);
  oneDayAgo.setDate(oneDayAgo.getDate() - 1);

  const businessIds = subscriptions.map(s => s.business_id);
  // One owner of the marker (#1573): the same metadata.kind the write stores.
  const recentReminderSet = await remindersSince(supabase, {
    kind: 'subscription_reminder',
    since: oneDayAgo,
    businessIds,
  });

  // Price display fix (2026-12-29): the Starter fee in these emails is the live one for the shop's country.
  const settings = await loadPlatformSettings({ useServiceClient: true });

  // ── 3. Process each subscription ──
  for (const sub of subscriptions) {
    try {
      const business = sub.businesses as unknown as {
        id: string;
        name: string;
        owner_id: string;
        subscription_tier: string;
        country_code: string | null;
      };
      const starterFee = liveTierFeePercentage(settings, business.country_code, 'free');
      const periodEnd = new Date(sub.current_period_end);
      const daysUntilExpiry = Math.ceil(
        (periodEnd.getTime() - now.getTime()) / (1000 * 60 * 60 * 24),
      );

      // Get owner email
      const { data: profile } = await supabase
        .from('profiles')
        .select('email')
        .eq('id', business.owner_id)
        .single();

      if (!profile?.email) continue;

      // ── Expired: downgrade to free via authority-gated RPC ──
      if (daysUntilExpiry < 0) {
        const { data: expiryResult, error: expiryErr } = await supabase.rpc('expire_subscription_with_authority', {
          p_subscription_id: sub.id,
          p_period_boundary: sub.current_period_end,
        });

        if (expiryErr) {
          logger.error(`[CRON:SUBSCRIPTION-EXPIRY] Expiry RPC failed for ${sub.id}:`, expiryErr.message);
          errors++;
          continue;
        }

        const result = expiryResult as { expired: boolean; reason?: string } | null;
        if (!result?.expired) {
          // Authority denied or period moved — skip, don't count as expired
          continue;
        }

        // Send expiry email
        const { subject, html } = subscriptionExpiredEmail(business.name, renewUrl, starterFee);
        await sendEmail({ to: profile.email, subject, html });

        // Create alert for the business dashboard
        await createAlert(supabase, {
          businessId: business.id,
          type: 'subscription_expired',
          severity: 'critical',
          title: 'Subscription Expired',
          message: `Your ${sub.plan} plan has expired. You have been moved to the Free plan. Renew to restore your features.`,
          metadata: { subscription_id: sub.id, previous_plan: sub.plan },
        });

        // Log notification to prevent duplicates (#1573)
        await recordReminder(supabase, {
          businessId: business.id,
          kind: 'subscription_reminder',
          subject,
          body: `Subscription expired and downgraded to free`,
          recipientEmail: profile.email,
          metadata: { action: 'expired', plan: sub.plan },
          job: 'subscription-expiry',
          delivered: true,
        });

        subscriptionsExpired++;
        logger.info(`[CRON:SUBSCRIPTION-EXPIRY] Expired subscription for ${business.name} (${sub.id})`);
        continue;
      }

      // Skip reminder if already sent in last 24h
      if (recentReminderSet.has(business.id)) continue;

      // ── 7-day reminder ──
      if (daysUntilExpiry === 7) {
        const { subject, html } = subscriptionExpiringEmail(business.name, 7, renewUrl, starterFee);
        await sendEmail({ to: profile.email, subject, html });

        await recordReminder(supabase, {
          businessId: business.id,
          kind: 'subscription_reminder',
          subject,
          body: `Subscription expires in 7 days`,
          recipientEmail: profile.email,
          metadata: { action: 'reminder_7d', plan: sub.plan },
          job: 'subscription-expiry',
          delivered: true,
        });

        remindersSent++;
        logger.info(`[CRON:SUBSCRIPTION-EXPIRY] 7-day reminder sent for ${business.name}`);
      }

      // ── 1-day reminder ──
      if (daysUntilExpiry === 1) {
        const { subject, html } = subscriptionExpiringEmail(business.name, 1, renewUrl, starterFee);
        await sendEmail({ to: profile.email, subject, html });

        await recordReminder(supabase, {
          businessId: business.id,
          kind: 'subscription_reminder',
          subject,
          body: `Subscription expires tomorrow`,
          recipientEmail: profile.email,
          metadata: { action: 'reminder_1d', plan: sub.plan },
          job: 'subscription-expiry',
          delivered: true,
        });

        remindersSent++;
        logger.info(`[CRON:SUBSCRIPTION-EXPIRY] 1-day reminder sent for ${business.name}`);
      }
    } catch (err) {
      logger.error('[CRON:SUBSCRIPTION-EXPIRY] Error processing subscription:', (err as Error).message);
      Sentry.captureException(err, { tags: { cron: 'subscription-expiry' } });
      errors++;
    }
  }

  logger.info(`[CRON:SUBSCRIPTION-EXPIRY] Done — reminders: ${remindersSent}, expired: ${subscriptionsExpired}, errors: ${errors}`);

  return NextResponse.json({
    ok: true,
    remindersSent,
    subscriptionsExpired,
    errors,
    totalChecked: subscriptions.length,
    agentPay,
  });
}
