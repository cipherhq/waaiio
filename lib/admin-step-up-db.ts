/**
 * Step-up grants consumed inside a database decision function (M572/M573:
 * private.consume_admin_step_up). The route only checks that a grant id and
 * the admin's session are present; the function matches admin, session,
 * action, target and the canonical parameter hash, and consumes the grant in
 * the same transaction as the decision (refund fix PR 5).
 */
import { NextResponse } from 'next/server';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 403 when the grant id or the admin session is missing; null when the call may go ahead. */
export function stepUpPresent(stepUpId: unknown, sessionId: string | undefined): NextResponse | null {
  if (typeof stepUpId !== 'string' || !UUID.test(stepUpId) || !sessionId) {
    return NextResponse.json({ error: 'Step-up authorization required', code: 'step_up_required' }, { status: 403 });
  }
  return null;
}

/** Maps the database's step-up refusals; null when the error is something else. */
export function stepUpDbError(message: string | undefined): NextResponse | null {
  const m = message ?? '';
  if (m.includes('step_up_stale')) {
    return NextResponse.json({ error: 'Step-up authorization expired. Please confirm again.', code: 'step_up_stale' }, { status: 403 });
  }
  if (m.includes('step_up_invalid') || m.includes('step_up_consumed')) {
    return NextResponse.json({ error: 'Step-up authorization required', code: 'step_up_required' }, { status: 403 });
  }
  return null;
}

/** Spaces-only trim, the same as SQL btrim(text), so the hashed text matches the database's. */
export function btrimSpaces(value: string): string {
  return value.replace(/^ +| +$/g, '');
}
