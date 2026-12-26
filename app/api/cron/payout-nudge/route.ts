import { NextResponse } from 'next/server';
import { type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { sendEmail } from '@/lib/email/client';
import { logger } from '@/lib/logger';
import * as Sentry from '@sentry/nextjs';
import { formatCurrency, getCurrencyCode, getPaymentGatewayForCountry, type CountryCode } from '@/lib/constants';
import { verifyCronAuth } from '@/lib/cron-auth';
import { loadCountries } from '@/lib/countries';
import { figuresRefused, heldSaleCurrencies, payoutFigures } from '@/lib/payouts/one-sum';
import { assertMessagingAllowed, MessagingSuspendedError } from '@/lib/channels/send-guard';
import { reportFailure } from '@/lib/observability/report-failure';
import { escText } from '@/lib/email/escape';
import { recordReminder, remindersSince } from '@/lib/notifications/reminder-record';
import { wrap } from '@/lib/email/layout';

/**
 * GET /api/cron/payout-nudge
 *
 * Runs daily. Finds businesses with accumulated payments but no payout account.
 * Sends email + WhatsApp reminders to connect their bank account.
 *
 * Nudge schedule:
 * - After 1st payment: "You have money waiting! Set up payouts."
 * - After 5 payments: "₦X is accumulating. Connect your bank to get paid."
 * - After 14 days with balance: "Don't leave money on the table."
 * - Weekly reminder after that until they connect.
 */
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const supabase = createServiceClient();
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

  try {
    await loadCountries();
    // Find businesses with no active payout account
    const { data: businesses } = await supabase
      .from('businesses')
      .select('id, name, owner_id, country_code, created_at')
      .eq('status', 'active')
      .eq('payout_mode', 'platform_managed');

    if (!businesses?.length) {
      return NextResponse.json({ message: 'No businesses to nudge', sent: 0 });
    }

    // Get businesses that already have payout accounts
    const { data: payoutAccounts } = await supabase
      .from('payout_accounts')
      .select('business_id')
      .eq('is_active', true);

    const hasPayoutAccount = new Set((payoutAccounts || []).map(p => p.business_id));

    // Recent nudge history, so a shop is reminded weekly and not daily (#1573).
    const lastNudge = await remindersSince(supabase, {
      kind: 'payout_nudge',
      since: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
    });

    let nudgesSent = 0;
    const MAX_NUDGES_PER_RUN = 50; // Cap platform-initiated messages per cron run

    for (const biz of businesses) {
      // Cap total nudges per run to control costs
      if (nudgesSent >= MAX_NUDGES_PER_RUN) break;

      // Skip if already has payout account
      if (hasPayoutAccount.has(biz.id)) continue;

      // Skip if nudged in the last 7 days
      const lastNudgeDate = lastNudge.get(biz.id);
      if (lastNudgeDate && (Date.now() - lastNudgeDate.getTime()) < 7 * 24 * 60 * 60 * 1000) continue;

      // What the shop is owed now, from the one sum (refund fix PR 4).
      let primaryCurrency: string | undefined;
      try { primaryCurrency = getCurrencyCode((biz.country_code || '') as CountryCode); } catch { /* unknown country */ }
      if (!primaryCurrency) continue;
      // One shop's read error never stops the run: it is reported and skipped.
      let balance: number;
      try {
        const held = await heldSaleCurrencies(supabase, biz.id);
        if (held.size === 0 || [...held.keys()].some(c => c !== primaryCurrency)) continue;
        const figures = await payoutFigures(supabase, biz.id, primaryCurrency);
        if (figuresRefused(figures)) continue;
        balance = figures.owed_now;
      } catch (err) {
        Sentry.captureException(err, { tags: { cron: 'payout-nudge' }, extra: { business_id: biz.id } });
        logger.error('[PAYOUT-NUDGE] Shop skipped after an error', { business_id: biz.id, error: (err as Error).message });
        continue;
      }
      // Held sales not refunded in full (the count the messages name, as before).
      const { count: heldSales, error: countError } = await supabase.from('platform_fees')
        .select('id', { count: 'exact', head: true })
        .eq('business_id', biz.id).eq('is_direct_transfer', false).is('refunded_at', null);
      if (countError) continue;
      const paymentCount = heldSales ?? 0;

      // Only nudge if they have actual money waiting
      if (balance <= 0 || paymentCount === 0) continue;

      const cc = (biz.country_code || 'NG') as CountryCode;
      const formattedBalance = formatCurrency(balance, cc);

      // Get owner email
      const { data: profile } = await supabase
        .from('profiles')
        .select('email, phone')
        .eq('id', biz.owner_id)
        .single();

      if (!profile?.email) continue;

      // N11 (approved words, refund fix PR 6a): Stripe-held shops are not paid
      // automatically, so their reminder says Waaiio checks and pays every week.
      // Their held sales are on Waaiio's Stripe account: the country's provider.
      let stripeHeld = false;
      try { stripeHeld = getPaymentGatewayForCountry(cc) === 'stripe'; } catch { /* unknown country: Paystack words */ }
      const N11 = 'Add your bank account. We check and pay you every week.';

      // Determine urgency
      let subject: string;
      let message: string;

      if (paymentCount === 1) {
        subject = `${biz.name}: You have ${formattedBalance} waiting!`;
        message = `Congratulations! You just received your first payment through Waaiio.\n\n${formattedBalance} is waiting for you. Connect your bank account to receive your money.\n\nGo to your dashboard → Payouts → Set up your bank details.\n\n${appUrl}/dashboard/payouts`;
      } else if (paymentCount <= 5) {
        subject = `${biz.name}: ${formattedBalance} is accumulating — set up payouts`;
        message = `You've received ${paymentCount} payments totaling ${formattedBalance} through Waaiio.\n\nThis money is waiting for you! ${stripeHeld ? N11 : 'Connect your bank account to get paid automatically every week.'}\n\nIt takes less than 30 seconds:\n${appUrl}/dashboard/payouts`;
      } else {
        subject = `${biz.name}: Don't leave ${formattedBalance} on the table`;
        message = `You have ${formattedBalance} from ${paymentCount} payments sitting in your Waaiio account.\n\n${stripeHeld ? N11 : "Connect your bank details now and we'll send your money automatically every Monday."}\n\nSet up now (30 seconds):\n${appUrl}/dashboard/payouts`;
      }

      // Store the record before sending (#1573): a storage failure must never
      // leave a sent reminder with nothing to stop tomorrow's run. If it cannot
      // be stored this shop is held back for this run and tried again tomorrow.
      const { error: recordError } = await recordReminder(supabase, {
        businessId: biz.id,
        kind: 'payout_nudge',
        subject,
        body: subject,
        recipientEmail: profile.email,
        job: 'payout-nudge',
      });
      if (recordError) continue;

      // Send email. sendEmail resolves `{ success: false }` for a provider rejection
      // and for exhausted retries (lib/email/client.ts) and only throws for an error
      // outside its own retry loop, so the returned value has to be inspected too or
      // the reminder is suppressed for seven days with nothing reported (#1573 F9).
      try {
        const mail = await sendEmail({
          to: profile.email,
          subject,
          html: wrap(`<div style="font-family:system-ui,sans-serif;max-width:500px;margin:0 auto">
            <h2 style="color:#6C2BD9">${escText(subject)}</h2>
            <p style="color:#374151;line-height:1.6">${escText(message).replace(/\n/g, '<br>')}</p>
            <a href="${appUrl}/dashboard/payouts" style="display:inline-block;background:#6C2BD9;color:white;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold;margin-top:16px">Set Up Payouts →</a>
            <p style="color:#9CA3AF;font-size:12px;margin-top:24px">You're receiving this because you have unclaimed payments on Waaiio.</p>
          </div>`),
        });
        if (!mail?.success) {
          const err = new Error(`payout nudge email refused: ${String((mail as { error?: unknown })?.error ?? 'unknown')}`);
          logger.error(`[PAYOUT-NUDGE] Email refused for ${biz.name}:`, err, { business_id: biz.id });
          reportFailure(err, { area: 'cron', op: 'nudge_email', job: 'payout-nudge', businessId: biz.id });
        }
      } catch (err) {
        logger.error(`[PAYOUT-NUDGE] Email failed for ${biz.name}:`, err, { business_id: biz.id });
        reportFailure(err, { area: 'cron', op: 'nudge_email', job: 'payout-nudge', businessId: biz.id });
      }

      // Send WhatsApp notification to business owner (if they have a phone)
      if (profile.phone) {
        try {
          // #257: production orchestration module
          const { executePayoutNudgeSend } = await import('@/lib/channels/payout-nudge-orchestrator');
          const wa = await executePayoutNudgeSend({
            supabase,
            businessId: biz.id,
            recipientPhone: profile.phone,
            waToken: process.env.META_CLOUD_ACCESS_TOKEN || '',
            waPhoneId: process.env.META_CLOUD_PHONE_NUMBER_ID || '',
            messageBody: `💰 ${biz.name}: You have ${formattedBalance} from ${paymentCount} payments waiting!\n\n${stripeHeld ? N11 : 'Set up your bank account to get paid automatically:'}\n${appUrl}/dashboard/payouts`,
            authorizationCheck: () => assertMessagingAllowed(biz.id),
          });
          if (!wa.sent) {
            // Not a suspension: that is rethrown by direct-route-attempt.ts and handled below.
            const err = new Error('payout nudge WhatsApp not sent (provider refused or no credentials)');
            logger.error(`[PAYOUT-NUDGE] WhatsApp not sent for ${biz.name}:`, err, { business_id: biz.id });
            reportFailure(err, { area: 'cron', op: 'nudge_whatsapp', job: 'payout-nudge', businessId: biz.id });
          }
        } catch (err) {
          if (err instanceof MessagingSuspendedError) {
            logger.warn(`[PAYOUT-NUDGE] Messaging suspended for ${biz.name}, skipping WhatsApp nudge`);
          } else {
            logger.error(`[PAYOUT-NUDGE] WhatsApp failed for ${biz.name}:`, err, { business_id: biz.id });
            reportFailure(err, { area: 'cron', op: 'nudge_whatsapp', job: 'payout-nudge', businessId: biz.id });
          }
        }
      }

      nudgesSent++;
      logger.debug(`[PAYOUT-NUDGE] Nudged ${biz.name}: ${formattedBalance} (${paymentCount} payments)`);
    }

    return NextResponse.json({ message: 'Payout nudges sent', sent: nudgesSent });
  } catch (error) {
    logger.error('[PAYOUT-NUDGE] Error:', error);
    reportFailure(error, { area: 'cron', op: 'run', job: 'payout-nudge' });
    return NextResponse.json({ error: 'Nudge failed' }, { status: 500 });
  }
}
