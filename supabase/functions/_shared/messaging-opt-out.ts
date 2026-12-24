/**
 * STOP (opt-out) suppression for marketing Edge Function sends (#1397).
 *
 * Owner decision 2026-12-22 (#1397): after a customer sends STOP, the three
 * marketing senders — birthday-campaign, customer-reengagement and
 * abandoned-cart-reminder — must go silent. Transactional reminders for
 * something the customer arranged themself continue.
 *
 * Edge Functions cannot import lib/bot/automation/opt-out-state.ts (a
 * Next-alias module), so this mirrors its ruleOptOutState rule exactly: a
 * service-role read of public.messaging_opt_outs (M237; RLS allows owner reads
 * only, so the service role is the reader here) matching both stored phone
 * forms, channel 'whatsapp' or 'all', no resubscribed_at, and either a row for
 * this business or an all-businesses row (business_id IS NULL).
 *
 * Fails closed: 'error' means the read failed and the caller must not send.
 *
 * Runtime-neutral (no Deno imports), so the Node test suite runs it as is —
 * the same shape as _shared/customer-suspension.ts.
 */

// Loose on purpose: a precise structural type makes Deno compare it against the
// full supabase-js client type, which is too deep to check.
// deno-lint-ignore no-explicit-any
type SupabaseClient = { from(table: string): any };

export type OptOutState = 'none' | 'opted_out' | 'error';

/**
 * Has this number sent STOP to this business (or to every business) and not
 * resubscribed? Same rows as ruleOptOutState reads. 'error' means the read
 * failed: callers must not send.
 */
export async function marketingOptOutState(
  supabase: SupabaseClient,
  phone: string | null | undefined,
  businessId: string,
): Promise<OptOutState> {
  const digits = typeof phone === 'string' ? phone.replace(/\D/g, '') : '';
  if (!digits) return 'none';
  try {
    const { data, error } = await supabase.from('messaging_opt_outs')
      .select('business_id')
      .in('phone', [digits, `+${digits}`])
      .in('channel', ['whatsapp', 'all'])
      .is('resubscribed_at', null);
    if (error || !data) return 'error';
    return (data as Array<{ business_id: string | null }>)
      .some((r) => r.business_id === null || r.business_id === businessId) ? 'opted_out' : 'none';
  } catch {
    return 'error';
  }
}
