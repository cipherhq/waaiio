/**
 * Pre-booking answers: the customer's replies to the business's own
 * "pre-booking questions" (Settings → Business), saved by the bot in
 * bookings.metadata.custom_answers keyed by question id.
 *
 * Shared by the dashboard booking details, the CSV export and the owner's
 * new-booking notification so every place labels them the same way.
 */

export interface PreBookingQuestion {
  id: string;
  question: string;
  required?: boolean;
  /**
   * The booking types this question is asked for (#1180). Missing or null
   * means every type, including types the business turns on later.
   */
  applies_to?: PreBookingType[] | null;
}

/**
 * Booking types a pre-booking question can be limited to (#1180), in the order
 * Settings lists them. Values are the capability ids the business enables.
 */
export const PRE_BOOKING_TYPES = ['scheduling', 'class_booking', 'appointment', 'table_reservation'] as const;
export type PreBookingType = typeof PRE_BOOKING_TYPES[number];

/** Names Settings shows when the business has not renamed the menu option. */
export const PRE_BOOKING_TYPE_LABELS: Record<PreBookingType, string> = {
  scheduling: 'Services',
  class_booking: 'Classes',
  appointment: 'Appointments',
  table_reservation: 'Tables & Sections',
};

export function isPreBookingType(value: unknown): value is PreBookingType {
  return typeof value === 'string' && (PRE_BOOKING_TYPES as readonly string[]).includes(value);
}

/** A question is required unless it was explicitly saved as optional. */
export function isRequiredPreBookingQuestion(q: Pick<PreBookingQuestion, 'required'>): boolean {
  return q.required !== false;
}

/** The well-formed questions in businesses.metadata.pre_booking_questions, in order. */
export function readPreBookingQuestions(raw: unknown): PreBookingQuestion[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Array<Partial<PreBookingQuestion> | null>).filter(
    (q): q is PreBookingQuestion => !!q && typeof q === 'object' && typeof q.id === 'string' && !!q.id && typeof q.question === 'string',
  );
}

/** Whether a question is asked for a booking of this type. Missing/null applies_to means all types. */
export function preBookingQuestionApplies(q: Pick<PreBookingQuestion, 'applies_to'>, type: PreBookingType): boolean {
  if (!Array.isArray(q.applies_to)) return true;
  return q.applies_to.includes(type);
}

/**
 * The questions asked for a booking of this type, in their configured order.
 * The one rule the dashboard, the WhatsApp bot and the website booking page share.
 */
export function applicablePreBookingQuestions(raw: unknown, type: PreBookingType): PreBookingQuestion[] {
  return readPreBookingQuestions(raw).filter(q => preBookingQuestionApplies(q, type));
}

/**
 * Booking type of a booking being made in the bot, from the session flags
 * (#1180 S6): table → appointment → class → services. A reschedule uses the
 * type read from the booking row when it started (`_pbq_booking_type`).
 */
export function preBookingTypeFromSession(d: Record<string, unknown>): PreBookingType {
  if (d._reschedule_booking_id && isPreBookingType(d._pbq_booking_type)) return d._pbq_booking_type;
  if (d._is_table_reservation === true) return 'table_reservation';
  if (d._is_appointment === true) return 'appointment';
  if (d._service_is_class === true) return 'class_booking';
  return 'scheduling';
}

/**
 * Booking type of an existing booking row (#1180 S6, reschedule). Tables are
 * never rescheduled by customers, so they are not handled here. A booking whose
 * appointment was deleted (appointment_id set to null) counts as a service.
 */
export function preBookingTypeFromBooking(row: {
  appointment_id?: string | null;
  class_session_id?: string | null;
  is_class?: boolean | null;
}): PreBookingType {
  if (row.appointment_id) return 'appointment';
  if (row.class_session_id || row.is_class === true) return 'class_booking';
  return 'scheduling';
}

export interface PreBookingAnswerLine {
  label: string;
  answer: string;
}

/** Label for an answer whose question the business has since deleted. */
export const REMOVED_QUESTION_LABEL = 'Earlier question';

/**
 * Turns saved answers into "Question: Answer" lines.
 * Labels come from the business's current questions, matched by id; answers
 * to deleted questions keep a neutral label instead of being dropped.
 * Current questions come first in their configured order.
 */
export function preBookingAnswerLines(answers: unknown, questions: unknown): PreBookingAnswerLine[] {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return [];
  const saved = answers as Record<string, unknown>;
  const qs = Array.isArray(questions)
    ? (questions as Array<Partial<PreBookingQuestion> | null>).filter(
        (q): q is PreBookingQuestion => !!q && typeof q.id === 'string' && typeof q.question === 'string',
      )
    : [];

  const lines: PreBookingAnswerLine[] = [];
  const used = new Set<string>();
  const add = (id: string, label: string) => {
    const value = saved[id];
    if (typeof value !== 'string' || !value.trim()) return;
    used.add(id);
    lines.push({ label, answer: value.trim() });
  };

  for (const q of qs) add(q.id, q.question.trim() || REMOVED_QUESTION_LABEL);
  for (const id of Object.keys(saved)) {
    if (!used.has(id)) add(id, REMOVED_QUESTION_LABEL);
  }
  return lines;
}

/** Reads custom_answers out of a booking's metadata (null-safe). */
export function bookingCustomAnswers(metadata: unknown): unknown {
  if (!metadata || typeof metadata !== 'object') return undefined;
  return (metadata as Record<string, unknown>).custom_answers;
}

/** One-line form for the CSV export: "Q: A; Q2: A2". */
export function preBookingAnswersText(lines: PreBookingAnswerLine[]): string {
  return lines.map(l => `${l.label}: ${l.answer}`).join('; ');
}
