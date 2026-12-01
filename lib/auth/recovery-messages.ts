/**
 * Wording for sign-in recovery (#1175 F16, F17). Browser-safe: no imports.
 *
 * W13–W17 are approved (Q7, Q15). Strings marked NEW are not yet approved W
 * strings: they are listed in the PR for the Owner and must be approved before
 * merge.
 */

const formatDate = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

/** W13 authenticator removed (email and WhatsApp). */
export const w13Removed = (d: Date) =>
  `Waaiio removed two-step sign-in from your account at your request on ${formatDate(d)}. If this wasn't you, contact Waaiio support now.`;

/** W14 pause cleared by an admin (email, and WhatsApp for no-email merchants). */
export const w14PauseCleared = (d: Date) =>
  `A Waaiio admin cleared the sign-in pause on your account on ${formatDate(d)}. If you didn't ask for this, reset your password and contact Waaiio support.`;

/** W16 identity check email. */
export const W16_SUBJECT = 'Confirm removing two-step sign-in';
export const W16_BODY =
  'Someone asked Waaiio to remove two-step sign-in from your account. If this was you, tap the button below to confirm. If not, ignore this email and contact Waaiio support.';
export const W16_BUTTON = 'Yes, remove it';

/** W17 "Lost your phone?" page. */
export const W17_TEXT =
  "Lost the phone with your authenticator app? Send a request and a Waaiio admin will help. We will send a code to the phone number saved for your business and a link to your email to confirm it's you. A replacement SIM on the same number still gets the code.";
export const W17_BUTTON = 'Send request';

// ── NEW (not yet approved; listed in the PR for the Owner) ──

export const NEW_W13_SUBJECT = 'Two-step sign-in removed';
export const NEW_W14_SUBJECT = 'Sign-in pause cleared';

export const NEW_LOST_PHONE_TITLE = 'Lost your phone?';
export const NEW_CODE_SENT = (last4: string) => `We sent a code on WhatsApp to your business phone ending ${last4}. Enter it below.`;
export const NEW_EMAIL_SENT = 'We also sent a link to your email. Open it and tap "Yes, remove it".';
export const NEW_NO_EMAIL = 'Your account has no email, so a Waaiio admin will call your business number to confirm it is you.';
export const NEW_CODE_LABEL = 'WhatsApp code';
export const NEW_CODE_BUTTON = 'Confirm code';
export const NEW_CODE_WRONG = 'That code is wrong or has expired. Please try again.';
export const NEW_CODE_CONFIRMED = 'Code confirmed.';
export const NEW_EMAIL_CONFIRMED_STATUS = 'Email confirmed.';
export const NEW_REQUEST_READY = 'Thank you. A Waaiio admin will remove two-step sign-in from your account and let you know.';
export const NEW_NO_AUTHENTICATOR = 'Your account does not have two-step sign-in turned on.';
export const NEW_NO_BUSINESS_PHONE = 'We could not find a WhatsApp number for your business. Please contact Waaiio support.';
export const NEW_SEND_FAILED = "We couldn't send the code. Please try again in a few minutes.";
export const NEW_CONFIRM_PAGE_TITLE = 'Confirm removing two-step sign-in';
export const NEW_CONFIRM_DONE = 'Thank you, your request is confirmed. A Waaiio admin will finish it and let you know.';
export const NEW_CONFIRM_INVALID = 'This link has expired or was already used.';
export const NEW_RESEND_BUTTON = 'Send a new code and link';
export const NEW_RESEND_BUTTON_NO_EMAIL = 'Send a new code';
export const NEW_ADMIN_ACCOUNT = 'This page is for business accounts. Waaiio staff, please contact the Waaiio team.';
export const NEW_SIGN_IN_FIRST = 'Please sign in first, then tap "Lost your phone?".';
