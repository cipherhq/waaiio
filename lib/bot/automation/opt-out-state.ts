import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Has this number sent STOP to this business (or to every business) and not
 * resubscribed? Same rows broadcasts and the updates opt-in check. 'error'
 * means the read failed: callers must not send.
 */
export async function ruleOptOutState(
  supabase: SupabaseClient, phone: string, businessId: string,
): Promise<'none' | 'opted_out' | 'error'> {
  const digits = phone.replace(/\D/g, '');
  if (!digits) return 'none';
  try {
    const { data, error } = await supabase.from('messaging_opt_outs')
      .select('business_id')
      .in('phone', [digits, `+${digits}`])
      .in('channel', ['whatsapp', 'all'])
      .is('resubscribed_at', null);
    if (error || !data) return 'error';
    return (data as Array<{ business_id: string | null }>)
      .some(r => r.business_id === null || r.business_id === businessId) ? 'opted_out' : 'none';
  } catch {
    return 'error';
  }
}
