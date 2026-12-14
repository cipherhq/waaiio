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
};

export interface StatementAccount { bank_name: string; last4: string; status: string; hold_until: string | null }

export interface StatementRow {
  amount_minor: number; kind: string; status: string; wait_reason: string | null; order_ref: string | null;
  earned_at: string; today: boolean; reference: string | null;
}

const STATUS_WORDS: Record<string, string> = {
  paid: 'sent',
  sending: 'sending now',
  unknown: 'sending, checking with the bank',
  queued: 'sending soon',
  retry_wait: "didn't go through, trying again",
  failed_final: "didn't go through, the desk will call you",
  waiting_float: 'sending soon',
  waiting_cap: 'sending after midnight',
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
export function statementText(rows: StatementRow[], account: StatementAccount | null = null): string {
  const bank = !account ? PAYOUT_COPY.noAccount
    : account.status === 'on_hold' ? PAYOUT_COPY.accountOnHold(account.bank_name, account.last4)
      : PAYOUT_COPY.account(account.bank_name, account.last4);
  if (!rows.length) return `${PAYOUT_COPY.statementTitle}\n${PAYOUT_COPY.nothing}\n${bank}`;
  const today = rows.filter(r => r.today), earlier = rows.filter(r => !r.today);
  const parts = [PAYOUT_COPY.statementTitle, bank];
  if (today.length) parts.push(`${PAYOUT_COPY.today}:`, ...today.map(line));
  if (earlier.length) parts.push(`${PAYOUT_COPY.thisWeek}:`, ...earlier.map(line));
  // WhatsApp text limit is 4,096 characters; a busy week is cut, newest first.
  const text = parts.join('\n');
  return text.length <= 3900 ? text : `${text.slice(0, 3890)}\n…`;
}
