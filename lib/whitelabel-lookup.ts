import type { SupabaseClient } from '@supabase/supabase-js';
import { isBusinessWhiteLabel } from '@/lib/whitelabel';

/**
 * Server-only: is this shop white-label (Owner rule 2026-11-05, "hide it everywhere" 2027-01-01)?
 *
 * For pages whose shop data comes from the public view (`businesses_public`), which does not
 * carry the switch. Reads only `subscription_tier, is_whitelabel` with the caller's service
 * client (or a factory for one). Any failure answers false, so the page shows "Powered by Waaiio" exactly as before.
 */
export async function lookupBusinessWhiteLabel(
  service: SupabaseClient | (() => SupabaseClient),
  by: { businessId?: string | null; propertyId?: string | null },
): Promise<boolean> {
  try {
    // A factory is called inside the try, so a page never fails because the client could not be made.
    const db = typeof service === 'function' ? service() : service;
    let businessId = by.businessId ?? null;
    if (!businessId && by.propertyId) {
      const { data: property } = await db.from('properties').select('business_id').eq('id', by.propertyId).maybeSingle();
      businessId = (property as { business_id?: string } | null)?.business_id ?? null;
    }
    if (!businessId) return false;
    const { data } = await db.from('businesses').select('subscription_tier, is_whitelabel').eq('id', businessId).maybeSingle();
    const biz = data as { subscription_tier?: string | null; is_whitelabel?: boolean | null } | null;
    return biz ? isBusinessWhiteLabel(biz.subscription_tier, biz.is_whitelabel) : false;
  } catch {
    return false;
  }
}
