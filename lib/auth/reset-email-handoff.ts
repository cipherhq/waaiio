/**
 * Session-storage key that carries the email from the sign-in pause message
 * (W2) to the reset page, so it never appears in the URL. Read once, then
 * removed. Browser-safe: no imports.
 */
export const RESET_EMAIL_HANDOFF_KEY = 'waaiio:reset-email';
