import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUpOrPasskeyWaiver, StepUpError } from '@/lib/admin-step-up';
import { logger } from '@/lib/logger';
import { logAdminAudit } from '@/lib/admin-audit';
import {
  MIXED_CURRENCY_PAYOUT_MESSAGE, UNKNOWN_CURRENCY, feeRowCurrency, sumByCurrency, toCents,
} from '@/shared/reseller-money';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const auth = await requirePlatformAdmin(request, { requiredRole: ['admin', 'finance'] });
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    const service = createServiceClient();

    const params = request.nextUrl.searchParams;
    const status = params.get('status');
    const resellerId = params.get('reseller_id');

    let query = service
      .from('reseller_payouts')
      .select('*, resellers!inner(company_name)', { count: 'exact' })
      .order('period_end', { ascending: false });

    if (status) {
      query = query.eq('status', status);
    }
    if (resellerId) {
      query = query.eq('reseller_id', resellerId);
    }

    const { data, count, error } = await query;

    if (error) {
      logger.error('[ADMIN_RESELLER_PAYOUTS] Fetch error:', error.message);
      return NextResponse.json({ error: 'Failed to fetch payouts' }, { status: 500 });
    }

    const payouts = (data || []).map((p: any) => ({
      id: p.id,
      reseller_id: p.reseller_id,
      company_name: p.resellers?.company_name || 'Unknown',
      period_start: p.period_start,
      period_end: p.period_end,
      gross_commission: p.gross_commission,
      holdback: p.holdback,
      deductions: p.deductions,
      net_amount: p.net_amount,
      currency: p.currency,
      status: p.status,
      approved_by: p.approved_by,
      paid_at: p.paid_at,
      notes: p.notes,
      created_at: p.created_at,
    }));

    return NextResponse.json({ payouts, count: count ?? 0 });
  } catch {
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requirePlatformAdmin(request, { requiredRole: 'admin' });
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
    const service = createServiceClient();

    const body = await request.json();
    const { reseller_id, period_start, period_end, holdback_percent, deductions, notes, stepUpId } = body;

    // SEC-005 Layer 4: Consume operation-bound step-up authorization
    try {
      await consumeStepUpOrPasskeyWaiver(auth, stepUpId, 'reseller_payout_generate', reseller_id ?? '', {
        reseller_id: reseller_id ?? null, period_start: period_start ?? null,
        period_end: period_end ?? null, holdback_percent: holdback_percent ?? null,
        deductions: deductions ?? null, notes: notes ?? null,
      });
    } catch (err) {
      const msg = err instanceof StepUpError ? err.message : 'Step-up authorization required';
      return NextResponse.json({ error: msg, code: 'step_up_required' }, { status: 403 });
    }

    if (!reseller_id || !period_start || !period_end) {
      return NextResponse.json({ error: 'reseller_id, period_start, and period_end are required' }, { status: 400 });
    }

    // Strict YYYY-MM-DD date validation (rejects impossible dates like 2026-02-30)
    function isValidDate(dateStr: string): boolean {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
      const d = new Date(dateStr + 'T00:00:00Z');
      if (isNaN(d.getTime())) return false;
      // Verify round-trip to catch JS auto-normalization (e.g. Feb 30 → Mar 2)
      return d.toISOString().startsWith(dateStr);
    }

    if (!isValidDate(period_start) || !isValidDate(period_end)) {
      return NextResponse.json({ error: 'Invalid date format — use YYYY-MM-DD with valid calendar dates' }, { status: 400 });
    }
    const startDate = new Date(period_start + 'T00:00:00Z');
    const endDate = new Date(period_end + 'T00:00:00Z');
    if (startDate >= endDate) {
      return NextResponse.json({ error: 'period_start must be before period_end' }, { status: 400 });
    }

    // Validate numeric inputs
    if (holdback_percent !== undefined && holdback_percent !== null) {
      const hbp = Number(holdback_percent);
      if (!isFinite(hbp) || hbp < 0 || hbp > 100) {
        return NextResponse.json({ error: 'holdback_percent must be a finite number between 0 and 100' }, { status: 400 });
      }
    }
    if (deductions !== undefined && deductions !== null) {
      const ded = Number(deductions);
      if (!isFinite(ded) || ded < 0) {
        return NextResponse.json({ error: 'deductions must be a non-negative finite number' }, { status: 400 });
      }
    }

    // Validate reseller exists
    const { data: reseller, error: resellerErr } = await service
      .from('resellers')
      .select('id, created_at')
      .eq('id', reseller_id)
      .maybeSingle();

    if (resellerErr || !reseller) {
      return NextResponse.json({ error: 'Reseller not found' }, { status: 404 });
    }

    // Check for duplicate payout period
    const { data: existing } = await service
      .from('reseller_payouts')
      .select('id')
      .eq('reseller_id', reseller_id)
      .eq('period_start', period_start)
      .eq('period_end', period_end)
      .maybeSingle();

    if (existing) {
      return NextResponse.json({ error: 'A payout already exists for this period' }, { status: 409 });
    }

    // Calculate gross commission from platform_fees
    // Convention: [period_start, period_end) — period_end is EXCLUSIVE
    // A fee at period_end belongs to the NEXT period, not this one
    const { data: fees, error: feesErr } = await service
      .from('platform_fees')
      .select('reseller_commission, payments(currency)')
      .eq('reseller_id', reseller_id)
      .gte('created_at', period_start)
      .lt('created_at', period_end);

    if (feesErr) {
      logger.error('[ADMIN_RESELLER_PAYOUTS] Fee calc error:', feesErr.message);
      return NextResponse.json({ error: 'Failed to calculate commission' }, { status: 500 });
    }

    // A payout is in one currency (#1108 follow-up). Commission is major units and its
    // currency is the payment's currency; never add amounts in different currencies, and
    // never guess a currency. Per-currency payouts need a later migration.
    const feeRows = fees || [];
    const byCurrency = sumByCurrency(
      feeRows.filter(f => toCents(f.reseller_commission) !== 0),
      feeRowCurrency,
      f => f.reseller_commission,
    );
    const currencies = Object.keys(byCurrency);
    if (currencies.length > 1 || currencies.includes(UNKNOWN_CURRENCY)) {
      return NextResponse.json(
        { error: MIXED_CURRENCY_PAYOUT_MESSAGE, code: 'mixed_currency', currencies },
        { status: 409 },
      );
    }
    // No commission in the period: nothing to attribute, keep the previous default label.
    const payoutCurrency = currencies[0] ?? 'USD';
    const grossCommission = currencies.length === 1 ? byCurrency[payoutCurrency] : 0;

    // Determine holdback percentage
    // Default: 10% if reseller created less than 90 days ago, 0% otherwise
    let effectiveHoldbackPercent: number;
    if (holdback_percent !== undefined && holdback_percent !== null) {
      effectiveHoldbackPercent = Number(holdback_percent);
    } else {
      const daysSinceCreation = Math.floor(
        (Date.now() - new Date(reseller.created_at).getTime()) / (1000 * 60 * 60 * 24)
      );
      effectiveHoldbackPercent = daysSinceCreation < 90 ? 10 : 0;
    }

    const holdback = Math.round(grossCommission * (effectiveHoldbackPercent / 100));
    const effectiveDeductions = Number(deductions) || 0;
    const netAmount = grossCommission - holdback - effectiveDeductions;

    const { data: payout, error: insertErr } = await service
      .from('reseller_payouts')
      .insert({
        reseller_id,
        period_start,
        period_end,
        gross_commission: grossCommission,
        holdback,
        deductions: effectiveDeductions,
        net_amount: netAmount,
        currency: payoutCurrency,
        status: 'pending',
        notes: notes || null,
        metadata: {
          holdback_percent: effectiveHoldbackPercent,
          fee_count: (fees || []).length,
          generated_by: auth.id,
        },
      })
      .select()
      .single();

    if (insertErr) {
      // DB UNIQUE or exclusion constraint violations
      if (insertErr.code === '23505' || insertErr.code === '23P01') {
        return NextResponse.json({ error: 'A payout already exists for this period or the period overlaps an existing payout' }, { status: 409 });
      }
      logger.error('[ADMIN_RESELLER_PAYOUTS] Insert error:', insertErr.message);
      return NextResponse.json({ error: 'Failed to create payout' }, { status: 500 });
    }

    // Audit log (server-side, separate write — failure logged but does not roll back payout)
    const { error: auditErr } = await logAdminAudit({
      actorId: auth.id,
      action: 'generate_reseller_payout',
      entityType: 'reseller_payout',
      entityId: payout.id,
      details: {
        reseller_id,
        period_start,
        period_end,
        gross_commission: grossCommission,
        net_amount: netAmount,
      },
    });
    if (auditErr) {
      logger.error(`[ADMIN_RESELLER_PAYOUTS] Audit log failed for generate ${payout.id}:`, auditErr);
    }

    logger.info(`[ADMIN_RESELLER_PAYOUTS] Payout created: ${payout.id} for reseller ${reseller_id}, net=${netAmount}`);
    return NextResponse.json({ payout }, { status: 201 });
  } catch {
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
