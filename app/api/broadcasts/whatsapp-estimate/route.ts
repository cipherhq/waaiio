import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { estimateBroadcastCost } from '@/lib/messaging/broadcast-cost-estimate';
import { buildMessagingSummaries, type MessagingAllowanceRow } from '@/app/dashboard/billing/messaging-utils';
import { logger } from '@/lib/logger';

/**
 * WhatsApp broadcast estimate shown before sending (#1358): the merchant's
 * available messaging balance (per currency) and the estimated cost to send to
 * the selected recipients, at Waaiio's authoritative per-message rates. Reads
 * only; reserves and charges nothing. The real charge still happens at send.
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
    const phones = Array.isArray(body?.phones)
      ? body.phones.filter((p): p is string => typeof p === 'string').slice(0, 5000)
      : [];
    if (!businessId) return NextResponse.json({ message: 'Missing business_id' }, { status: 400 });

    const service = createServiceClient();
    const guard = await requireCapability(supabase, service, {
      businessId, userId: user.id, capability: 'broadcast', action: 'create_new',
    });
    if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });

    const [{ data: allowances }, estimate] = await Promise.all([
      service.from('messaging_allowances')
        .select('id, type, amount_minor, currency_code, remaining_minor, source_ref, expires_at, created_at')
        .eq('business_id', businessId),
      estimateBroadcastCost(service, phones, category),
    ]);

    // Available balance per currency (reserved/charged not needed here).
    const balances = buildMessagingSummaries((allowances as MessagingAllowanceRow[]) ?? [], [])
      .map(s => ({ currency: s.currency, availableMinor: s.available }));

    return NextResponse.json({ estimate, balances, recipients: phones.length });
  } catch (error) {
    logger.error('WhatsApp estimate error:', error instanceof Error ? error.message : 'unknown');
    return NextResponse.json({ message: 'Something went wrong' }, { status: 500 });
  }
}
