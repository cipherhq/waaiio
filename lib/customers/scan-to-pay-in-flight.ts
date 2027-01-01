import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * #1764 (Owner decision 2027-01-01, "Ask to wait"): true when one of this customer's Scan to Pay
 * payments at this shop is still being confirmed, that is, its confirmation manifest exists but it
 * has neither confirmation_sent_at nor a terminal reason. Erasing the typed email then would change
 * the confirmation's step list and make its retries fail (M394 manifest_mismatch), so the customer
 * delete waits. Matches the stored phone exactly, with and without "+", as M722 does.
 * Throws on a read error, so the caller refuses rather than guesses.
 */
export async function scanToPayConfirmationInFlight(
  service: SupabaseClient,
  businessId: string,
  phoneDigits: string,
): Promise<boolean> {
  const ids: string[] = [];
  for (const phone of [phoneDigits, `+${phoneDigits}`]) {
    const { data, error } = await service
      .from('payments')
      .select('id, metadata')
      .eq('business_id', businessId)
      .contains('metadata', { customer_phone: phone })
      .is('confirmation_sent_at', null)
      .is('confirmation_terminal_reason', null);
    if (error) throw new Error(`scan_to_pay_in_flight_read_failed:${error.message}`);
    for (const row of (data ?? []) as Array<{ id: string; metadata: Record<string, unknown> | null }>) {
      if (typeof row.metadata?.payment_link_id === 'string') ids.push(row.id);
    }
  }
  if (ids.length === 0) return false;
  const { data: manifests, error: manifestError } = await service
    .from('payment_terminal_manifests')
    .select('payment_id')
    .in('payment_id', ids)
    .limit(1);
  if (manifestError) throw new Error(`scan_to_pay_in_flight_manifest_read_failed:${manifestError.message}`);
  return (manifests ?? []).length > 0;
}
