/**
 * WD-F48: ID, NIN and bank account numbers are never stored in full and never as a plain hash. The database gets
 * the last 4 characters and a keyed HMAC made here with a server secret, so the desk can spot the same number on
 * two riders without anyone being able to read it back.
 *
 * WD-F46: the bank account's resolved name must match the name on the rider's ID "within a tolerance".
 */
import { createHmac } from 'crypto';

export type IdType = 'nin' | 'voters_card' | 'drivers_licence';
export const ID_TYPES: IdType[] = ['nin', 'voters_card', 'drivers_licence'];

function secret(): string {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  if (!key) throw new Error('TOKEN_ENCRYPTION_KEY is missing');
  return key;
}

/** Keyed HMAC (hex) of one number. A NIN gets the same label whether typed as the ID or as the NIN. */
export function identityHmac(label: 'nin' | 'voters_card' | 'drivers_licence' | 'bank', value: string): string {
  return createHmac('sha256', secret()).update(`waaiio_delivery_riders:${label}:${value}`).digest('hex');
}

/**
 * Binds a desk photo upload to the sign-up it was started for (PR #1318 review): document_upload_url hands this
 * out with the path, and document_confirm accepts only a path whose token matches its application.
 */
export function uploadToken(applicationId: string, path: string): string {
  return createHmac('sha256', secret()).update(`waaiio_delivery_riders:upload:${applicationId}:${path}`).digest('hex');
}

/**
 * The number as the rider typed it, cleaned and checked. NIN: 11 digits. Voter's card (VIN): 19 letters/digits.
 * Driver's licence: 8–20 letters/digits. Null when it isn't one.
 */
export function normaliseIdNumber(type: IdType, input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const v = input.toUpperCase().replace(/[\s\-/.]/g, '');
  if (type === 'nin') return /^[0-9]{11}$/.test(v) ? v : null;
  if (type === 'voters_card') return /^[A-Z0-9]{19}$/.test(v) ? v : null;
  return /^[A-Z0-9]{8,20}$/.test(v) ? v : null;
}

/** A Nigerian bank account number (NUBAN): 10 digits. */
export function normaliseAccountNumber(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const v = input.replace(/[\s-]/g, '');
  return /^[0-9]{10}$/.test(v) ? v : null;
}

/** What the database stores for a number: {last4, hmac}. */
export function maskedNumber(label: 'nin' | 'voters_card' | 'drivers_licence' | 'bank', value: string): { last4: string; hmac: string } {
  return { last4: value.slice(-4), hmac: identityHmac(label, value) };
}

function tokens(name: string): string[] {
  return name.toUpperCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z ]/g, ' ')
    .split(/\s+/).filter(t => t.length >= 2);
}

function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (a.length < b.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/**
 * Name match (WD-F46): order and case don't matter, nor punctuation or a middle name the bank leaves out. Passes
 * when at least two names on the ID appear in the bank's name (a name of 5 or more letters may differ by one
 * letter, a common spelling slip). Anything else goes to an admin, never straight to approval.
 */
export function namesMatch(idName: string, bankName: string): boolean {
  const id = [...new Set(tokens(idName))];
  const bank = [...new Set(tokens(bankName))];
  if (id.length < 2 || bank.length < 2) return false;
  const used = new Set<number>();
  let matched = 0;
  for (const t of id) {
    const k = bank.findIndex((b, n) => !used.has(n) && (b === t || (t.length >= 5 && b.length >= 5 && withinOneEdit(t, b))));
    if (k >= 0) { used.add(k); matched++; }
  }
  return matched >= 2;
}
