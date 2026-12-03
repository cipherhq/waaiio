import { getMerchantAccountingHold } from '@/lib/payouts/accounting-hold';
import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUpOrPasskeyWaiver, StepUpError } from '@/lib/admin-step-up';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { loadPlatformSettings } from '@/lib/platformSettings';
import { logAdminAudit } from '@/lib/admin-audit';
import { loadCountries } from '@/lib/countries';
import { createPrecedingWeekResolver } from '@/lib/payouts/period';
import {
  createPayoutFromSum, figuresRefused, heldSaleCurrencies, minimumPayout, nextCoveredRange, payoutFigures, QUIET_REASONS,
} from '@/lib/payouts/one-sum';
import { generateChecks } from '@/lib/payouts/create-checks';

/** A shop and currency that got no payout, with the reason (N7) admins see. */
interface Listed { business_id: string; currency: string | null; reason: string }

/**
 * POST /api/admin/payouts/generate
 *
 * Creates this week's payouts from the one sum (refund fix PR 4): for every
 * active shop with Waaiio-held sales (decided per sale by its fee row, so a
 * shop now on split is included and its payout is created held), one payout
 * per currency covering the dates since its last payout. The database works
 * out every amount and refuses with a reason; the app adds only its own checks
 * (cooling, verification, currency review, monthly limit) and the minimum.
 * One shop's problem never stops the others (F29): it is listed with its reason.
 */
export async function POST(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  }

  const body = await request.json();

  // SEC-005 Layer 4: Consume operation-bound step-up authorization
  try {
    await consumeStepUpOrPasskeyWaiver(admin, body.stepUpId, 'payout_generate', null, { action: 'generate' });
  } catch (err) {
    const msg = err instanceof StepUpError ? err.message : 'Step-up authorization required';
    return NextResponse.json({ error: msg, code: 'step_up_required' }, { status: 403 });
  }

  const supabase = createServiceClient();

  try {
    await loadCountries();
    const settings = await loadPlatformSettings({ useServiceClient: true });

    // Capture a single instant for all period calculations
    const now = new Date();
    const periodFor = createPrecedingWeekResolver(now);

    const { data: businesses, error: bizError } = await supabase
      .from('businesses')
      .select('id, created_at, verification_level, payout_limit_monthly, country_code, timezone, payout_mode')
      .eq('status', 'active');

    if (bizError) {
      return NextResponse.json({ error: 'Failed to load businesses' }, { status: 500 });
    }

    let created = 0;
    let skipped = 0;
    let held = 0;
    let failed = 0;
    let accountingHeld = 0;
    const listed: Listed[] = [];
    const processedPeriods = new Set<string>();

    for (const biz of businesses ?? []) {
      try {
        const currencies = await heldSaleCurrencies(supabase, biz.id);
        if (currencies.size === 0) continue;

        if (await getMerchantAccountingHold(supabase, biz.id)) {
          accountingHeld++; skipped++;
          listed.push({ business_id: biz.id, currency: null, reason: 'accounting_hold' });
          continue;
        }

        const periodResult = periodFor(biz.timezone);
        if (!periodResult.success) {
          logger.error('[PAYOUT] Invalid timezone — business skipped', { business_id: biz.id, timezone: biz.timezone, error: periodResult.error });
          failed++;
          listed.push({ business_id: biz.id, currency: null, reason: 'invalid_timezone' });
          continue;
        }
        const period = periodResult.period;
        processedPeriods.add(`${period.periodStart}:${period.periodEnd}`);

        for (const [currency, { oldest }] of currencies) {
          // Each currency on its own (F29): one currency's error never skips the shop's others.
          try {
            if (!currency) { listed.push({ business_id: biz.id, currency: null, reason: 'old_records' }); continue; }
            const figures = await payoutFigures(supabase, biz.id, currency);
            if (figuresRefused(figures)) { skipped++; listed.push({ business_id: biz.id, currency, reason: figures.refused }); continue; }
            // N7 "shop owes money": listed; nothing owed either way is quiet.
            if (figures.owed_now <= 0) { skipped++; if (figures.owed_now < 0) listed.push({ business_id: biz.id, currency, reason: 'shop_owes_money' }); continue; }

            const range = await nextCoveredRange(supabase, biz.id, currency, period, biz.timezone, oldest);
            if (!range.ok) { skipped++; continue; }

            const checks = await generateChecks(supabase, {
              shop: biz, currency, estimate: figures.owed_now, coveredFrom: range.coveredFrom, coveredTo: range.coveredTo, now,
              coolingDays: settings.payout_cooling_period_days, velocityThreshold: settings.fraud_velocity_threshold,
            });
            const { data: account, error: accountError } = await supabase.from('payout_accounts').select('id')
              .eq('business_id', biz.id).eq('is_active', true).maybeSingle();
            // Fail closed: no payout without a reliable account read.
            if (accountError) { failed++; listed.push({ business_id: biz.id, currency, reason: 'account_read_failed' }); continue; }

            const result = await createPayoutFromSum(supabase, {
              businessId: biz.id, currency, periodStart: range.periodStart, periodEnd: range.periodEnd,
              coveredFrom: range.coveredFrom, coveredTo: range.coveredTo, status: checks.status, flags: checks.flags,
              payoutAccountId: account?.id ?? null, autoGenerated: false,
              minimumAmount: minimumPayout(settings.minimum_payout, biz.country_code, currency),
            });
            if (!result.ok) {
              skipped++;
              if (!QUIET_REASONS.has(result.reason)) listed.push({ business_id: biz.id, currency, reason: result.reason });
              continue;
            }
            if (result.payout.status === 'held') held++; else created++;
            // N7 "no active bank account": made, but it cannot be paid until one is added.
            if (!account) listed.push({ business_id: biz.id, currency, reason: 'no_active_bank_account' });
          } catch (err) {
            failed++;
            listed.push({ business_id: biz.id, currency: currency || null, reason: 'error' });
            Sentry.captureException(err, { tags: { route: 'payouts.generate' }, extra: { business_id: biz.id, currency } });
            logger.withContext({ op: 'payout.generate.currency', businessId: biz.id, currency, ...safeLogErrorContext(err) })
              .error('[PAYOUT] Shop currency skipped after an error');
          }
        }
      } catch (err) {
        // One shop's problem never stops the others (F29).
        failed++;
        listed.push({ business_id: biz.id, currency: null, reason: 'error' });
        Sentry.captureException(err, { tags: { route: 'payouts.generate' }, extra: { business_id: biz.id } });
        logger.withContext({ op: 'payout.generate.shop', businessId: biz.id, ...safeLogErrorContext(err) })
          .error('[PAYOUT] Shop skipped after an error');
      }
    }

    // Build truthful period metadata: single field only when all processed periods agree
    const periodsArray = [...processedPeriods];
    const periodMeta = periodsArray.length === 1
      ? { period: { start: periodsArray[0].split(':')[0], end: periodsArray[0].split(':')[1] } }
      : periodsArray.length > 1
        ? { periods: periodsArray.map(p => ({ start: p.split(':')[0], end: p.split(':')[1] })) }
        : {};

    await logAdminAudit({
      actorId: admin.id,
      action: 'generate_payouts',
      entityType: 'business_payout',
      entityId: null,
      details: {
        ...periodMeta,
        businesses_checked: (businesses ?? []).length,
        payouts_created: created,
        payouts_held: held,
        payouts_failed: failed,
        needs_attention: listed,
      },
    });

    // `needs_attention` keeps the key the admin screen reads; each entry now carries a reason code.
    const summary = { created, held, skipped, failed, accounting_held: accountingHeld, needs_attention: listed, ...periodMeta };
    if (failed > 0) {
      return NextResponse.json({ error: `Payout generation completed with ${failed} failed shop(s)`, ...summary }, { status: 207 });
    }
    if (created === 0 && held === 0) {
      return NextResponse.json({
        success: true, ...summary,
        message: accountingHeld > 0 ? `${accountingHeld} businesses awaiting accounting reconciliation` : 'No eligible payouts for this period',
      });
    }
    return NextResponse.json({ success: true, ...summary });
  } catch (error) {
    logger.withContext({ op: 'payout.generate', ...safeLogErrorContext(error) })
      .error('[PAYOUT] Generate failed');
    return NextResponse.json({ error: 'Failed to generate payouts' }, { status: 500 });
  }
}
