import type { SupabaseClient } from '@supabase/supabase-js';
import { getConfiguredCapabilities } from '@/lib/capabilities/service';
import { isSelfServiceCapabilityId, type CapabilityId } from '@/lib/capabilities/types';
import { isBillingPurpose } from '@/lib/messaging/reply-fair-use';
import { verifyRolloutEnabled } from './service';
import { getUserFacingCapabilities } from '@/lib/bot/handlers/flow-routing';

/** Admission for the customer bot only. This does not widen the merchant API,
 * dashboard self-service toggles, or the generic semantic flow resolver. */
export async function resolveCustomerBotCapabilities(service: SupabaseClient, effective: readonly CapabilityId[]): Promise<CapabilityId[]> {
  const ordinary = effective.filter(isSelfServiceCapabilityId);
  if (!effective.includes('genuine_check') || !verifyRolloutEnabled() || !isBillingPurpose('genuine_check')) return ordinary;
  try {
    const ready = await service.rpc('svc_genuine_bot_ready_653');
    return !ready.error && ready.data === true
      ? effective.filter(cap => cap === 'genuine_check' || isSelfServiceCapabilityId(cap)) : ordinary;
  } catch { return ordinary; }
}

/** Recheck the durable readiness and exact managed grant before rendering an
 * admitted Verify row. A stale session or a direct executor caller cannot
 * display a revoked capability. Ordinary menu items keep their prior order. */
export async function resolveVerifyMenuCapabilities(service: SupabaseClient, businessId: string | undefined, capabilities: CapabilityId[]): Promise<CapabilityId[]> {
  const ordinary = getUserFacingCapabilities(capabilities);
  if (!businessId || !capabilities.includes('genuine_check') || !verifyRolloutEnabled() || !isBillingPurpose('genuine_check')) return ordinary;
  try {
    const [configured, overrides, ready] = await Promise.all([
      getConfiguredCapabilities(service, businessId),
      service.from('capability_overrides').select('capability').eq('business_id', businessId),
      service.rpc('svc_genuine_bot_ready_653'),
    ]);
    if (!configured.ok || overrides.error || ready.error || ready.data !== true
        || !configured.rows.some(row => row.capability === 'genuine_check' && row.is_enabled)
        || !(overrides.data || []).some(row => row.capability === 'genuine_check')) return ordinary;
    return capabilities.filter(cap => cap === 'genuine_check' || ordinary.includes(cap));
  } catch { return ordinary; }
}
