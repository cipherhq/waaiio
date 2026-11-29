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
  return `Hi! I'd like to RSVP to ${prefillName(eventName, 'your event')}. (Ref: ${token})`;
}

const RSVP_FRIENDLY = /^hi!?\s+i['’]?d like to rsvp\b[^\r\n]{0,300}\(ref:\s*([A-Za-z0-9]{1,40})\)$/i;
const RSVP_LEGACY = /^rsvp\s+([a-f0-9]{24})$/i;

/** Returns the 24-hex invite token from an RSVP message, or null. */
export function parseRsvpPrefill(text: string): string | null {
  const trimmed = text.trim();
  const match = RSVP_FRIENDLY.exec(trimmed) ?? RSVP_LEGACY.exec(trimmed);
  return match && RSVP_TOKEN.test(match[1]) ? match[1] : null;
}

// ── Native WhatsApp forms ───────────────────────────────────────────────────

export function nativeFormPrefillText(formTitle: string, token: string): string {
  return `Hi! I'd like to fill in ${prefillName(formTitle, 'your form')}. (Ref: ${token})`;
}

const FORM_FRIENDLY = /^hi!?\s+i['’]?d like to fill in\b[^\r\n]{0,300}\(ref:\s*([A-Za-z0-9_-]{1,40})\)$/i;
const FORM_LEGACY = /^waaiio_form:([A-Za-z0-9_-]{8,20})$/;

/** Returns the public form token from a native-form entry message, or null. */
export function parseNativeFormEntry(text: string): string | null {
  const trimmed = text.trim();
  const match = FORM_FRIENDLY.exec(trimmed) ?? FORM_LEGACY.exec(trimmed);
  return match && FORM_TOKEN.test(match[1]) ? match[1] : null;
}
