/**
 * The reserved fictional phone range for the staging chat robots (#1665 r7 S2, S4, S5; #1666 r5).
 *
 * +1 202 555 0100–0199 is reserved for fiction in the North American Numbering Plan and is never
 * assigned to a real line. The conversation tester (#1665) owns 0100–0189; the live app robot
 * (#1666) owns 0190–0199, so the two robots' customers never collide.
 *
 * One normaliser for every caller: the tester's own guard (this slice), the staging capture switch
 * (S2) and the capture read-back (S5) all decide on the same normalised value with an exact match,
 * never a prefix or LIKE match. No server imports, so GitHub Actions scripts can use it too.
 */

/** Exact pattern of a normalised number inside the whole capture range (S2 condition 1). */
export const CAPTURE_RANGE_PATTERN = /^\+1202555(01\d\d)$/;

export type ReservedSubRange = 'convo-tester' | 'live-robot';

const SUB_RANGES: Record<ReservedSubRange, { first: number; last: number }> = {
  'convo-tester': { first: 100, last: 189 },
  'live-robot': { first: 190, last: 199 },
};

/**
 * Normalises a phone written with an optional `+` or `00` prefix, spaces, dashes, dots or
 * brackets into `+<digits>`. Anything else (letters, an empty value, more than 15 digits) is null.
 * The result is not range-checked: use `inCaptureRange` / `inSubRange` on it.
 */
export function normalisePhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\+?[\d\s\-.()]+$/.test(trimmed)) return null;
  let digits = trimmed.replace(/\D/g, '');
  if (!trimmed.startsWith('+') && digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length < 8 || digits.length > 15) return null;
  return `+${digits}`;
}

/** The 3-digit suffix (100–199) of a normalised number in the capture range, else null. */
function suffixOf(normalised: string): number | null {
  const m = CAPTURE_RANGE_PATTERN.exec(normalised);
  return m ? Number(m[1]) : null;
}

/** True only when the raw number normalises into +1 202 555 0100–0199. */
export function inCaptureRange(raw: unknown): boolean {
  const n = normalisePhone(raw);
  return n !== null && suffixOf(n) !== null;
}

/** True only when the raw number normalises into the given robot's own sub-range. */
export function inSubRange(raw: unknown, range: ReservedSubRange): boolean {
  const n = normalisePhone(raw);
  if (n === null) return false;
  const s = suffixOf(n);
  return s !== null && s >= SUB_RANGES[range].first && s <= SUB_RANGES[range].last;
}

/** The normalised number when it is in the given sub-range; throws otherwise (fail closed). */
export function assertSubRange(raw: unknown, range: ReservedSubRange): string {
  const n = normalisePhone(raw);
  if (n === null || !inSubRange(n, range)) {
    throw new Error(`FAIL-CLOSED: phone is outside the ${range} reserved range`);
  }
  return n;
}

/** The number with the given 3-digit suffix, checked against the sub-range. */
export function reservedPhone(suffix: number, range: ReservedSubRange): string {
  if (!Number.isInteger(suffix)) throw new Error('FAIL-CLOSED: reserved phone suffix must be an integer');
  return assertSubRange(`+12025550${suffix}`, range);
}
