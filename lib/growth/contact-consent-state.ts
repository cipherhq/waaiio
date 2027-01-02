import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * One consent rule for Growth contacts (Owner decision 2027-01-01, #1720 option A; #1776):
 *   has_consent   = the phone's latest WhatsApp-marketing consent is granted and unexpired
 *                   (verifyConsent's rule) and the phone is not opted out;
 *   needs_consent = every other contact that is not opted out;
 *   opted_out     = an active messaging_opt_outs row (resubscribed_at IS NULL) on the whatsapp or
 *                   all channel, as in ruleOptOutState.
 * Global opt-out rows (business_id NULL) are not readable by the shop owner (237 owners_read), so
 * only this business's rows count. Phones are compared by digits: opt-outs and consents are stored
 * with a leading +, imported contacts as imported.
 */
export type ContactConsentState = 'has_consent' | 'needs_consent' | 'opted_out';

export interface ConsentRow { phone: string; status: string | null; expires_at: string | null }
export interface OptOutRow { phone: string }
export interface ConsentIndex { latestConsent: Map<string, ConsentRow>; optedOut: Set<string> }

export const phoneDigits = (phone: unknown) => String(phone ?? '').replace(/\D/g, '');

const PAGE = 1000;

/** Reads every page of a query; throws on the first failed page, so a partial read is never used. */
export async function readAllPages<T>(build: () => any): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build().range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...((data || []) as T[]));
    if (!data || data.length < PAGE) return rows;
  }
}

/** Consents must be newest first: the first row per phone is that phone's latest consent. */
export function buildConsentIndex(consents: ConsentRow[], optOuts: OptOutRow[]): ConsentIndex {
  const latestConsent = new Map<string, ConsentRow>();
  for (const c of consents) {
    const key = phoneDigits(c.phone);
    if (key && !latestConsent.has(key)) latestConsent.set(key, c);
  }
  return { latestConsent, optedOut: new Set(optOuts.map(o => phoneDigits(o.phone))) };
}

export function contactConsentState(phone: unknown, index: ConsentIndex, now = Date.now()): ContactConsentState {
  const key = phoneDigits(phone);
  if (index.optedOut.has(key)) return 'opted_out';
  const consent = index.latestConsent.get(key);
  const granted = consent?.status === 'granted' && !(consent.expires_at && new Date(consent.expires_at).getTime() < now);
  return granted ? 'has_consent' : 'needs_consent';
}

/** Reads this business's WhatsApp-marketing consents (newest first) and active WhatsApp opt-outs. */
export async function loadConsentIndex(supabase: SupabaseClient, businessId: string): Promise<ConsentIndex> {
  const [consents, optOuts] = await Promise.all([
    readAllPages<ConsentRow & { id: string }>(() => supabase
      .from('customer_consents')
      .select('id, phone, status, expires_at')
      .eq('business_id', businessId)
      .eq('channel', 'whatsapp')
      .eq('purpose', 'marketing')
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })),
    readAllPages<OptOutRow & { id: string }>(() => supabase
      .from('messaging_opt_outs')
      .select('id, phone')
      .eq('business_id', businessId)
      .in('channel', ['whatsapp', 'all'])
      .is('resubscribed_at', null)
      .order('id', { ascending: true })),
  ]);
  return buildConsentIndex(consents, optOuts);
}
