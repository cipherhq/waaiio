/**
 * Admin quick search helpers (admin redesign step 4, requirements r5 F7–F9,
 * S4, S12b). Pure functions: input cleaning, LIKE escaping, phone forms, and
 * which result groups each staff role may use.
 */

export type SearchGroup = 'shops' | 'customers' | 'records' | 'payments';
export type StaffRole = 'admin' | 'support' | 'finance' | 'operations';

/**
 * Which groups each role may search (S12b, enforced on the server).
 * A group is on only where the role can open the group's page AND that page
 * can show the record today:
 * - Shops for support/operations: on from step 5, when Accounts loads its
 *   rows for them through /api/admin/accounts (F29);
 * - Payments for every role from step 6, when the Payments page opens to all
 *   of them (F28); finance searches payments only, never by phone (O1).
 */
export const SEARCH_GROUPS_BY_ROLE: Record<StaffRole, readonly SearchGroup[]> = {
  admin: ['shops', 'customers', 'records', 'payments'],
  support: ['shops', 'customers', 'records', 'payments'],
  operations: ['shops', 'customers', 'records', 'payments'],
  // Finance: payments only, by provider reference or customer name or email, never phone (O1).
  finance: ['payments'],
};

export const SEARCH_MIN_CHARS = 2;
export const SEARCH_MAX_CHARS = 64;
export const SEARCH_NAME_MIN_CHARS = 3;
export const SEARCH_PHONE_MIN_DIGITS = 7;
export const SEARCH_LIMIT = 5;

/** Trim, collapse spaces, drop control characters; null if outside 2–64 chars. */
export function cleanQuery(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // `*` is PostgREST's wildcard and cannot be escaped, so it is dropped before
  // the length check: "**" must not become a match-everything pattern.
  const text = raw.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\*/g, '').replace(/\s+/g, ' ').trim();
  if (text.length < SEARCH_MIN_CHARS || text.length > SEARCH_MAX_CHARS) return null;
  return text;
}

/**
 * Escape for a PostgREST LIKE/ILIKE pattern value used through `.like()` /
 * `.ilike()` (never a hand-built `.or()` string). `*` is PostgREST's wildcard
 * alias and cannot be escaped, so it is removed; `\`, `%` and `_` are escaped.
 */
export function likeEscape(text: string): string {
  return text.replace(/\*/g, '').replace(/[\\%_]/g, ch => `\\${ch}`);
}

/** Country calling codes of the launched countries, for local `0…` forms. */
const LOCAL_CODES = ['234', '233', '44'] as const;

/**
 * The stored forms a typed phone number may appear as (S4/F8): `+CC…`, `CC…`
 * and a local `0…` form for the launched countries. Null when the text is not
 * a phone number of at least 7 digits.
 */
export function phoneForms(text: string): string[] | null {
  const compact = text.replace(/[\s().-]/g, '');
  if (!/^\+?\d+$/.test(compact)) return null;
  let digits = compact.replace(/^\+/, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length < SEARCH_PHONE_MIN_DIGITS) return null;
  const forms = new Set<string>();
  if (digits.startsWith('0')) {
    const rest = digits.slice(1);
    forms.add(digits);
    for (const cc of LOCAL_CODES) { forms.add(`${cc}${rest}`); forms.add(`+${cc}${rest}`); }
  } else {
    forms.add(digits);
    forms.add(`+${digits}`);
    for (const cc of LOCAL_CODES) if (digits.startsWith(cc)) forms.add(`0${digits.slice(cc.length)}`);
  }
  return [...forms];
}

/** Only the last 4 digits of a phone number, for a search result line. */
export function phoneTail(phone: string | null | undefined): string | null {
  const digits = (phone || '').replace(/\D/g, '');
  return digits.length >= 4 ? `•••• ${digits.slice(-4)}` : null;
}
