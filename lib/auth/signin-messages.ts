/**
 * Approved sign-in wording (#1175 Q7, W1, W2, W6, W9). Browser-safe: no imports.
 * [N] in W2 is the pause length, 15 minutes (lib/auth/signin-config.ts).
 */
export const W1_CHECK_FAILED = 'Please complete the security check and try again.';
export const W2_PAUSED = 'Too many attempts. Please wait 15 minutes and try again, or reset your password to get back in now.';
/** W6, revised by the Owner 2026-11-28 ("Say a few minutes"). */
export const W6_TOO_MANY = 'Too many attempts. Please wait a few minutes and try again.';
export const W9_CHECK_NOT_LOADED = "The security check didn't load. Check your connection and tap Try again.";
