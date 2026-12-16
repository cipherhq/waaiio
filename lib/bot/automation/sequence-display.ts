/**
 * Sequences page display of enrollment state (#1396, Owner-approved wording).
 * Pure helpers over the enrollment's `context`, so the page renders plain text only.
 */

/** Owner-approved line shown above the Enrollments table when any step was skipped. */
export const SKIPPED_EXPLANATION =
  "Some messages were skipped because the customer hadn't messaged you in the last 24 hours. WhatsApp only lets these free messages reach a customer within 24 hours of their last message to you.";

/** Owner-approved badge for an enrollment the customer stopped by replying STOP. */
export const STOPPED_BY_STOP_LABEL = 'Stopped — replied STOP';

/** How many steps were skipped for this enrollment (window closed or possibly sent). */
export function skippedStepCount(context: Record<string, unknown> | null | undefined): number {
  const skipped = context?._skipped_steps;
  return Array.isArray(skipped) ? skipped.length : 0;
}

/** Cell text for the Skipped column: "{n} skipped", or "—" when nothing was skipped. */
export function skippedCellText(context: Record<string, unknown> | null | undefined): string {
  const n = skippedStepCount(context);
  return n > 0 ? `${n} skipped` : '—';
}

/** Status badge text: the STOP reason in place of the raw "cancelled"; every other status as stored. */
export function enrollmentStatusLabel(status: string, context: Record<string, unknown> | null | undefined): string {
  return status === 'cancelled' && context?._cancel_reason === 'opted_out' ? STOPPED_BY_STOP_LABEL : status;
}
