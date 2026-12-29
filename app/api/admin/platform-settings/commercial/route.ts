import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUp, StepUpError } from '@/lib/admin-step-up';
import { createServiceClient } from '@/lib/supabase/service';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import { isCountryAmountKey, validateCountryAmounts } from '@/shared/country-amounts';
import { isTopupPackagesKey, validateTopupPackages } from '@/shared/topup-packages';
import {
  customerFeeConfigProblem,
  customerFeeSignatureProblem,
  customerFeeTodayUtc,
  type CustomerFeeConfig,
} from '@/shared/customer-fee-config';
import { STARTER_DORMANCY_KEY, starterDormancyProblem } from '@/shared/starter-dormancy';

// Authored RAISE EXCEPTION prefixes from svc_save_commercial_config (SQLSTATE P0001).
// Explicit allowlist — do NOT use substring matching for classification.
const VERSION_CONFLICT_PREFIXES = ['Config version conflict', 'config_version_conflict'] as const;
const VALIDATION_ERROR_PREFIXES = [
  'Key "',
  'messaging_financial_gate',
  'messaging_reservation_ttl_seconds',
  'trial_days must be',
  'messaging_topup_packages',
  'reply_fair_use:',
  // Per-country override keys and the quarterly scalar: the DB validators raise "<key>: <reason>",
  // so surface that reason as a 400 instead of a generic 500 (M689/M691/M692/M703/M705).
  'country_fee:',
  'country_plan_price:',
  'country_discount:',
  'quarterly_discount_percentage:',
  'customer_fee:',
  'country_intervals:',
  'starter_dormancy:',
  'svc_save_commercial_config requires admin role',
] as const;

export const dynamic = 'force-dynamic';

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: adminCorsHeaders(request.headers.get('origin')) });
}

export async function POST(request: NextRequest) {
  const cors = adminCorsHeaders(request.headers.get('origin'));
  try {
    const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
    if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403, headers: cors });

    const body = await request.json();
    const { key, value, description, expectedVersionId, stepUpId } = body;

    if (!key || value === undefined) {
      return NextResponse.json({ error: 'key and value are required' }, { status: 400, headers: cors });
    }

    // Validate country-amount keys (minimum_bank_transfer, minimum_payout)
    if (isCountryAmountKey(key)) {
      const errors = validateCountryAmounts(key, value);
      if (errors) {
        return NextResponse.json(
          { error: errors.map(e => e.message).join('; '), code: 'validation_error', details: errors },
          { status: 400, headers: cors },
        );
      }
    }

    // Validate messaging_topup_packages shape
    if (isTopupPackagesKey(key)) {
      const errors = validateTopupPackages(value);
      if (errors) {
        return NextResponse.json(
          { error: errors.map(e => e.message).join('; '), code: 'validation_error', details: errors },
          { status: 400, headers: cors },
        );
      }
    }

    // The quiet-shop pause setting (F19, M713 reader): checked before the step-up code is spent.
    if (key === STARTER_DORMANCY_KEY) {
      const problem = starterDormancyProblem(value);
      if (problem) {
        return NextResponse.json(
          { error: `starter_dormancy: ${problem}`, code: 'validation_error' },
          { status: 400, headers: cors },
        );
      }
    }

    // The pass-on payment fee's country settings and signed readings (F6, F54, S27). Checked here,
    // before the step-up code is spent, so a refused save does not cost the admin a code.
    let rpcExpectedVersionId: string | null = expectedVersionId ?? null;
    if (key === 'customer_fee') {
      const problem = customerFeeConfigProblem(value);
      if (problem) {
        return NextResponse.json(
          { error: `customer_fee: ${problem}`, code: 'validation_error' },
          { status: 400, headers: cors },
        );
      }
      // F6: every change to a country's settings needs a reason; it is saved as the description.
      if (typeof description !== 'string' || description.trim() === '') {
        return NextResponse.json(
          { error: 'customer_fee: say why you are making this change', code: 'validation_error' },
          { status: 400, headers: cors },
        );
      }
      // The signer rule needs the value saved before this one, read from the latest version.
      const { data: latest, error: latestError } = await createServiceClient()
        .from('platform_config_versions')
        .select('id, config_snapshot')
        .order('effective_from', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestError) {
        logger.error('[COMMERCIAL_CONFIG] could not read the latest config version', { key });
        return NextResponse.json({ error: 'Internal server error', code: 'internal_error' }, { status: 500, headers: cors });
      }
      const latestId: string | null = latest?.id ?? null;
      if (expectedVersionId && expectedVersionId !== latestId) {
        return NextResponse.json(
          { error: 'Config version conflict: reload and try again', code: 'version_conflict' },
          { status: 409, headers: cors },
        );
      }
      // THE SIGNER RULE: a new or changed reading must name the admin saving it, signed today.
      // The admin's email comes from the verified session, never from the request.
      const signerProblem = customerFeeSignatureProblem(
        (latest?.config_snapshot as Record<string, unknown> | null)?.customer_fee,
        value as CustomerFeeConfig,
        admin.email,
        customerFeeTodayUtc(),
      );
      if (signerProblem) {
        return NextResponse.json(
          { error: `customer_fee: ${signerProblem}`, code: 'signer_mismatch' },
          { status: 400, headers: cors },
        );
      }
      // Save against the version the check was made on, so a save that lands in between is a
      // conflict rather than a reading compared with the wrong predecessor.
      rpcExpectedVersionId = latestId;
    }

    // SEC-005 Layer 4: Consume operation-bound step-up authorization
    try {
      await consumeStepUp(admin, stepUpId, 'commercial_config', key, {
        key, value, description: description ?? null,
        expected_version_id: expectedVersionId ?? null,
      });
    } catch (err) {
      const msg = err instanceof StepUpError ? err.message : 'Step-up authorization required';
      return NextResponse.json({ error: msg, code: 'step_up_required' }, { status: 403, headers: cors });
    }

    // Call svc_ wrapper via service client
    const service = createServiceClient();
    const { data, error } = await service.rpc('svc_save_commercial_config', {
      p_actor_user_id: admin.userId,
      p_key: key,
      p_value: value,
      p_description: description ?? null,
      p_expected_version_id: rpcExpectedVersionId,
    });

    if (error) {
      const sqlstate = error.code ?? '';
      const errText = error.message ?? '';
      if (sqlstate === 'P0001') {
        if (VERSION_CONFLICT_PREFIXES.some(p => errText.startsWith(p))) {
          return NextResponse.json({ error: errText, code: 'version_conflict' }, { status: 409, headers: cors });
        }
        if (VALIDATION_ERROR_PREFIXES.some(p => errText.startsWith(p))) {
          return NextResponse.json({ error: errText, code: 'validation_error' }, { status: 400, headers: cors });
        }
      }
      logger.error('[COMMERCIAL_CONFIG] unexpected RPC error', { key, sqlstate, message: errText });
      return NextResponse.json({ error: 'Internal server error', code: 'internal_error' }, { status: 500, headers: cors });
    }

    return NextResponse.json({ versionId: data }, { headers: cors });
  } catch {
    return NextResponse.json({ error: 'Internal server error' }, { status: 500, headers: cors });
  }
}
