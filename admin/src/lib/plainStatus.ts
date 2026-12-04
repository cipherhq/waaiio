/**
 * Status tags in plain words (admin redesign F12; Owner Q1 "Approve all
 * (Recommended)", 2026-12-04). Exactly the approved list; a status not listed
 * is shown as before (underscores as spaces).
 */
export type StatusKind = 'payment' | 'booking' | 'stay' | 'order' | 'account' | 'payout';

const BOOKING: Record<string, string> = {
  pending: 'Waiting to confirm',
  confirmed: 'Confirmed',
  in_progress: 'In progress',
  completed: 'Done',
  no_show: "Didn't show up",
  cancelled: 'Cancelled',
};

export const PLAIN_STATUS: Record<StatusKind, Record<string, string>> = {
  payment: { success: 'Paid', pending: 'Waiting for payment', failed: 'Failed', refunded: 'Refunded' },
  booking: BOOKING,
  stay: { ...BOOKING, seated: 'Seated', checked_in: 'Checked in', checked_out: 'Checked out' },
  order: {
    draft: 'Draft', pending: 'New', paid_pending_approval: 'Paid, waiting for approval', confirmed: 'Confirmed',
    processing: 'Being prepared', ready: 'Ready', shipped: 'Sent', delivered: 'Delivered', cancelled: 'Cancelled',
  },
  account: { active: 'Active', pending: 'Waiting for approval', suspended: 'Suspended' },
  payout: {
    pending: 'Waiting', held: 'On hold', review_required: 'Needs review', approved: 'Approved, not yet paid',
    processing: 'Being paid', paid: 'Paid', rejected: 'Rejected', failed: 'Failed',
  },
};

export function plainStatus(kind: StatusKind, status: string | null | undefined): string {
  const s = status || 'unknown';
  const listed = PLAIN_STATUS[kind][s];
  if (listed) return listed;
  // Not on the list: as before — underscores as spaces, first letter capital
  // (the badge used to capitalise it with CSS).
  const text = s.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}
