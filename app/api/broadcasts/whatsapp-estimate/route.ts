import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { estimateBroadcastCost } from '@/lib/messaging/broadcast-cost-estimate';
import { buildMessagingSummaries, type MessagingAllowanceRow } from '@/app/dashboard/billing/messaging-utils';
import { logger } from '@/lib/logger';

/** Matches the broadcast send route's per-request recipient cap (MAX_PER_REQUEST). */
const MAX_RECIPIENTS = 500;

/**
 * WhatsApp broadcast estimate shown before sending (#1358): the merchant's
 * available messaging balance (per currency) and the estimated cost to send to
 * the selected recipients, at the business-country rate billing actually
 * charges (M461). Reads only; reserves and charges nothing. The real charge
 * still happens at send.
 */
export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ message: 'Unauthorized' }, { status: 401 });

    const body = await request.json().catch(() => null) as { business_id?: unknown; phones?: unknown; category?: unknown } | null;
    const businessId = typeof body?.business_id === 'string' ? body.business_id : '';
    // Marketing is the default and the higher rate, so an unknown type never under-states the cost.
    const category = body?.category === 'utility' ? 'utility' : 'marketing';
    const phones = Array.isArray(body?.phones) ? body.phones.filter((p): p is string => typeof p === 'string') : [];
    const recipients = Math.min(phones.length, MAX_RECIPIENTS);
    if (!businessId) return NextResponse.json({ message: 'Missing business_id' }, { status: 400 });

    const service = createServiceClient();
    const guard = await requireCapability(supabase, service, {
      businessId, userId: user.id, capability: 'broadcast', action: 'create_new',
    });
    if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });

    const [{ data: version }, { data: business }, { data: allowances, error: allowancesError }] = await Promise.all([
      service.from('platform_config_versions').select('config_snapshot')
        .lte('effective_from', new Date().toISOString()).order('effective_from', { ascending: false }).limit(1).maybeSingle(),
      service.from('businesses').select('country_code').eq('id', businessId).maybeSingle(),
      service.from('messaging_allowances')
        .select('id, type, amount_minor, currency_code, remaining_minor, source_ref, expires_at, created_at')
        .eq('business_id', businessId),
    ]);
    // Balance is the one money figure here; a failed read must not silently show zero.
    if (allowancesError) return NextResponse.json({ message: 'Could not read balance' }, { status: 500 });

    const snapshot = (version as { config_snapshot?: Record<string, unknown> } | null)?.config_snapshot ?? {};
    const pricing = (snapshot.messaging_pricing || {}) as Parameters<typeof estimateBroadcastCost>[0];
    const gateOn = snapshot.messaging_financial_gate === true;
    const businessCountry = (business as { country_code?: string | null } | null)?.country_code ?? null;

    const estimate = estimateBroadcastCost(pricing, businessCountry, category, recipients);
    // Floor at 0, as low-balance-alerts does: a negative balance is shown as empty, never as credit.
    const balances = buildMessagingSummaries((allowances as MessagingAllowanceRow[]) ?? [], [])
      .map(s => ({ currency: s.currency, availableMinor: Math.max(0, s.available) }));

    return NextResponse.json({ estimate, balances, recipients, gateOn });
  } catch (error) {
    logger.error('WhatsApp estimate error:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ message: 'Something went wrong' }, { status: 500 });
  }
}
