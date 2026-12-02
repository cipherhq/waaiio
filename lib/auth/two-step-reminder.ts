/**
 * W8 reminder (#1175 F12; D4 A). Browser-safe: no imports.
 * The dismissal lives in user_metadata, which the user can change, so it is a
 * UI preference only and is never read for authorization
 * (lib/__tests__/mfa-reminder-ui.test.tsx checks every reader).
 */
export const TWO_STEP_REMINDER_DISMISSED_KEY = 'two_step_reminder_dismissed';

/** Server side: whether to show W8 for this signed-in user. */
export function shouldShowTwoStepReminder(user: {
  factors?: { factor_type: string; status: string }[] | null;
  user_metadata?: Record<string, unknown> | null;
}): boolean {
  const enrolled = !!user.factors?.some(f => f.factor_type === 'totp' && f.status === 'verified');
  return !enrolled && user.user_metadata?.[TWO_STEP_REMINDER_DISMISSED_KEY] !== true;
}
