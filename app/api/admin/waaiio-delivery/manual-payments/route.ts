/**
 * Waaiio Delivery: rider payments made by hand (a bank transfer outside Waaiio), recorded afterwards (M631;
 * Owner 2026-12-15). Waaiio sends no money here.
 *
 *   GET                       payments and reversals waiting for confirmation, for every rider
 *   GET ?riderId=<id>         one rider: each earning with what is still unpaid, and the rider's manual payments
 *   POST { action: 'record', riderId, earningIds, amountMinor, bankReference, paidOn, note?, overReason?, stepUpId }
 *         covers the ticked earnings in full; less is refused; more only with overReason (Owner Q1 = B)
 *   POST { action: 'confirm' | 'cancel', paymentId, note (cancel: required), stepUpId }
 *         confirm: a different staff member from the one who recorded it; cancel: anyone, before it is confirmed
 *   POST { action: 'reverse', paymentId, note, stepUpId }   records a reversal of a confirmed payment (then confirmed
 *         by a different staff member, like a payment)
 * Admin and finance only (the M624 money split). Every POST needs a fresh step-up ('delivery_desk_action',
 * lib/waaiio-delivery/payouts/manual-step-up.ts) and is checked and audited inside private.wdmp_*.
 */
import type { NextRequest } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import type { PlatformAdminRole } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminPreflight, adminResponder, readJsonObject, UUID_RE } from '@/lib/admin-route';
import { stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { trimSpaces } from '@/lib/waaiio-delivery/step-up-params';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';
const METHODS = 'GET, POST, OPTIONS';
const MONEY: PlatformAdminRole[] = ['admin', 'finance'];
const REF_RE = /^[A-Za-z0-9/_.:-]{4,80}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** YYYY-MM-DD that is a real calendar day (2026-02-30 is not): the date read back must be the same text. */
function isRealDate(v: string): boolean {
  if (!DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
const PAYMENT_COLUMNS = 'id, rider_id, kind, reverses_payment_id, amount_minor, currency, bank_reference, paid_on, note, status, '
  + 'recorded_by, recorded_at, decided_by, decided_at, decide_note, over_minor, over_reason';

export async function OPTIONS(request: NextRequest) {
  return adminPreflight(request, METHODS);
}

type Person = { id: string; first_name: string | null; last_name: string | null; email: string | null };
const personName = (p: Person | undefined) => {
  if (!p) return null;
  const name = [p.first_name, p.last_name].filter(Boolean).join(' ').trim();
  return name || p.email || null;
};

export async function GET(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const admin = await requirePlatformAdmin(request, { requiredRole: MONEY });
  if (!admin) return reply({ error: 'Unauthorized' }, 403);
  const db = createServiceClient();
  const riderId = request.nextUrl.searchParams.get('riderId');
  if (riderId !== null && !UUID_RE.test(riderId)) return reply({ error: 'Invalid request' }, 400);

  let earnings: unknown[] = [];
  let payments: Array<Record<string, unknown>>;
  if (riderId) {
    const { data, error } = await db.rpc('svc_wdmp_rider', { p_rider_id: riderId });
    if (error) return fail(reply, error);
    const view = (data ?? { earnings: [], payments: [] }) as { earnings: unknown[]; payments: Array<Record<string, unknown>> };
    earnings = view.earnings;
    payments = view.payments;
  } else {
    const { data, error } = await db.from('rider_manual_payments').select(PAYMENT_COLUMNS).eq('status', 'awaiting_confirmation')
      .order('recorded_at').limit(200);
    if (error) return fail(reply, error);
    payments = (data ?? []) as unknown as Array<Record<string, unknown>>;
  }
  // Who recorded and who decided, by name; and each rider's name for the waiting list.
  const people = [...new Set(payments.flatMap(p => [p.recorded_by, p.decided_by]).filter((x): x is string => typeof x === 'string'))];
  const riders = [...new Set(payments.map(p => p.rider_id).filter((x): x is string => typeof x === 'string'))];
  const [profiles, names] = await Promise.all([
    people.length ? db.from('profiles').select('id, first_name, last_name, email').in('id', people) : Promise.resolve({ data: [], error: null }),
    riders.length ? db.from('rider_applications').select('rider_id, full_name').in('rider_id', riders).eq('status', 'approved')
      : Promise.resolve({ data: [], error: null }),
  ]);
  const failed = [profiles, names].find(r => r.error);
  if (failed) return fail(reply, failed.error);
  const personOf = new Map(((profiles.data ?? []) as Person[]).map(p => [p.id, p]));
  const riderName = new Map(((names.data ?? []) as Array<{ rider_id: string; full_name: string | null }>).map(n => [n.rider_id, n.full_name]));
  return reply({
    you: admin.userId,
    earnings,
    payments: payments.map(p => ({
      ...p,
      recorded_by_name: personName(personOf.get(p.recorded_by as string)),
      decided_by_name: personName(personOf.get(p.decided_by as string)),
      rider_name: riderName.get(p.rider_id as string) ?? null,
    })),
  });
}

function fail(reply: ReturnType<typeof adminResponder>, error: unknown) {
  logger.withContext({ op: 'waaiio_delivery.manual_payments.list', ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] Manual payments read failed');
  return reply({ error: 'Rider payments could not be loaded.' }, 500);
}

export async function POST(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const body = await readJsonObject(request);
  const action = typeof body?.action === 'string' ? body.action : '';
  if (!body || !['record', 'confirm', 'cancel', 'reverse'].includes(action)) return reply({ error: 'Invalid request' }, 400);
  const note = trimSpaces(typeof body.note === 'string' ? body.note : '');
  const noteRequired = action === 'cancel' || action === 'reverse';
  if ((noteRequired || note !== '') && (note.length < 3 || note.length > 300)) return reply({ error: 'Invalid request', code: 'note_required' }, 400);

  let args: Record<string, unknown>;
  let fn: string;
  if (action === 'record') {
    const amount = Number(body.amountMinor);
    const ref = trimSpaces(typeof body.bankReference === 'string' ? body.bankReference : '');
    const paidOn = typeof body.paidOn === 'string' ? body.paidOn : '';
    const ids = Array.isArray(body.earningIds) ? body.earningIds : null;
    const overReason = trimSpaces(typeof body.overReason === 'string' ? body.overReason : '');
    if (overReason.length > 300 || (overReason !== '' && overReason.length < 3)) return reply({ error: 'Invalid request', code: 'over_reason_required' }, 400);
    if (typeof body.riderId !== 'string' || !UUID_RE.test(body.riderId) || !Number.isSafeInteger(amount) || amount <= 0
      || !REF_RE.test(ref) || !isRealDate(paidOn) || !ids || ids.length === 0 || ids.length > 200
      || !ids.every((x: unknown) => typeof x === 'string' && UUID_RE.test(x)) || new Set(ids).size !== ids.length) {
      return reply({ error: 'Invalid request' }, 400);
    }
    fn = 'svc_wdmp_record';
    args = { p_rider_id: body.riderId, p_earning_ids: ids, p_amount_minor: amount, p_bank_reference: ref, p_paid_on: paidOn, p_note: note, p_over_reason: overReason };
  } else {
    if (typeof body.paymentId !== 'string' || !UUID_RE.test(body.paymentId)) return reply({ error: 'Invalid request' }, 400);
    if (action === 'reverse') {
      fn = 'svc_wdmp_reverse';
      args = { p_payment_id: body.paymentId, p_note: note };
    } else {
      fn = 'svc_wdmp_decide';
      args = { p_payment_id: body.paymentId, p_action: action, p_note: note };
    }
  }

  const admin = await requirePlatformAdmin(request, { requiredRole: MONEY });
  if (!admin) return reply({ error: 'Unauthorized' }, 403);
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;
  const db = createServiceClient();
  const { data, error } = await db.rpc(fn, { p_admin_id: admin.userId, p_session_id: admin.sessionId ?? null, p_step_up_id: body.stepUpId, ...args });
  if (error) {
    const stepUp = stepUpDbError(error.message);
    if (stepUp) return stepUp;
    logger.withContext({ op: 'waaiio_delivery.manual_payments.write', action, ...safeLogErrorContext(error) })
      .error('[WAAIIO-DELIVERY] Manual payment action failed');
    return reply({ error: 'The payment was not saved. Please try again.' }, 500);
  }
  const result = data as { ok?: boolean; reason?: string } | null;
  if (!result?.ok) return reply({ error: result?.reason ?? 'refused', code: result?.reason ?? 'refused', detail: result ?? null }, 409);
  return reply({ success: true, result });
}
