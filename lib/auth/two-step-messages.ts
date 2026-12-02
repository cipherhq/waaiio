/**
 * Two-step sign-in wording (#1175 F11, F12, S21). Browser-safe: no imports.
 * W8, W10 and W12 are Owner-approved (Q7). NEW_* strings are new wording,
 * listed in the PR for Owner approval.
 */

/** W8 reminder (F12). */
export const W8_REMINDER = 'Protect your business: turn on two-step sign-in in Settings.';

/** W10 code step (F11); its link label is W10's "Lost your phone?". */
export const W10_CODE_STEP = 'Enter the 6-digit code from your authenticator app.';
export const W10_LOST_PHONE = 'Lost your phone?';

/** W12 rollout notice, email and WhatsApp (S21). [date] is the start date. */
export const w12RolloutNotice = (date: string) =>
  `From ${date}, Waaiio will ask for the code from your authenticator app when you sign in. Keep your authenticator phone handy. Lost it? Tap 'Lost your phone?' on the sign-in page.`;

/** WhatsApp utility template for W12 (§3.1 step 5), one body parameter: the date. */
export const ROLLOUT_NOTICE_TEMPLATE = 'waaiio_two_step_notice';

// ── New wording (Owner approval needed) ──
export const NEW_CODE_STEP_TITLE = 'Two-step sign-in';
export const NEW_CODE_STEP_LABEL = 'Authenticator code';
export const NEW_CODE_STEP_BUTTON = 'Continue';
/** Reused, already approved: slice 5a's code error and the sidebar's "Sign Out". */
export const CODE_STEP_WRONG = 'That code is wrong or has expired. Please try again.';
export const SIGN_OUT = 'Sign Out';
export const NEW_REMINDER_SETTINGS = 'Go to Settings';
export const NEW_REMINDER_DISMISS = 'Dismiss';
export const NEW_W12_SUBJECT = 'Two-step sign-in is coming to your Waaiio account';
/** D5: a phone-only account in route mode changes its password with a WhatsApp code. */
export const NEW_PHONE_ONLY_USE_CODE = 'Your account has no email, so please confirm with a WhatsApp code to change your password.';
/** Owner request 2026-11-28: buttons under the W2 pause message. */
export const NEW_PAUSE_RESET_BUTTON = 'Reset my password';
export const NEW_PAUSE_WHATSAPP_BUTTON = 'Sign in with a WhatsApp code';
