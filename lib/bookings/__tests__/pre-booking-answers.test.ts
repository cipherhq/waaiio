import { describe, it, expect } from 'vitest';
import { preBookingAnswerLines, preBookingAnswersText, bookingCustomAnswers, REMOVED_QUESTION_LABEL } from '../pre-booking-answers';

const questions = [
  { id: 'q1', question: 'Any dietary needs or allergies?', required: false },
  { id: 'q2', question: 'What is the occasion?', required: true },
];

describe('preBookingAnswerLines', () => {
  it('labels answers by current question id, in question order, and keeps deleted-question answers', () => {
    expect(preBookingAnswerLines({ q_old: 'Window seat', q2: 'Birthday', q1: 'No nuts' }, questions)).toEqual([
      { label: 'Any dietary needs or allergies?', answer: 'No nuts' },
      { label: 'What is the occasion?', answer: 'Birthday' },
      { label: REMOVED_QUESTION_LABEL, answer: 'Window seat' },
    ]);
  });

  it('ignores empty or non-text answers and bad input', () => {
    expect(preBookingAnswerLines({ q1: '  ', q2: 5 }, questions)).toEqual([]);
    expect(preBookingAnswerLines(null, questions)).toEqual([]);
    expect(preBookingAnswerLines(['x'], questions)).toEqual([]);
    expect(preBookingAnswerLines({ q1: 'Yes' }, 'not-an-array')).toEqual([{ label: REMOVED_QUESTION_LABEL, answer: 'Yes' }]);
  });

  it('reads custom_answers from booking metadata and joins lines for CSV', () => {
    const lines = preBookingAnswerLines(bookingCustomAnswers({ duration_minutes: 60, custom_answers: { q1: 'Vegan' } }), questions);
    expect(preBookingAnswersText(lines)).toBe('Any dietary needs or allergies?: Vegan');
    expect(bookingCustomAnswers(null)).toBeUndefined();
  });
});

// #1180: per-booking-type questions. One shared rule for Settings, the bot and the website.
import {
  applicablePreBookingQuestions,
  preBookingQuestionApplies,
  preBookingTypeFromSession,
  preBookingTypeFromBooking,
  readPreBookingQuestions,
  isRequiredPreBookingQuestion,
  PRE_BOOKING_TYPES,
} from '../pre-booking-answers';

describe('pre-booking questions per booking type (#1180)', () => {
  const typed = [
    { id: 'all', question: 'Asked for every type', required: true },
    { id: 'all_null', question: 'Saved as all (null)', required: true, applies_to: null },
    { id: 'svc_cls', question: 'Services and classes', required: false, applies_to: ['scheduling', 'class_booking'] },
    { id: 'appt', question: 'Appointments only', required: true, applies_to: ['appointment'] },
    { id: 'tbl', question: 'Tables only', applies_to: ['table_reservation'] },
  ];

  it('S1/F3: a question with no applies_to (or null) applies to every type, including types added later', () => {
    for (const t of PRE_BOOKING_TYPES) {
      expect(preBookingQuestionApplies({}, t)).toBe(true);
      expect(preBookingQuestionApplies({ applies_to: null }, t)).toBe(true);
    }
  });

  it('F4: an "Only these" question is asked only for its ticked types, not for a type turned on later', () => {
    expect(applicablePreBookingQuestions(typed, 'scheduling').map(q => q.id)).toEqual(['all', 'all_null', 'svc_cls']);
    expect(applicablePreBookingQuestions(typed, 'class_booking').map(q => q.id)).toEqual(['all', 'all_null', 'svc_cls']);
    expect(applicablePreBookingQuestions(typed, 'appointment').map(q => q.id)).toEqual(['all', 'all_null', 'appt']);
    expect(applicablePreBookingQuestions(typed, 'table_reservation').map(q => q.id)).toEqual(['all', 'all_null', 'tbl']);
  });

  it('F4a: a kept tick for a type that was turned off takes effect again when the type is back', () => {
    // The tick list is stored as-is; whether the type is enabled is not part of the rule.
    expect(preBookingQuestionApplies({ applies_to: ['scheduling', 'appointment'] }, 'appointment')).toBe(true);
  });

  it('keeps the configured order and drops malformed entries', () => {
    expect(readPreBookingQuestions([null, { id: '', question: 'x' }, { id: 'a', question: 'A' }, { question: 'no id' }, 'junk']).map(q => q.id)).toEqual(['a']);
    expect(readPreBookingQuestions(undefined)).toEqual([]);
    expect(applicablePreBookingQuestions({ not: 'an array' }, 'scheduling')).toEqual([]);
  });

  it('required unless saved as optional (same rule as before)', () => {
    expect(isRequiredPreBookingQuestion({})).toBe(true);
    expect(isRequiredPreBookingQuestion({ required: true })).toBe(true);
    expect(isRequiredPreBookingQuestion({ required: false })).toBe(false);
  });

  it('S6: a new bot booking takes its type from the session flags in order table → appointment → class → services', () => {
    expect(preBookingTypeFromSession({ _is_table_reservation: true, _is_appointment: true, _service_is_class: true })).toBe('table_reservation');
    expect(preBookingTypeFromSession({ _is_appointment: true, _service_is_class: true })).toBe('appointment');
    expect(preBookingTypeFromSession({ _service_is_class: true })).toBe('class_booking');
    expect(preBookingTypeFromSession({ active_capability: 'appointment' })).toBe('scheduling');
  });

  it('S6: a reschedule uses the type read from the booking row; outside a reschedule that key is ignored', () => {
    expect(preBookingTypeFromSession({ _reschedule_booking_id: 'b1', _pbq_booking_type: 'appointment', _service_is_class: true })).toBe('appointment');
    expect(preBookingTypeFromSession({ _pbq_booking_type: 'appointment' })).toBe('scheduling');
    expect(preBookingTypeFromSession({ _reschedule_booking_id: 'b1', _pbq_booking_type: 'bogus', _service_is_class: true })).toBe('class_booking');
  });

  it('S6: booking-row type: appointment_id → appointment; class session or class service → class; else services', () => {
    expect(preBookingTypeFromBooking({ appointment_id: 'a1', class_session_id: 'c1' })).toBe('appointment');
    expect(preBookingTypeFromBooking({ class_session_id: 'c1' })).toBe('class_booking');
    expect(preBookingTypeFromBooking({ is_class: true })).toBe('class_booking');
    // Appointment deleted (ON DELETE SET NULL) → falls back to services.
    expect(preBookingTypeFromBooking({ appointment_id: null, class_session_id: null, is_class: false })).toBe('scheduling');
  });

  it('F11: saved answers keep their labels whatever the question types are', () => {
    expect(preBookingAnswerLines({ appt: 'Bring a towel' }, typed)).toEqual([{ label: 'Appointments only', answer: 'Bring a towel' }]);
  });
});
