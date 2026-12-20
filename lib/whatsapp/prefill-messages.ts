/**
 * Friendly WhatsApp click-to-chat pre-filled messages (Owner decision 2026-11-29: "Friendly + code
 * at end"). The pre-filled text is the only way the bot learns which invitation a person came from,
 * so each message carries a labelled code as its very last token.
 *
 * Safety rules shared by every parser here:
 * - The whole message must start with the fixed greeting and END with the labelled code, so ordinary
 *   customer text cannot trigger it.
 * - Names are user-controlled and sit before the code. They are flattened to one line; the parser
 *   reads only the final "(Code: …)" / "(Ref: …)", so a name holding a fake code is ignored.
 * - Each code is validated against its exact alphabet and length.
 * - Old formats stay accepted, because links that were already sent must keep working.
 *
 * Pure module (no Node APIs): imported by client pages and server handlers alike.
 */

import { ACTION_CAPABILITY_MAP } from '@/lib/url';
import { isImportablePromoCode } from '@/lib/promotions/normalize';

/** Unambiguous alphabet for short alert codes: no 0/O, 1/I/L. 31 symbols. */
export const ALERT_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const ALERT_CODE_LENGTH = 6;
const ALERT_CODE = /^[2-9A-HJKMNP-Z]{6}$/;
const RSVP_TOKEN = /^[a-f0-9]{24}$/i;
const FORM_TOKEN = /^[A-Za-z0-9_-]{8,20}$/;

/** Slice by code point, so an emoji is never cut in half (a lone surrogate makes encodeURIComponent throw). */
const codePoints = (value: string, count: number) => Array.from(value.slice(0, count * 2)).slice(0, count).join('');

/** One line, no control, line-separator or invisible formatting (zero-width, bidi) characters,
 * no trailing full stop (the sentence adds its own), bounded length. */
export function prefillName(value: unknown, fallback: string, max = 80): string {
  // Bound first so every replace below stays cheap. ZWJ/ZWNJ (U+200C/U+200D) are kept: they join
  // emoji and shape Persian/Indic names, and cannot reorder or hide text.
  const flat = codePoints(String(value ?? ''), max * 4).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/(?![\u200c\u200d])\p{Cf}/gu, '').replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '');
  if (!flat) return fallback;
  return Array.from(flat).length > max ? `${codePoints(flat, max - 1).trimEnd()}…` : flat;
}

/** Fixed public action phrases. The action and the reference must agree. */
const ENTRY_PHRASES: Readonly<Record<string, string>> = {
  menu: 'connect with', scheduling: 'book a service with', ordering: 'place an order with',
  payment: 'make a payment to', ticketing: 'buy tickets from', crowdfunding: 'support a fundraiser at',
  queue: 'join the queue at', waitlist: 'join the waitlist at', giving: 'give to', chat: 'chat with',
  verify: 'verify an item from', rsvp: 'RSVP to', form: 'fill in',
};
const ENTRY_CAPABILITIES = new Set(Object.values(ACTION_CAPABILITY_MAP).filter(Boolean));
const ENTRY_CODE = /^(?=.*[A-Za-z0-9])[A-Za-z0-9-]{1,30}$/;
const ENTRY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CTA = 'Tap Send to continue.';

/** Only decorate the new grammar; do not alter existing name sanitization. */
export function entryPrefillName(value: unknown, fallback: string): string {
  const safe = prefillName(value, fallback, 320)
    .replace(/\(\s*ref\s*:\s*[^()]*\)/gi, ' ')
    .replace(/tap\s+send(?:\s+to\s+continue)?[. …]*/gi, ' ')
    .replace(/[():]/g, ' ');
  return prefillName(safe, fallback);
}

function entryText(phrase: string, name: unknown, fallback: string, reference: string): string {
  return `Hi! I'd like to ${phrase} ${entryPrefillName(name, fallback)}. ${CTA} (Ref: ${reference})`;
}

export function merchantEntryPrefill(business: { id: string; name: string | null; bot_code: string | null }, dedicated: boolean,
  capability: string | null = null): string | null {
  if (capability !== null && !ENTRY_CAPABILITIES.has(capability)) return null;
  const code = business.bot_code?.trim() || '';
  const reference = ENTRY_CODE.test(code)
    ? code.toUpperCase() + (capability ? `:${capability}` : '')
    : dedicated && ENTRY_UUID.test(business.id) ? `@dedicated:${business.id.toLowerCase()}:${capability ?? 'menu'}` : null;
  return reference ? entryText(ENTRY_PHRASES[capability ?? 'menu'], business.name, 'this business', reference) : null;
}

export function merchantObjectEntryPrefill(name: string | null, legacy: string, action: 'giving' | 'verify'): string {
  return entryText(ENTRY_PHRASES[action], name, 'this business', legacy);
}

export type FriendlyMerchantEntry = {
  kind: 'merchant'; botCode: string | null; dedicatedBusinessId: string | null;
  capability: string | null; givingRef?: string;
};
export type FriendlyEntry = FriendlyMerchantEntry | { kind: 'verify'; botCode: string; code: string }
  | { kind: 'rsvp' | 'form'; token: string } | { kind: 'invalid' };

/** Disjoint whole-envelope classification. Older RSVP/form strings without the
 * new CTA retain their legacy parser contract. Never use a name as authority. */
export function classifyFriendlyEntry(value: string): FriendlyEntry | null {
  const text = value.trim();
  const starts = /^hi!?\s+i['’]?d like to\b/i.test(text);
  if (!starts && /hi!?\s+i['’]?d like to\b/i.test(text) && (/tap\s+send/i.test(text) || /\(ref\s*:/i.test(text))) return { kind: 'invalid' };
  if (!starts || (!/tap\s+send/i.test(text) && !/\(ref\s*:/i.test(text))) return null;
  if (!/tap\s+send/i.test(text) && /^hi!?\s+i['’]?d like to (?:rsvp to|fill in)\b/i.test(text)) {
    const legacyRsvp = RSVP_FRIENDLY.exec(text);
    const legacyForm = FORM_FRIENDLY.exec(text);
    return (legacyRsvp && RSVP_TOKEN.test(legacyRsvp[1])) || (legacyForm && FORM_TOKEN.test(legacyForm[1])) ? null : { kind: 'invalid' };
  }
  if (text.length > 500 || /[\r\n\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text)) return { kind: 'invalid' };
  const match = /^hi!?\s+i['’]?d like to (.+)\. Tap Send to continue\. \(Ref:\s*([^()\s]+)\)$/i.exec(text);
  if (!match || /[():]/.test(match[1]) || /tap\s+send/i.test(match[1])) return { kind: 'invalid' };
  const phrase = Object.entries(ENTRY_PHRASES).find(([, prefix]) => match[1].toLowerCase().startsWith(prefix.toLowerCase() + ' '));
  if (!phrase) return { kind: 'invalid' };
  const action = phrase[0];
  const ref = match[2];
  if (action === 'rsvp' || action === 'form') return (action === 'rsvp' ? RSVP_TOKEN : FORM_TOKEN).test(ref) ? { kind: action, token: ref } : { kind: 'invalid' };
  const parts = ref.split(':');
  if (parts[0].toLowerCase() === '@dedicated') {
    if (parts.length !== 3 || !ENTRY_UUID.test(parts[1]) || parts[2].toLowerCase() !== action
      || (action !== 'menu' && !ENTRY_CAPABILITIES.has(action))) return { kind: 'invalid' };
    return { kind: 'merchant', botCode: null, dedicatedBusinessId: parts[1].toLowerCase(), capability: action === 'menu' ? null : action };
  }
  if (!ENTRY_CODE.test(parts[0])) return { kind: 'invalid' };
  const botCode = parts[0].toUpperCase();
  if (action === 'menu') return parts.length === 1 ? { kind: 'merchant', botCode, dedicatedBusinessId: null, capability: null } : { kind: 'invalid' };
  if (parts[1]?.toLowerCase() !== action) return { kind: 'invalid' };
  if (action === 'verify') {
    const code = parts[2]?.toUpperCase();
    return parts.length === 3 && code && isImportablePromoCode(code) ? { kind: 'verify', botCode, code } : { kind: 'invalid' };
  }
  if (!ENTRY_CAPABILITIES.has(action)) return { kind: 'invalid' };
  if (action === 'giving' && parts.length === 3 && /^[0-9a-f]{8}$/i.test(parts[2])) {
    return { kind: 'merchant', botCode, dedicatedBusinessId: null, capability: action, givingRef: parts[2].toLowerCase() };
  }
  return parts.length === 2 ? { kind: 'merchant', botCode, dedicatedBusinessId: null, capability: action } : { kind: 'invalid' };
}

// ── Merchant alert confirmation ─────────────────────────────────────────────

export function alertConfirmationText(businessName: string, code: string): string {
  return `Hi Waaiio! Please send ${prefillName(businessName, 'this business', 120)}'s sale, payment, appointment and booking alerts to this number. Reply STOP to unsubscribe. (Code: ${code})`;
}

const ALERT_FRIENDLY = /^hi waaiio!?[^\r\n]{0,400}\(code:\s*([A-Za-z0-9]{1,12})\)$/i;
const ALERT_LEGACY = /^WAAIIO ALERTS ([A-Za-z0-9_-]{43})(?:\n[^\r\n]{1,300})?$/i;

/** Returns the alert code/token from a confirmation message, or null. New codes come back upper-case. */
export function parseAlertConfirmation(text: string): string | null {
  const trimmed = text.trim();
  const friendly = ALERT_FRIENDLY.exec(trimmed);
  if (friendly) {
    const code = friendly[1].toUpperCase();
    return ALERT_CODE.test(code) ? code : null;
  }
  const legacy = ALERT_LEGACY.exec(trimmed);
  return legacy ? legacy[1] : null;
}

// ── Party / event RSVP ──────────────────────────────────────────────────────

export function rsvpPrefillText(eventName: string, token: string): string {
  return entryText(ENTRY_PHRASES.rsvp, eventName, 'your event', token);
}

const RSVP_FRIENDLY = /^hi!?\s+i['’]?d like to rsvp\b[^\r\n]{0,300}\(ref:\s*([A-Za-z0-9]{1,40})\)$/i;
const RSVP_LEGACY = /^rsvp\s+([a-f0-9]{24})$/i;

/** Returns the 24-hex invite token from an RSVP message, or null. */
export function parseRsvpPrefill(text: string): string | null {
  const trimmed = text.trim();
  const entry = classifyFriendlyEntry(trimmed);
  if (entry) return entry.kind === 'rsvp' ? entry.token : null;
  const match = RSVP_FRIENDLY.exec(trimmed) ?? RSVP_LEGACY.exec(trimmed);
  return match && RSVP_TOKEN.test(match[1]) ? match[1] : null;
}

// ── Native WhatsApp forms ───────────────────────────────────────────────────

export function nativeFormPrefillText(formTitle: string, token: string): string {
  return entryText(ENTRY_PHRASES.form, formTitle, 'your form', token);
}

const FORM_FRIENDLY = /^hi!?\s+i['’]?d like to fill in\b[^\r\n]{0,300}\(ref:\s*([A-Za-z0-9_-]{1,40})\)$/i;
const FORM_LEGACY = /^waaiio_form:([A-Za-z0-9_-]{8,20})$/;

/** Returns the public form token from a native-form entry message, or null. */
export function parseNativeFormEntry(text: string): string | null {
  const trimmed = text.trim();
  const entry = classifyFriendlyEntry(trimmed);
  if (entry) return entry.kind === 'form' ? entry.token : null;
  const match = FORM_FRIENDLY.exec(trimmed) ?? FORM_LEGACY.exec(trimmed);
  return match && FORM_TOKEN.test(match[1]) ? match[1] : null;
}
