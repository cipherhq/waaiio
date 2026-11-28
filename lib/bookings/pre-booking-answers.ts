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

// ── Website booking page (#1180 F14–F21, S11–S14) ──

/** Longest answer the website accepts for one question. */
export const PRE_BOOKING_ANSWER_MAX = 4096;
export const PRE_BOOKING_ANSWER_REQUIRED_ERROR = 'Please answer this question.';
export const PRE_BOOKING_ANSWER_TOO_LONG_ERROR = 'Please keep your answer to 4,096 characters or fewer.';

/** What the website page receives for each question: these four fields and nothing else (S11). */
export interface PublicPreBookingQuestion {
  id: string;
  question: string;
  required: boolean;
  applies_to: PreBookingType[] | null;
}

/** Projects stored questions to the public fields. A missing or bad value means no questions. */
export function publicPreBookingQuestions(raw: unknown): PublicPreBookingQuestion[] {
  return readPreBookingQuestions(raw).map(q => ({
    id: q.id,
    question: q.question,
    required: isRequiredPreBookingQuestion(q),
    applies_to: Array.isArray(q.applies_to) ? q.applies_to.filter(isPreBookingType) : null,
  }));
}

/**
 * Booking type of an item booked on the website (S12/S14): appointments, else
 * class services, else services. The page and the create route both call this.
 */
export function preBookingTypeForWebItem(item: { isAppointment: boolean; isClass: boolean }): PreBookingType {
  if (item.isAppointment) return 'appointment';
  if (item.isClass) return 'class_booking';
  return 'scheduling';
}

export type WebPreBookingCheck =
  | { ok: true; answers: Record<string, string> }
  | { ok: false; code: 'questions_changed' }
  | { ok: false; code: 'answer_required' | 'answer_too_long' | 'answer_invalid'; questionId: string };

/**
 * Server check of a website booking's answers (S12, F20).
 * R = the current questions that apply to this booking and are required.
 * - an id in R the page did not show as required → questions_changed (W1);
 * - otherwise every id in R needs a non-blank answer;
 * - answers are trimmed strings of at most 4,096 characters;
 * - keys that are not current applicable questions are ignored.
 * Returns the answers to save (applicable, non-blank), keyed by question id.
 */
export function checkWebPreBookingAnswers(
  rawQuestions: unknown,
  type: PreBookingType,
  answers: unknown,
  requiredShown: unknown,
): WebPreBookingCheck {
  const applicable = applicablePreBookingQuestions(rawQuestions, type);
  const shown = new Set(Array.isArray(requiredShown) ? requiredShown.filter((id): id is string => typeof id === 'string') : []);
  const required = applicable.filter(isRequiredPreBookingQuestion);
  if (required.some(q => !shown.has(q.id))) return { ok: false, code: 'questions_changed' };

  const given = answers && typeof answers === 'object' && !Array.isArray(answers) ? answers as Record<string, unknown> : {};
  const toSave: Record<string, string> = {};
  for (const q of applicable) {
    const value = Object.prototype.hasOwnProperty.call(given, q.id) ? given[q.id] : undefined;
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return { ok: false, code: 'answer_invalid', questionId: q.id };
    }
    const text = typeof value === 'string' ? value.trim() : '';
    if (text.length > PRE_BOOKING_ANSWER_MAX) return { ok: false, code: 'answer_too_long', questionId: q.id };
    if (!text) {
      if (isRequiredPreBookingQuestion(q)) return { ok: false, code: 'answer_required', questionId: q.id };
      continue;
    }
    toSave[q.id] = text;
  }
  return { ok: true, answers: toSave };
}
