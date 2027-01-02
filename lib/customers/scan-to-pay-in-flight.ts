import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * #1764 (Owner decision 2027-01-01, "Ask to wait"): true when one of this customer's Scan to Pay
 * payments at this shop is still being confirmed: it has neither confirmation_sent_at nor a terminal
 * reason, and it has a confirmation manifest or a confirmation claim under 5 minutes old (the claim
 * lease; that worker already holds the email). M722 re-checks the same rule under row locks. Erasing the typed email then would change
 * the confirmation's step list and make its retries fail (M394 manifest_mismatch), so the customer
 * delete waits. Matches the stored phone exactly, with and without "+", as M722 does.
 * Throws on a read error, so the caller refuses rather than guesses.
 */
/** Rows per read: under the API's max_rows, and small enough for the manifest lookup's id list. */
export const PAGE = 100;
/** claim_payment_confirmation's lease: a newer claim is a confirmation still running. */
const CLAIM_LEASE_MS = 5 * 60 * 1000;

export async function scanToPayConfirmationInFlight(
  service: SupabaseClient,
  businessId: string,
  phoneDigits: string,
): Promise<boolean> {
  for (const phone of [phoneDigits, `+${phoneDigits}`]) {
    // Keyset pages, so no matching payment is missed past the API's row cap (max_rows).
    let after: string | null = null;
    for (;;) {
      let page = service
        .from('payments')
        .select('id, metadata, confirmation_processing_at')
        .eq('business_id', businessId)
        .contains('metadata', { customer_phone: phone })
        .is('confirmation_sent_at', null)
        .is('confirmation_terminal_reason', null);
      if (after) page = page.gt('id', after);
      const { data, error } = await page.order('id', { ascending: true }).limit(PAGE);
      if (error) throw new Error(`scan_to_pay_in_flight_read_failed:${error.message}`);
      const rows = (data ?? []) as Array<{ id: string; metadata: Record<string, unknown> | null; confirmation_processing_at: string | null }>;
      const s2p = rows.filter(r => typeof r.metadata?.payment_link_id === 'string');
      const leaseStart = Date.now() - CLAIM_LEASE_MS;
      if (s2p.some(r => r.confirmation_processing_at && Date.parse(r.confirmation_processing_at) > leaseStart)) return true;
      const ids = s2p.map(r => r.id);
      if (ids.length > 0) {
        const { data: manifests, error: manifestError } = await service
          .from('payment_terminal_manifests')
          .select('payment_id')
          .in('payment_id', ids)
          .limit(1);
        if (manifestError) throw new Error(`scan_to_pay_in_flight_manifest_read_failed:${manifestError.message}`);
        if ((manifests ?? []).length > 0) return true;
      }
      if (rows.length < PAGE) break;
      after = rows[rows.length - 1].id;
    }
  }
  return false;
}
