import { NextResponse, type NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { blocksReminder } from '@/lib/customer-suspension';
import { logger } from '@/lib/logger';
import { proactiveRuleSender, type ProactiveSend } from '@/lib/bot/automation/proactive-sender';
import {
  CANCEL_REASON_KEY,
  SENDING_STEP_KEY,
  enrollmentPhone,
  processEnrollmentStep,
  type Enrollment,
  type SequenceStepOutcome,
} from '@/lib/bot/automation/sequence-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Due rows read per run (as the old edge function). */
const SEQUENCE_BATCH = 50;
/** Stop claiming new rows after this long, well inside maxDuration. */
const SEQUENCE_TIME_BUDGET_MS = 45_000;
/** A claimed row is not due again for this long: well over maxDuration, so two runs never hold it. */
const SEQUENCE_CLAIM_LEASE_MS = 10 * 60_000;
/** A suspended customer's step is held this long (#1103), as before. */
const SUSPENSION_HOLD_MS = 60 * 60_000;

type Row = Enrollment & { created_at?: string | null };

/**
 * Every 5 minutes: sends due sequence steps (#1396). Replaces the process-sequences
 * edge function, which always sent from Waaiio's shared number and ignored STOP.
 *
 * Each step goes out through the Rules sender (proactiveRuleSender): the shop's own
 * number when it has one, else its shared number, chosen by ChannelResolver; never
 * to a number that sent STOP; only inside the customer's 24-hour window; as a free
 * service reply (Owner, "Yes, free reply").
 *
 * Sending is at-most-once. A row is claimed with a conditional update that pushes
 * next_send_at out by a lease and marks the step in flight (context._sending_step).
 * If a run stops after the claim, the next run sees the marker and advances that
 * step without resending it.
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const started = Date.now();
  const service = createServiceClient();

  const { data: due, error: dueError } = await service
    .from('bot_sequence_enrollments')
    .select('id, sequence_id, business_id, customer_phone, current_step, next_send_at, status, context, created_at')
    .eq('status', 'active')
    .lte('next_send_at', new Date().toISOString())
    .order('next_send_at', { ascending: true })
    .limit(SEQUENCE_BATCH);
  if (dueError) {
    logger.error('[SEQUENCES] Due read failed', { error: dueError.message });
    return NextResponse.json({ error: 'due_read_failed' }, { status: 500 });
  }
  const rows = (due || []) as Row[];
  if (rows.length === 0) return NextResponse.json({ processed: 0 });

  // Sequence-ownership filter: which business owns each sequence.
  const sequenceIds = [...new Set(rows.map(r => r.sequence_id))];
  const { data: sequences, error: seqError } = await service
    .from('bot_sequences')
    .select('id, business_id')
    .in('id', sequenceIds);
  if (seqError) {
    logger.error('[SEQUENCES] Sequence read failed', { error: seqError.message });
    return NextResponse.json({ error: 'sequence_read_failed' }, { status: 500 });
  }
  const ownerOf = new Map((sequences || []).map(s => [s.id as string, s.business_id as string]));

  const senders = new Map<string, ProactiveSend>();
  const senderFor = (businessId: string) => {
    let sender = senders.get(businessId);
    if (!sender) {
      sender = proactiveRuleSender(service, businessId, { strictReads: true });
      senders.set(businessId, sender);
    }
    return sender;
  };

  const tally: Record<string, number> = {};
  const count = (k: string) => { tally[k] = (tally[k] || 0) + 1; };

  for (const row of rows) {
    if (Date.now() - started > SEQUENCE_TIME_BUDGET_MS) { count('not_reached'); continue; }
    try {
      const outcome = await processRow(service, row, ownerOf, senderFor);
      count(outcome);
    } catch (err) {
      count('error');
      logger.error('[SEQUENCES] Row failed', { enrollmentId: row.id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return NextResponse.json({ processed: rows.length, ...tally });
}

async function cancelRow(service: SupabaseClient, row: Row, reason: string): Promise<void> {
  const { error } = await service.from('bot_sequence_enrollments')
    .update({ status: 'cancelled', context: { ...withoutMarker(row.context), [CANCEL_REASON_KEY]: reason } })
    .eq('id', row.id)
    .eq('status', 'active');
  if (error) throw new Error(`cancel_failed:${error.message}`);
}

function withoutMarker(context: Record<string, unknown> | null): Record<string, unknown> {
  const { [SENDING_STEP_KEY]: _m, ...rest } = context || {};
  void _m;
  return rest;
}

async function processRow(
  service: SupabaseClient,
  row: Row,
  ownerOf: Map<string, string>,
  senderFor: (businessId: string) => ProactiveSend,
): Promise<SequenceStepOutcome | 'not_owned' | 'duplicate' | 'not_claimed' | 'held_suspended'> {
  // Sequence-ownership filter: a row whose sequence is not this business's sends nothing.
  if (ownerOf.get(row.sequence_id) !== row.business_id) {
    await cancelRow(service, row, 'sequence_not_owned');
    return 'not_owned';
  }

  // One customer in two phone forms (234… / +234…): keep the earliest-created row
  // (ties broken by id) and cancel the others, so each step goes out once.
  const digits = enrollmentPhone(row.customer_phone);
  const { data: twins, error: twinError } = await service.from('bot_sequence_enrollments')
    .select('id, created_at')
    .eq('sequence_id', row.sequence_id)
    .eq('business_id', row.business_id)
    .eq('status', 'active')
    .in('customer_phone', [digits, `+${digits}`]);
  if (twinError) throw new Error(`duplicate_read_failed:${twinError.message}`);
  if ((twins || []).length > 1) {
    const keeper = [...(twins as Array<{ id: string; created_at: string | null }>)].sort((a, b) => {
      const ta = a.created_at ? Date.parse(a.created_at) : 0;
      const tb = b.created_at ? Date.parse(b.created_at) : 0;
      return ta !== tb ? ta - tb : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })[0];
    if (keeper.id !== row.id) {
      await cancelRow(service, row, 'duplicate');
      return 'duplicate';
    }
  }

  // A marker for this very step means an earlier run may already have sent it.
  const possiblySent = (row.context || {})[SENDING_STEP_KEY] === row.current_step;

  // Claim: only the run whose conditional update returns the row goes on.
  const { data: claimedRows, error: claimError } = await service.from('bot_sequence_enrollments')
    .update({
      next_send_at: new Date(Date.now() + SEQUENCE_CLAIM_LEASE_MS).toISOString(),
      context: { ...(row.context || {}), [SENDING_STEP_KEY]: row.current_step },
    })
    .eq('id', row.id)
    .eq('status', 'active')
    .eq('next_send_at', row.next_send_at)
    .select('id, sequence_id, business_id, customer_phone, current_step, next_send_at, status, context');
  if (claimError) throw new Error(`claim_failed:${claimError.message}`);
  const claimed = (claimedRows as Enrollment[] | null)?.[0];
  if (!claimed) return 'not_claimed';

  // #1103: hold a suspended customer's step an hour without sending (fails closed).
  if (!possiblySent && await blocksReminder(service, digits)) {
    const { error } = await service.from('bot_sequence_enrollments')
      .update({ next_send_at: new Date(Date.now() + SUSPENSION_HOLD_MS).toISOString(), context: withoutMarker(claimed.context) })
      .eq('id', claimed.id)
      .eq('status', 'active');
    if (error) logger.error('[SEQUENCES] Suspension hold write failed', { enrollmentId: claimed.id, error: error.message });
    return 'held_suspended';
  }

  return processEnrollmentStep(service, claimed, senderFor(claimed.business_id), undefined, { possiblySent });
}
