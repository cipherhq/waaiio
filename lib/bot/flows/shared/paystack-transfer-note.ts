import type { SupabaseClient } from '@supabase/supabase-js';
import { CERTIFIED_LANGUAGES } from '@/lib/bot/languages';
import { resolveCountryGateway } from '@/lib/payments/gateway-resolver';

/**
 * Owner-approved line under a Paystack pay link (2026-12-09, "Yes, use that line").
 * Paystack checkout always offers card and Pay with Transfer, and both confirm
 * through the webhook.
 *
 * English only: certified pcm/yo/ig (and ha) copy stays unchanged until a
 * certified translation exists, so this is not a FLOW_COPY key.
 */
export const PAYSTACK_PAY_LINK_TRANSFER_LINE = "Pay by card or bank transfer. Either way, it's confirmed automatically.";

/** Same language resolution as getFlowCopy: an uncertified language reads English copy. */
function readsEnglishCopy(copyLang: string | undefined): boolean {
  const lang = copyLang && CERTIFIED_LANGUAGES.includes(copyLang) ? copyLang : 'en';
  return lang === 'en';
}

/**
 * The line to show under a pay link, or '' when it does not apply: the customer
 * reads a certified non-English language, or the country's gateway is not Paystack
 * (or cannot be confirmed — never claim transfer without proof).
 */
export async function paystackPayLinkTransferNote(
  supabase: SupabaseClient,
  countryCode: string | null | undefined,
  copyLang: string | undefined,
): Promise<string> {
  if (!readsEnglishCopy(copyLang)) return '';
  try {
    const resolved = await resolveCountryGateway(supabase, countryCode ?? null);
    return resolved.gateway === 'paystack' ? PAYSTACK_PAY_LINK_TRANSFER_LINE : '';
  } catch {
    return '';
  }
}
