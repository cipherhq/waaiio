/**
 * Put in the <head> of Waaiio's own platform emails by wrap() with no business name
 * (lib/email/templates.ts). sendEmail (lib/email/client.ts) gives support@ as Reply-To only to
 * mail carrying it: every other email (a shop's, raw HTML) keeps no Reply-To (Owner Q6, 2026-12-10).
 * Own module so tests that mock the email client still get the real value in templates.
 */
export const PLATFORM_EMAIL_MARKER = '<meta name="x-sender-kind" content="platform">';
