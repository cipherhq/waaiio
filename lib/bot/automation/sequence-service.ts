import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { isAmbiguousTransportError, WamidPersistenceError } from '@/lib/channels/attempt-recording';

interface SequenceStep {
  id: string;
  step_order: number;
  delay_minutes: number;
  message_type: 'text' | 'image' | 'template';
  message_content: string;
  image_url: string | null;
  condition: Record<string, unknown> | null;
}

export interface Enrollment {
  id: string;
  sequence_id: string;
  business_id: string;
  customer_phone: string;
  current_step: number;
  next_send_at: string;
  status: 'active' | 'completed' | 'cancelled';
  context: Record<string, unknown> | null;
}

/** #1396: internal enrollment state kept in `context`; never filled into a message. */
export const SENDING_STEP_KEY = '_sending_step';
export const SKIPPED_STEPS_KEY = '_skipped_steps';
export const CANCEL_REASON_KEY = '_cancel_reason';

export interface SkippedStep { step: number; at: string; reason: 'outside_service_window' | 'possibly_sent' }

/** #1396: the stored enrollment phone is digits only (the WhatsApp `from` form). */
export function enrollmentPhone(phone: string): string {
  return phone.replace(/\D/g, '');
}

/**
 * Enroll a customer into a sequence.
 * If already enrolled in the same sequence and active (in either phone form), skip.
 * #1396: the sequence must belong to this business (sequence-ownership filter), and
 * the phone is stored digits-only so `234…` and `+234…` are one customer.
 */
export async function enrollInSequence(
  supabase: SupabaseClient,
  businessId: string,
  sequenceId: string,
  customerPhone: string,
  context: Record<string, unknown> = {},
): Promise<void> {
  const digits = enrollmentPhone(customerPhone);
  if (!digits) throw new Error('sequence_enrollment_phone_missing');

  const { data: owned, error: ownedError } = await supabase
    .from('bot_sequences')
    .select('id')
    .eq('id', sequenceId)
    .eq('business_id', businessId)
    .maybeSingle();
  if (ownedError) throw new Error(`sequence_ownership_lookup_failed:${ownedError.message}`);
  if (!owned) throw new Error('sequence_not_owned');

  // Check for existing active enrollment, in either stored phone form
  const { data: existing, error: existingError } = await supabase
    .from('bot_sequence_enrollments')
    .select('id')
    .eq('sequence_id', sequenceId)
    .in('customer_phone', [digits, `+${digits}`])
    .eq('status', 'active')
    .limit(1);

  if (existingError) throw new Error(`sequence_enrollment_lookup_failed:${existingError.message}`);
  if (existing && existing.length > 0) return; // Already enrolled

  // Get the first step to calculate initial delay
  const { data: steps, error: stepsError } = await supabase
    .from('bot_sequence_steps')
    .select('delay_minutes')
    .eq('sequence_id', sequenceId)
    .order('step_order', { ascending: true })
    .limit(1);

  if (stepsError) throw new Error(`sequence_step_lookup_failed:${stepsError.message}`);
  const firstDelay = steps?.[0]?.delay_minutes || 0;
  const nextSendAt = new Date(Date.now() + firstDelay * 60 * 1000).toISOString();

  const { error: insertError } = await supabase.from('bot_sequence_enrollments').insert({
    sequence_id: sequenceId,
    business_id: businessId,
    customer_phone: digits,
    current_step: 0,
    next_send_at: nextSendAt,
    status: 'active',
    context,
  });
  // Concurrent identical enrollment is idempotent under migration 384's
  // partial unique index; every other DB failure must remain visible.
  if (insertError && insertError.code !== '23505') {
    throw new Error(`sequence_enrollment_insert_failed:${insertError.message}`);
  }

  logger.debug('[SEQUENCE] Enrolled', digits, 'in sequence', sequenceId);
}

/**
 * What processEnrollmentStep did with the due step (#1396):
 * - sent: the step went out and the enrollment advanced
 * - possibly_sent: it may have reached Meta (ambiguous send, or a marker left by an
 *   earlier run); treated as sent and advanced with no resend (at-most-once)
 * - skipped_window: the customer's 24-hour window was closed; skipped and advanced
 * - skipped_condition: the step's condition was not met; skipped and advanced
 * - opted_out: the customer sent STOP; the enrollment is cancelled
 * - completed: no steps, or past the last step
 * - retry: nothing was sent; the row is left for a later run
 */
export type SequenceStepOutcome =
  | 'sent' | 'possibly_sent' | 'skipped_window' | 'skipped_condition' | 'opted_out' | 'completed' | 'retry';

/** Sender refusals that prove nothing reached Meta, mapped to an outcome (anything else not ambiguous is a retry). */
const REFUSAL_OUTCOMES: Record<string, SequenceStepOutcome> = {
  customer_opted_out: 'opted_out',
  outside_service_window: 'skipped_window',
};

/**
 * May this failure have reached the customer? Then it is never resent (at-most-once):
 * - AmbiguousSendError: a timeout or reset after the request may have reached Meta;
 * - WamidPersistenceError: Meta accepted the message, only saving its id failed;
 * - an ambiguous transport error the sender could not wrap (no attempt row was created).
 */
function isAmbiguousSend(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AmbiguousSendError' || (err as { isAmbiguous?: unknown }).isAmbiguous === true
    || err instanceof WamidPersistenceError || err.name === 'WamidPersistenceError'
    || isAmbiguousTransportError(err);
}

/** The stored context without the in-flight marker. */
function settledContext(context: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const { [SENDING_STEP_KEY]: _marker, ...rest } = context || {};
  void _marker;
  return rest;
}

function withSkip(context: Record<string, unknown>, step: number, reason: SkippedStep['reason']): Record<string, unknown> {
  const prior = Array.isArray(context[SKIPPED_STEPS_KEY]) ? (context[SKIPPED_STEPS_KEY] as SkippedStep[]) : [];
  return { ...context, [SKIPPED_STEPS_KEY]: [...prior, { step, at: new Date().toISOString(), reason }] };
}

/** One enrollment row update, retried once; false when it could not be written. */
async function writeEnrollment(supabase: SupabaseClient, id: string, patch: Record<string, unknown>): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { error } = await supabase.from('bot_sequence_enrollments').update(patch).eq('id', id).eq('status', 'active');
    if (!error) return true;
    logger.error('[SEQUENCE] Enrollment update failed:', id, error.message);
  }
  return false;
}

/**
 * Process a single enrollment: send the current step's message and advance.
 * Called by the sequence cron (app/api/cron/process-sequences) on a row it has
 * claimed. `possiblySent` means an earlier run marked this step as in flight and
 * did not finish: the step is advanced without sending (at-most-once).
 */
export async function processEnrollmentStep(
  supabase: SupabaseClient,
  enrollment: Enrollment,
  sendMessage: (phone: string, text: string) => Promise<void>,
  sendImage?: (phone: string, imageUrl: string, caption: string) => Promise<void>,
  options: { possiblySent?: boolean } = {},
): Promise<SequenceStepOutcome> {
  const baseContext = settledContext(enrollment.context);
  const release = async (): Promise<SequenceStepOutcome> => {
    // Clear the in-flight marker only; next_send_at stays where the claim put it.
    await writeEnrollment(supabase, enrollment.id, { context: baseContext });
    return 'retry';
  };

  // Get all steps for this sequence
  const { data: steps, error: stepsError } = await supabase
    .from('bot_sequence_steps')
    .select('*')
    .eq('sequence_id', enrollment.sequence_id)
    .order('step_order', { ascending: true });

  // #1396: an unreadable step list is retried, never taken as "no steps".
  if (stepsError || !steps) {
    logger.error('[SEQUENCE] Step read failed:', enrollment.id, stepsError?.message);
    return release();
  }

  if (steps.length === 0) {
    await writeEnrollment(supabase, enrollment.id, { status: 'completed', context: baseContext });
    return 'completed';
  }

  const currentStep = steps[enrollment.current_step] as SequenceStep | undefined;
  if (!currentStep) {
    // Past the last step — mark completed
    await writeEnrollment(supabase, enrollment.id, { status: 'completed', context: baseContext });
    return 'completed';
  }

  if (options.possiblySent) {
    await advanceEnrollment(supabase, enrollment, steps, enrollment.current_step + 1,
      withSkip(baseContext, enrollment.current_step, 'possibly_sent'));
    return 'possibly_sent';
  }

  // Evaluate condition if present
  if (currentStep.condition) {
    const conditionMet = evaluateCondition(currentStep.condition, baseContext);
    if (!conditionMet) {
      // Skip this step, advance to next
      await advanceEnrollment(supabase, enrollment, steps, enrollment.current_step + 1, baseContext);
      return 'skipped_condition';
    }
  }

  // Fill template variables in message content
  const message = fillVariables(currentStep.message_content, baseContext);
  const phone = enrollment.customer_phone.replace(/^\+/, '');

  // Check conversation limit before sending
  const { checkConversationLimit, trackOutboundMessage } = await import('@/lib/bot/conversation-guard');
  const limit = await checkConversationLimit(supabase, enrollment.business_id);
  if (!limit.allowed) {
    logger.debug('[SEQUENCE] Conversation limit reached for business', enrollment.business_id, '— skipping');
    return release();
  }

  // Send message
  try {
    if (currentStep.message_type === 'image' && currentStep.image_url && sendImage) {
      await sendImage(phone, currentStep.image_url, message);
    } else {
      await sendMessage(phone, message);
    }
    // Track outbound
    trackOutboundMessage(supabase, enrollment.business_id).catch(err => logger.warn('[SEQUENCE] Failed to track outbound message:', err));
  } catch (err) {
    if (isAmbiguousSend(err)) {
      // It may have reached the customer: never resend it (at-most-once).
      await advanceEnrollment(supabase, enrollment, steps, enrollment.current_step + 1,
        withSkip(baseContext, enrollment.current_step, 'possibly_sent'));
      return 'possibly_sent';
    }
    const refusal = err instanceof Error ? REFUSAL_OUTCOMES[err.message] : undefined;
    if (refusal === 'opted_out') {
      await writeEnrollment(supabase, enrollment.id, {
        status: 'cancelled', context: { ...baseContext, [CANCEL_REASON_KEY]: 'opted_out' },
      });
      return 'opted_out';
    }
    if (refusal === 'skipped_window') {
      // Owner #1396 Q2 "Skip it, show it": skip, advance, and record it for the Sequences page.
      await advanceEnrollment(supabase, enrollment, steps, enrollment.current_step + 1,
        withSkip(baseContext, enrollment.current_step, 'outside_service_window'));
      return 'skipped_window';
    }
    logger.error('[SEQUENCE] Failed to send message:', err instanceof Error ? err.message : err);
    // Don't advance — will retry on a later run
    return release();
  }

  // Advance to next step
  await advanceEnrollment(supabase, enrollment, steps, enrollment.current_step + 1, baseContext);
  return 'sent';
}

/**
 * Move to the next step (or complete) and write the settled context, which drops
 * the in-flight marker. If the write fails even after a retry, the marker stays,
 * so the next run advances this step without resending it.
 */
async function advanceEnrollment(
  supabase: SupabaseClient,
  enrollment: Enrollment,
  steps: SequenceStep[],
  nextStepIndex: number,
  context: Record<string, unknown>,
): Promise<void> {
  if (nextStepIndex >= steps.length) {
    // Sequence complete
    await writeEnrollment(supabase, enrollment.id, { status: 'completed', current_step: nextStepIndex, context });
    return;
  }

  const nextStep = steps[nextStepIndex];
  const nextSendAt = new Date(Date.now() + (nextStep.delay_minutes || 0) * 60 * 1000).toISOString();

  await writeEnrollment(supabase, enrollment.id, {
    current_step: nextStepIndex,
    next_send_at: nextSendAt,
    context,
  });
}

function evaluateCondition(
  condition: Record<string, unknown>,
  context: Record<string, unknown>,
): boolean {
  const field = condition.field as string;
  const op = condition.op as string;
  const value = condition.value;
  const actual = context[field];

  if (actual === undefined || actual === null) return false;

  switch (op) {
    case 'eq': return String(actual) === String(value);
    case 'neq': return String(actual) !== String(value);
    case 'gt': return Number(actual) > Number(value);
    case 'gte': return Number(actual) >= Number(value);
    case 'lt': return Number(actual) < Number(value);
    case 'lte': return Number(actual) <= Number(value);
    case 'contains': return String(actual).toLowerCase().includes(String(value).toLowerCase());
    default: return true;
  }
}

function fillVariables(template: string, vars: Record<string, unknown>): string {
  let result = template;
  for (const [key, value] of Object.entries(vars)) {
    // #1396: internal enrollment state (_skipped_steps, _sending_step, …) never reaches a message.
    if (key.startsWith('_')) continue;
    result = result.replace(new RegExp(`\\{${key}\\}`, 'g'), String(value ?? ''));
  }
  return result;
}

/**
 * Find and enroll customers into matching sequences for a trigger event.
 * Called from post-completion and other event hooks.
 */
export async function triggerSequences(
  supabase: SupabaseClient,
  businessId: string,
  triggerEvent: string,
  customerPhone: string,
  context: Record<string, unknown> = {},
): Promise<void> {
  const { data: sequences, error: sequencesError } = await supabase
    .from('bot_sequences')
    .select('id')
    .eq('business_id', businessId)
    .eq('trigger_event', triggerEvent)
    .eq('is_active', true);

  if (sequencesError) throw new Error(`sequence_discovery_failed:${sequencesError.message}`);
  if (!sequences || sequences.length === 0) return;

  for (const seq of sequences) {
    await enrollInSequence(supabase, businessId, seq.id, customerPhone, context);
  }
}
