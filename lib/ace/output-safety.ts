/**
 * Post-validator for anything Ace writes (#1641 S7). Ace output is data: it is
 * checked here before a merchant sees it, and a draft that fails is refused
 * (released, not counted), never repaired by guessing.
 */

const URL_LIKE = /\b(?:https?:\/\/|www\.)|\b[a-z0-9-]+\.(?:com|net|org|ng|gh|ke|za|io|co|shop|app|link|me|info|biz)\b/i;
const MARKUP = /<[a-z!/][^>]*>|\*\*|__|```|^#{1,6}\s|\[[^\]]+\]\([^)]+\)/im;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
/** Seven or more digits, allowing spaces, dots, dashes and brackets between them. */
const PHONE = /\+?\d(?:[\s().-]?\d){6,}/g;
const digits = (s: string) => s.replace(/\D/g, '');
const AMOUNT = String.raw`\d[\d,]*(?:\.\d+)?`;
const NOT_QUANTITY = String.raw`(?!\d|[.,]\d|\s?(?:am|pm|hours?|hrs?|mins?|minutes?|days?|weeks?|months?|years?|styles?|people|persons?|seats?|items?|pcs|pieces)\b)`;

/**
 * Text Ace wrote is safe to show when it has no links, no placeholders such as
 * {{x}}, no HTML or markdown, and no phone number or email the merchant did not
 * type themselves. `allowPlaceholders` is for a list reply, where {{column}} is
 * the existing lookup reply format (checked against the list's columns separately).
 */
export function unsafeText(text: string, merchantText: string, opts: { allowPlaceholders?: boolean } = {}): string | null {
  // An email's domain is not a link; emails are checked on their own below.
  if (URL_LIKE.test(text.replace(EMAIL, ' '))) return 'link';
  if (MARKUP.test(text)) return 'markup';
  if (!opts.allowPlaceholders && /\{\{|\}\}/.test(text)) return 'placeholder';
  const typed = merchantText.toLowerCase();
  for (const email of text.match(EMAIL) ?? []) {
    if (!typed.includes(email.toLowerCase())) return 'email';
  }
  const typedDigits = digits(merchantText);
  for (const phone of text.match(PHONE) ?? []) {
    if (!typedDigits.includes(digits(phone))) return 'phone';
  }
  return null;
}

/** Every string inside a JSON value. */
export function allStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(v => allStrings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach(v => allStrings(v, out));
  return out;
}

/** Amounts, percents and dates written in a text (for the broadcast money/date rule). */
export function moneyAndDateTokens(text: string): string[] {
  const tokens = new Set<string>();
  for (const m of text.matchAll(/\d+(?:[.,]\d+)?\s*%/g)) tokens.add(m[0].replace(/\s/g, ''));
  // Currency prefixes. The South African "R" is matched on its own, upper case and
  // at a word start, so "after 6pm" or "for 2" is never read as "R 6" / "R 2".
  // A number followed by a time or quantity word (6pm, 2 hours, 3 styles) is not an amount.
  for (const m of text.matchAll(new RegExp(`(?:[₦$€£₵]|\\b(?:NGN|GHS|KES|ZAR|USD|GBP|EUR))\\s?${AMOUNT}${NOT_QUANTITY}`, 'gi'))) tokens.add(digits(m[0]));
  for (const m of text.matchAll(new RegExp(`\\bR\\s?${AMOUNT}${NOT_QUANTITY}`, 'g'))) tokens.add(digits(m[0]));
  for (const m of text.matchAll(new RegExp(`${AMOUNT}\\s?(?:naira|cedis|shillings|rand|dollars|pounds|euros|NGN|GHS|KES|ZAR|USD|GBP|EUR)\\b`, 'gi'))) tokens.add(digits(m[0]));
  for (const m of text.matchAll(/\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?\b|\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/gi)) {
    // "24/7" means always open, not a date.
    if (/^24\s*\/\s*7$/.test(m[0])) continue;
    tokens.add(m[0].toLowerCase().replace(/(st|nd|rd|th)\b/g, '').replace(/\s+/g, ' ').trim());
  }
  return [...tokens];
}

/**
 * True when every amount, percent and date in Ace's text appears in what the
 * merchant typed or in a stored catalogue price (S8: Ace never invents prices
 * or dates). Amounts compare by digits, so "₦5,000" matches "5000".
 */
export function moneyAndDatesGrounded(text: string, merchantText: string, storedPrices: number[]): boolean {
  const allowed = new Set(moneyAndDateTokens(merchantText));
  const typedNumbers = new Set((merchantText.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map(digits));
  for (const price of storedPrices) {
    allowed.add(digits(String(price)));
    if (Number.isInteger(price)) allowed.add(digits(price.toFixed(2)));
  }
  return moneyAndDateTokens(text).every(token => allowed.has(token) || typedNumbers.has(digits(token)));
}
