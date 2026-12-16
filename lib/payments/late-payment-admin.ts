/**
 * Late payment part 4 (L4): the admin actions on a case (hand-close F32, review -> late
 * S6a, custody correction F36, acknowledge F38). Plain words for the refusals of the
 * M622 database functions, and a bounded retry for lock conflicts. Admin screens only.
 */
import { NextResponse } from 'next/server';
import { stepUpDbError } from '@/lib/admin-step-up-db';

/** Closing, reclassifying and correcting a case move its money path: admin only (F32). */
export const LATE_ADMIN_WRITE_ROLES = ['admin'] as const;
/** Acknowledge only marks a case seen: anyone who can see the list (admin, finance). */
export const LATE_ADMIN_ACK_ROLES = ['admin', 'finance'] as const;

const REFUSAL_WORDS: Record<string, string> = {
  invalid: 'Check the values and try again. A reason of 3 to 500 characters is needed.',
  evidence_required: "Enter the shop's refund reference and the refund date (not in the future).",
  not_found: 'Not found.',
  not_open: 'This case is no longer open. Reload the list.',
  no_action_only: 'This case can only be closed with "No action".',
  custody_unknown: 'Correct who holds the money first.',
  refund_active: 'A refund for this payment is active or done, or the payment counted as a sale.',
  not_allowed: 'This case cannot be changed to that kind.',
  payment_is_sale: 'This payment counted as a sale, so it cannot be moved.',
  already_known: 'Who holds the money is already known.',
};

/** Maps an M622 refusal; null when it is none of them (the caller answers 500). */
export function lateAdminDbError(message: string | undefined): NextResponse | null {
  const stepUp = stepUpDbError(message);
  if (stepUp) return stepUp;
  const refused = /late_(hand_close|reclassify|custody|ack)_refused: ([a-z_]+)/.exec(message ?? '');
  if (!refused) return null;
  const code = refused[2];
  const status = code === 'not_found' ? 404 : code === 'not_open' ? 409 : 400;
  return NextResponse.json({ error: REFUSAL_WORDS[code] ?? code, code: `late_${refused[1]}_${code}` }, { status });
}

type DbError = { code?: string; message?: string } | null;

/**
 * Run a database call, retrying a deadlock (40P01) or serialization failure (40001)
 * up to 3 times with a short random wait. Any other result is returned as it is.
 */
export async function withLockRetry<T extends { error: DbError }>(call: () => PromiseLike<T>, waits = [50, 150, 400]): Promise<T> {
  let result = await call();
  for (const wait of waits) {
    if (result.error?.code !== '40P01' && result.error?.code !== '40001') return result;
    await new Promise((r) => setTimeout(r, wait + Math.floor(Math.random() * wait)));
    result = await call();
  }
  return result;
}
