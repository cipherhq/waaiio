import type { SupabaseClient } from '@supabase/supabase-js';

/** Existing platform senders are the legacy cohort. A new preferred sender
 * is outside this cohort; unscoped and ongoing rider operations keep using it. */
export const LEGACY_SHARED_ROUTING_PRIORITY = 100;

export const SHARED_ROUTING_COLUMNS = 'id,country_code,phone_number,phone_number_id,waba_id,channel_type,business_id,is_active,connection_status,provider,shared_routing_priority';

export interface SharedRoutingCandidate {
  id: string;
  country_code: string;
  phone_number: string | null;
  phone_number_id: string | null;
  waba_id: string | null;
  channel_type: string;
  business_id: string | null;
  is_active: boolean;
  connection_status?: string | null;
  provider: string;
  shared_routing_priority: number;
}

/** Keep the same candidate readiness as M667 for newly selected regional senders. */
export function eligibleRankedSharedChannel(row: SharedRoutingCandidate): boolean {
  return row.channel_type === 'shared' && row.business_id === null && row.is_active === true
    && row.connection_status === 'active' && row.provider === 'meta_cloud'
    && /^[1-9][0-9]*$/.test(row.phone_number_id || '') && /^[1-9][0-9]*$/.test(row.waba_id || '')
    && /^\+?[1-9][0-9]{7,14}$/.test(row.phone_number || '')
    && Number.isInteger(row.shared_routing_priority) && row.shared_routing_priority >= 0;
}

export function preferredSharedChannel<T extends SharedRoutingCandidate>(rows: readonly T[], country: string): T | null {
  return rows.filter(row => row.country_code === country && eligibleRankedSharedChannel(row))
    .sort((a, b) => a.shared_routing_priority - b.shared_routing_priority || a.id.localeCompare(b.id))[0] ?? null;
}

/** Read current ready candidates before ranking, so an invalid primary never
 * hides a ready fallback. This only selects a transport before any send. */
export async function loadPreferredSharedChannel<T extends SharedRoutingCandidate = SharedRoutingCandidate>(
  db: SupabaseClient, country: string, columns = SHARED_ROUTING_COLUMNS,
): Promise<{ data: T | null; error: { message: string } | null }> {
  const { data, error } = await db.from('whatsapp_channels').select(columns)
    .eq('country_code', country).eq('channel_type', 'shared').eq('is_active', true)
    .eq('connection_status', 'active').eq('provider', 'meta_cloud').is('business_id', null)
    .order('shared_routing_priority', { ascending: true }).order('id', { ascending: true });
  return { data: error ? null : preferredSharedChannel((data ?? []) as unknown as T[], country), error };
}
