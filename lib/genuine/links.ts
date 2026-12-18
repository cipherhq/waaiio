import { isImportablePromoCode, normalizePromoCode } from '@/lib/promotions/normalize';

/** Canonical frozen merchant bot code and exact normalized item code in a QR URL. */
export function buildVerifyUrl(botCode: string, normalizedCode: string): string {
  const canonicalBotCode = botCode.toUpperCase();
  if (!/^(?=.*[A-Z0-9])[A-Z0-9-]{1,30}$/.test(canonicalBotCode) || normalizedCode !== normalizePromoCode(normalizedCode) ||
      !isImportablePromoCode(normalizedCode)) throw new Error('Verify link unavailable');
  return 'https://waaiio.com/m/' + encodeURIComponent(canonicalBotCode) + '/v/' + encodeURIComponent(normalizedCode);
}
