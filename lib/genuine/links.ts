import { classifyFriendlyEntry } from '@/lib/whatsapp/prefill-messages';
import { isImportablePromoCode, normalizePromoCode } from '@/lib/promotions/normalize';
import { isStagingTestMode } from '@/lib/staging-test-mode';

/** Canonical frozen merchant bot code and exact normalized item code in a QR URL. */
export function buildVerifyUrl(botCode: string, normalizedCode: string): string {
  const canonicalBotCode = botCode.toUpperCase();
  if (!/^(?=.*[A-Z0-9])[A-Z0-9-]{1,30}$/.test(canonicalBotCode) || normalizedCode !== normalizePromoCode(normalizedCode) ||
      !isImportablePromoCode(normalizedCode)) throw new Error('Verify link unavailable');
  // Printed production links are permanent. Only the explicitly identified
  // staging deployment may generate QR links pointing at staging.
  const origin = process.env.WAAIIO_ENVIRONMENT === 'staging' && isStagingTestMode()
    ? 'https://staging.waaiio.com' : 'https://waaiio.com';
  return origin + '/m/' + encodeURIComponent(canonicalBotCode) + '/v/' + encodeURIComponent(normalizedCode);
}

/** The public link accepts presentation separators without changing the item-code domain. */
export function parseVerifyLinkCode(raw: string): string | null {
  if (!raw || raw.length > 64 || !/^[A-Za-z0-9 ._\-]+$/.test(raw)) return null;
  const code = normalizePromoCode(raw);
  return isImportablePromoCode(code) ? code : null;
}

/** The same exact WhatsApp prefill is sent for shared and dedicated channels. */
export function buildVerifyPrefill(botCode: string, rawCode: string): string | null {
  if (!/^(?=.*[A-Z0-9])[A-Z0-9-]{1,30}$/.test(botCode)) return null;
  const code = parseVerifyLinkCode(rawCode);
  return code ? `${botCode}:verify:${code}` : null;
}

/** Recognize the reserved envelope even when one field is invalid. Callers must
 * handle it before generic message routing so an invalid code is never relayed. */
export function parseVerifyPrefill(text: string): { botCode: string | null; code: string | null } | null {
  const entry = classifyFriendlyEntry(text);
  if (entry) return entry.kind === 'verify' ? { botCode: entry.botCode, code: entry.code } : null;
  const match = /^([^:\r\n]{1,64}):verify:([\s\S]*)$/i.exec(text.trim());
  if (!match) return null;
  const botCode = match[1].toUpperCase();
  return {
    botCode: /^(?=.*[A-Z0-9])[A-Z0-9-]{1,30}$/.test(botCode) ? botCode : null,
    code: parseVerifyLinkCode(match[2]),
  };
}
