import type { SupabaseClient } from '@supabase/supabase-js';
import { AVAILABILITY_COLUMNS, type ProductAvailability } from '@/lib/products/availability';
import { filterAvailableToday } from '@/lib/products/availability-today';
import type { CountryCode } from '@/lib/constants';
import type { CapabilityId } from '@/lib/capabilities/types';
import { resolveVerifyMenuCapabilities } from '@/lib/genuine/bot-menu';
import { getCapabilityCustomLabels } from '@/lib/capabilities/service';
import { publishedFlowChoices, type PublishedFlowChoice } from './custom-flow/menu';

export interface CapabilityMenuData {
  userFacing: CapabilityId[];
  customLabels: Record<string, string>;
  customFlows: PublishedFlowChoice[];
  unavailable: CapabilityId[];
}

/** Shared eligibility for the customer menu and its owner editor. */
export async function loadCapabilityMenuData(
  supabase: SupabaseClient,
  capabilities: CapabilityId[],
  businessId: string | undefined,
  countryCode?: CountryCode,
  strictReads = false,
): Promise<CapabilityMenuData> {
  // Canonical user-facing filter — single source of truth
  let userFacing = await resolveVerifyMenuCapabilities(supabase, businessId, capabilities);

  const candidates = [...userFacing];

  const checkRead = (error: unknown) => { if (strictReads && error) throw error; };

  // Check backing data — only keep capabilities with actual content
  if (businessId) {
    const checks = await Promise.all(userFacing.map(async (cap): Promise<[CapabilityId, boolean]> => {
      switch (cap) {
        case 'ordering': {
          // M555: ordering shows only when something is on sale today.
          const { data, count, error } = await supabase.from('products').select(AVAILABILITY_COLUMNS, { count: 'exact' })
            .eq('business_id', businessId).eq('is_active', true).is('deleted_at', null).limit(500);
          checkRead(error);
          if (Array.isArray(data) && data.length > 0) {
            const onSale = await filterAvailableToday(supabase, businessId, data as ProductAvailability[], countryCode);
            return [cap, onSale.length > 0];
          }
          return [cap, (count || 0) > 0];
        }
        case 'giving': {
          const { count, error } = await supabase.from('services').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true).eq('service_type', 'giving').is('deleted_at', null);
          checkRead(error);
          return [cap, (count || 0) > 0];
        }
        case 'appointment': {
          const { count, error } = await supabase.from('appointments').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true);
          checkRead(error);
          return [cap, (count || 0) > 0];
        }
        case 'scheduling': {
          const { count, error } = await supabase.from('services').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true).neq('service_type', 'giving').is('deleted_at', null)
            .or('is_class.is.null,is_class.eq.false');
          checkRead(error);
          return [cap, (count || 0) > 0];
        }
        case 'class_booking': {
          const { count, error } = await supabase.from('services').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true).eq('is_class', true).is('deleted_at', null);
          checkRead(error);
          return [cap, (count || 0) > 0];
        }
        case 'ticketing': {
          const { count, error } = await supabase.from('events').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('status', 'published');
          checkRead(error);
          return [cap, (count || 0) > 0];
        }
        case 'crowdfunding': {
          const { count, error } = await supabase.from('campaigns').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('status', 'active');
          checkRead(error);
          return [cap, (count || 0) > 0];
        }
        case 'reservation': {
          const { count, error } = await supabase.from('properties').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true);
          checkRead(error);
          return [cap, (count || 0) > 0];
        }
        case 'table_reservation': {
          const { count, error } = await supabase.from('seating_resources').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true);
          checkRead(error);
          return [cap, (count || 0) > 0];
        }
        case 'waiver': {
          const { count, error } = await supabase.from('waiver_templates').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true);
          checkRead(error);
          return [cap, (count || 0) > 0];
        }
        case 'promo_verification': {
          const { hasActivePromoCampaigns } = await import('@/lib/promotions/entry');
          const hasPromo = await hasActivePromoCampaigns(businessId);
          return [cap, hasPromo];
        }
        case 'waitlist':
          return [cap, false]; // waitlist is never shown as a menu option — triggered automatically when no slots
        default:
          return [cap, true]; // chat, queue, payment — always available
      }
    }));
    userFacing = checks.filter(([, hasData]) => hasData).map(([cap]) => cap);
  }

  // Load custom labels
  const customLabels = businessId
    ? await getCapabilityCustomLabels(supabase, businessId, strictReads)
    : {};

  const customFlows = businessId && capabilities.includes('custom_flow')
    ? await publishedFlowChoices(supabase, businessId, strictReads) : [];
  return { userFacing, customLabels, customFlows, unavailable: candidates.filter(cap => cap !== 'waitlist' && !userFacing.includes(cap)) };
}
