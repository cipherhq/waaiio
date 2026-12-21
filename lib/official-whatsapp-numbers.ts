/**
 * Waaiio's own shared WhatsApp numbers (Owner-approved list).
 * Single source of truth for the public /official-numbers page.
 * Ghana is not active, so it is deliberately absent.
 */
export const OFFICIAL_WHATSAPP_NUMBERS = [
  { flag: '\u{1F1F3}\u{1F1EC}', country: 'Nigeria', display: '+234 814 726 8098', role: 'Default for new shared-number shops' },
  { flag: '\u{1F1F3}\u{1F1EC}', country: 'Nigeria', display: '+234 903 756 4008', role: 'Existing shops and fallback' },
  { flag: '\u{1F1EC}\u{1F1E7}', country: 'United Kingdom', display: '+44 7476 950664' },
  { flag: '\u{1F1FA}\u{1F1F8}', country: 'United States', display: '+1 202-922-6251' },
  { flag: '\u{1F1E8}\u{1F1E6}', country: 'Canada', display: '+1 639-739-1803' },
] as const;

/**
 * Waaiio team support-chat lines (Owner-provided 2026-11-06). Shown on
 * /official-numbers as text and on /contact as wa.me chat links (digits only).
 */
export const WAAIIO_TEAM_WHATSAPP_LINES = [
  { flag: '\u{1F1FA}\u{1F1F8}', country: 'United States', display: '+1 571 274 6425', digits: '15712746425' },
  { flag: '\u{1F1F3}\u{1F1EC}', country: 'Nigeria', display: '+234 906 627 0361', digits: '2349066270361' },
] as const;
