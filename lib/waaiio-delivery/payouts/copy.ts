/**
 * Rider pay messages on Waaiio's number (WD-F54, WD-F55, WD-F57). W-D67, W-D67a and W-D68 are the Owner-approved
 * requirement texts (r3.1 §6). The "MY PAY" statement lines are new wording, sent to the coordinator for the Owner's
 * OK with this PR (WD-F57 says what it shows, not its words).
 */
import { naira } from '@/lib/waaiio-delivery/bot-copy';

export const RIDER_MY_PAY = /^\s*my\s*pay\s*$/i;

export const PAYOUT_COPY = {
  // Approved (W-D67).
  sent: (o: { amountMinor: number; orderRef: string; bank: string; last4: string; reference: string }) =>
    `${naira(o.amountMinor)} for order ${o.orderRef} sent to ${o.bank} ••••${o.last4}. Ref ${o.reference}.`,
  // Approved (W-D67a).
  waiting: (o: { amountMinor: number; orderRef: string }) =>
    `Your ${naira(o.amountMinor)} for order ${o.orderRef} is being checked. We'll send it soon, and by 9am at the latest.`,
  // Approved (W-D68).
  failed: (o: { amountMinor: number }) =>
    `Your payout of ${naira(o.amountMinor)} didn't go through. We'll try again; check your bank details with 'MY PAY'.`,

  // ── New wording (sent to the coordinator) ──
  statementTitle: 'Your pay',
  today: 'Today',
  thisWeek: 'Earlier this week',
  nothing: 'No pay yet this week.',
  account: (bank: string, last4: string) => `Paid to: ${bank} ••••${last4}. Reply BANK to change it.`,
  accountOnHold: (bank: string, last4: string) => `New bank account ${bank} ••••${last4} starts after its 48-hour safety wait.`,
  noAccount: 'We have no bank account for you yet. Reply BANK to add one.',

  // ── New wording for payments made by hand (M631; sent to the coordinator for the Owner's OK) ──
  manualHeading: 'Bank transfers:',
  manualLine: (o: { amountMinor: number; reference: string; paidOn: string }) =>
    `• ${naira(o.amountMinor)} paid by bank transfer, Ref ${o.reference}, ${shortDate(o.paidOn)}.`,
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 'YYYY-MM-DD' (the date paid, as staff entered it) → '14 Dec'. No time zone is involved. */
export function shortDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return isoDate;
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}`;
}

/** M631: a confirmed, not reversed payment made by hand (svc_wdmp_statement), newest first, at most 5. */
export interface ManualPaymentRow { amount_minor: number; bank_reference: string; paid_on: string }

export interface StatementAccount { bank_name: string; last4: string; status: string; hold_until: string | null }

export interface StatementRow {
  amount_minor: number; kind: string; status: string; wait_reason: string | null; order_ref: string | null;
  earned_at: string; today: boolean; reference: string | null;
}

const STATUS_WORDS: Record<string, string> = {
  paid: 'sent',
  paid_manually: 'paid by bank transfer',
  sending: 'sending now',
  unknown: 'sending, checking with the bank',
  queued: 'sending soon',
  retry_wait: "didn't go through, trying again",
  failed_final: "didn't go through, the desk will call you",
  waiting_float: 'sending soon',
  waiting_cap: 'being checked',
  reversed: 'returned by the bank, being checked',
};
const WAIT_WORDS: Record<string, string> = {
  two_person: 'being checked',
  first_jobs: 'being checked (first jobs)',
  rider_daily_cap: 'being checked (daily limit)',
  adjustment: 'being checked (correction)',
  adjusted_down: 'being checked (correction)',
  reversed: 'returned by the bank, being checked',
  bank_hold: 'waiting for your new bank account (48 h hold)',
  no_account: 'waiting for your bank account',
  over_max: 'being checked',
  currency: 'being checked',
};

function line(r: StatementRow): string {
  const what = r.status === 'waiting_check' ? (WAIT_WORDS[r.wait_reason ?? ''] ?? 'being checked') : (STATUS_WORDS[r.status] ?? r.status);
  const ref = r.status === 'paid' && r.reference ? ` Ref ${r.reference}` : '';
  const kind = r.kind === 'cancel_trip' ? ' (cancelled trip)' : r.kind === 'adjustment' ? ' (correction)' : '';
  return `• ${naira(Number(r.amount_minor))} order ${r.order_ref ?? '-'}${kind}: ${what}.${ref}`;
}

/** WD-F57: today's and this week's pay, each transfer's status and reference, anything waiting and why. */
export function statementText(rows: StatementRow[], account: StatementAccount | null = null, manual: ManualPaymentRow[] = []): string {
  const bank = !account ? PAYOUT_COPY.noAccount
    : account.status === 'on_hold' ? PAYOUT_COPY.accountOnHold(account.bank_name, account.last4)
      : PAYOUT_COPY.account(account.bank_name, account.last4);
  const transfers = manual.length
    ? [PAYOUT_COPY.manualHeading, ...manual.map(x => PAYOUT_COPY.manualLine({ amountMinor: Number(x.amount_minor), reference: x.bank_reference, paidOn: x.paid_on }))]
    : [];
  if (!rows.length) return [PAYOUT_COPY.statementTitle, PAYOUT_COPY.nothing, bank, ...transfers].join('\n');
  const today = rows.filter(r => r.today), earlier = rows.filter(r => !r.today);
  // Bank transfers come before the week's lines, so a long week never cuts them off.
  const parts = [PAYOUT_COPY.statementTitle, bank, ...transfers];
  if (today.length) parts.push(`${PAYOUT_COPY.today}:`, ...today.map(line));
  if (earlier.length) parts.push(`${PAYOUT_COPY.thisWeek}:`, ...earlier.map(line));
  // WhatsApp text limit is 4,096 characters; a busy week is cut, newest first.
  const text = parts.join('\n');
  return text.length <= 3900 ? text : `${text.slice(0, 3890)}\n…`;
}
