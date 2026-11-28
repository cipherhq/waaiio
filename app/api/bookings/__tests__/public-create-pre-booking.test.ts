/**
 * #1180 S12, F19–F21: the website create request checks pre-booking answers on
 * the server.
 *
 * Handler-level tests for POST /api/bookings/public/create with a mocked
 * Supabase service client. Every booking RPC and every bookings.metadata write
 * is recorded. Requests are built by hand, so they also stand in for a page
 * that skips the page's own checks.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import {
  applicablePreBookingQuestions, preBookingTypeForWebItem, publicPreBookingQuestions,
} from '@/lib/bookings/pre-booking-answers';

const { mockVerifyOtpToken } = vi.hoisted(() => ({ mockVerifyOtpToken: vi.fn() }));

vi.mock('@/lib/rate-limit', () => ({
  rateLimitResponseAsync: vi.fn().mockResolvedValue(null),
  getRateLimitKey: vi.fn().mockReturnValue('rl-key'),
}));
vi.mock('@/lib/otp-token', () => ({ verifyOtpToken: mockVerifyOtpToken }));
vi.mock('@/lib/bot/flows/shared/payment', () => ({ initializePayment: vi.fn() }));
vi.mock('@/lib/customer-block', () => ({ webCheckoutBlocked: vi.fn().mockResolvedValue(false), customerBlockedResponse: vi.fn() }));
vi.mock('@/lib/customer-email-proof', () => ({ markBookingEmailVerified: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/logger', () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: { ...log, withContext: vi.fn().mockReturnValue(log) } };
});
vi.mock('@/lib/errors', () => ({ safeLogErrorContext: () => ({}) }));

const EMAIL = 'guest@example.com';
const OLD_BOOKING_META = { duration_minutes: 30, scheduling_authority_604: { v: 1 } };

let questions: unknown[] = [];
let service: Record<string, unknown> = {};
let rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
let metadataWrites: Array<Record<string, unknown>> = [];
let metadataWriteError: { message: string } | null = null;
let slotAvailable = true;

function chainFor(table: string) {
  let isUpdate = false;
  let payload: Record<string, unknown> = {};
  const chain: any = {
    select: () => chain, eq: () => chain, limit: () => chain, in: () => chain,
    update: (p: Record<string, unknown>) => { isUpdate = true; payload = p; return chain; },
    single: () => Promise.resolve({
      data: table === 'businesses' ? business() : table === 'services' ? service : table === 'appointments' ? APPOINTMENT : null,
      error: null,
    }),
    maybeSingle: () => Promise.resolve({
      data: table === 'bookings' ? { metadata: OLD_BOOKING_META, updated_at: 't1' } : null,
      error: null,
    }),
    then: (resolve: (v: unknown) => unknown) => {
      if (table === 'bookings' && isUpdate) {
        metadataWrites.push(payload);
        return Promise.resolve({ data: metadataWriteError ? null : [{ id: 'booking-1' }], error: metadataWriteError }).then(resolve);
      }
      return Promise.resolve({ data: null, error: null }).then(resolve);
    },
  };
  return chain;
}

function business() {
  return {
    id: 'biz-1', name: 'Citadel Wellness', slug: 'citadel', country_code: 'NG', payment_gateway: 'paystack',
    subscription_tier: 'growth', metadata: { other_setting: true, pre_booking_questions: questions }, owner_id: 'owner-1',
    operating_hours: Object.fromEntries(['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].map(d => [d, { open: '08:00', close: '18:00' }])),
  };
}

const APPOINTMENT = {
  id: 'ap-1', name: 'Consultation', price: 0, deposit_amount: 0, duration_minutes: 30, buffer_minutes: 0,
  max_capacity: 1, metadata: {}, requires_staff: false, staff_ids: [],
};

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => chainFor(table),
    rpc: (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args });
      if (name === 'quote_booking_tax_980') return Promise.resolve({ data: { total: 0, deposit: 0, tax_snapshot: null }, error: null });
      return {
        single: () => Promise.resolve({
          data: { booking_id: 'booking-1', reference_code: 'REF1', slot_available: slotAvailable, committed_total: 0, committed_deposit: 0 },
          error: null,
        }),
      };
    },
    auth: { admin: { createUser: vi.fn().mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null }) } },
  }),
}));

import { POST } from '../public/create/route';

const SVC = {
  id: 'svc-1', name: 'Massage', price: 0, deposit_amount: 0, duration_minutes: 30, buffer_minutes: 0,
  max_capacity: 1, metadata: {}, requires_staff: false, staff_ids: [], intake_form_id: null, is_class: false,
};

const Q_ALL_REQ = { id: 'q_all', question: 'Any injuries?', required: true };
const Q_SVC_OPT = { id: 'q_svc', question: 'Pressure preference?', required: false, applies_to: ['scheduling'] };
const Q_CLS_REQ = { id: 'q_cls', question: 'Bring a mat?', required: true, applies_to: ['class_booking'] };
const Q_APPT_REQ = { id: 'q_appt', question: 'Past records?', required: true, applies_to: ['appointment'] };

function futureDate() {
  const d = new Date();
  d.setDate(d.getDate() + 7);
  return d.toISOString().split('T')[0];
}

function req(overrides: Record<string, unknown> = {}) {
  return new NextRequest('http://localhost/api/bookings/public/create', {
    method: 'POST',
    body: JSON.stringify({
      businessSlug: 'citadel', serviceId: 'svc-1', date: futureDate(), time: '10:00', guestName: 'Ada Guest',
      guestEmail: EMAIL, otpToken: 'otp',
      expectedTerms: { price: 0, deposit: 0, country: 'NG', quantity: 1, tax_snapshot: null },
      ...overrides,
    }),
  });
}

const booked = () => rpcCalls.some(c => c.name === 'book_slot_authoritative_604');

beforeEach(() => {
  questions = [Q_ALL_REQ, Q_SVC_OPT, Q_CLS_REQ, Q_APPT_REQ];
  service = { ...SVC };
  rpcCalls = [];
  metadataWrites = [];
  metadataWriteError = null;
  slotAvailable = true;
  mockVerifyOtpToken.mockReturnValue(EMAIL);
});

describe('#1180 F19: answers are saved with the booking', () => {
  it('merges the applicable answers into metadata.custom_answers after the booking is made', async () => {
    const res = await POST(req({ answers: { q_all: '  Sore back  ', q_svc: 'Firm' }, required_shown: ['q_all'] }));
    expect(res.status).toBe(200);
    expect(booked()).toBe(true);
    expect(metadataWrites).toEqual([{ metadata: { ...OLD_BOOKING_META, custom_answers: { q_all: 'Sore back', q_svc: 'Firm' } } }]);
  });

  it('ignores answers to unknown, deleted and non-applicable questions', async () => {
    const res = await POST(req({ answers: { q_all: 'Back', q_gone: 'x', q_cls: 'y', q_appt: 'z', hacked: 'w' }, required_shown: ['q_all'] }));
    expect(res.status).toBe(200);
    expect(metadataWrites[0].metadata).toEqual({ ...OLD_BOOKING_META, custom_answers: { q_all: 'Back' } });
  });

  it('an empty optional answer is skipped; nothing to save → no metadata write', async () => {
    questions = [Q_SVC_OPT];
    const res = await POST(req({ answers: { q_svc: '   ' }, required_shown: [] }));
    expect(res.status).toBe(200);
    expect(booked()).toBe(true);
    expect(metadataWrites).toEqual([]);
  });

  it('no questions and no fields → books as today', async () => {
    questions = [];
    const res = await POST(req());
    expect(res.status).toBe(200);
    expect(booked()).toBe(true);
    expect(metadataWrites).toEqual([]);
  });

  it('answers are not saved when the slot is taken', async () => {
    slotAvailable = false;
    const res = await POST(req({ answers: { q_all: 'Back' }, required_shown: ['q_all'] }));
    expect(res.status).toBe(409);
    expect(metadataWrites).toEqual([]);
  });

  it('a failed answer save keeps the booking', async () => {
    metadataWriteError = { message: 'write failed' };
    const res = await POST(req({ answers: { q_all: 'Back' }, required_shown: ['q_all'] }));
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
  });

  it('the preview needs no answers', async () => {
    const res = await POST(req({ preview: true }));
    expect(res.status).toBe(200);
    expect(booked()).toBe(false);
  });
});

describe('#1180 S12/F16a: a required question that applies must be answered (also for a page that skips its own check)', () => {
  it.each([
    ['missing', {}],
    ['blank', { q_all: '   ' }],
  ])('%s answer, listed as shown → 400 with the question id, no booking', async (_label, answers) => {
    const res = await POST(req({ answers, required_shown: ['q_all'] }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: 'answer_required', questionId: 'q_all', error: 'Please answer this question.' });
    expect(booked()).toBe(false);
  });

  it('more than 4,096 characters → 400 with the question id', async () => {
    const res = await POST(req({ answers: { q_all: 'a'.repeat(4097) }, required_shown: ['q_all'] }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: 'answer_too_long', questionId: 'q_all', error: 'Please keep your answer to 4,096 characters or fewer.' });
    expect(booked()).toBe(false);
  });

  it('exactly 4,096 characters is accepted', async () => {
    const res = await POST(req({ answers: { q_all: 'a'.repeat(4096) }, required_shown: ['q_all'] }));
    expect(res.status).toBe(200);
  });

  it('a non-text answer → 400 with the question id', async () => {
    const res = await POST(req({ answers: { q_all: { nested: true } }, required_shown: ['q_all'] }));
    expect(res.status).toBe(400);
    expect((await res.json()).questionId).toBe('q_all');
    expect(booked()).toBe(false);
  });
});

describe('#1180 F20/F21: stop only for a required question the page did not show as required', () => {
  const W1 = 'Citadel Wellness has just updated its booking questions. Please refresh the page and fill in the form again.';

  it.each([
    ['a new required question', () => { questions = [Q_ALL_REQ, { id: 'q_new', question: 'New?', required: true }]; }, ['q_all']],
    ['optional changed to required', () => { questions = [Q_ALL_REQ, { ...Q_SVC_OPT, required: true }]; }, ['q_all']],
    ['re-ticked so a required question now applies', () => { questions = [Q_ALL_REQ, { ...Q_APPT_REQ, applies_to: ['appointment', 'scheduling'] }]; }, ['q_all']],
    ['a page from before the release (no field)', () => {}, undefined],
  ])('%s → 409 questions_changed with W1, nothing created', async (_label, setup, requiredShown) => {
    setup();
    const res = await POST(req({ answers: { q_all: 'Back', q_svc: 'x', q_new: 'y', q_appt: 'z' }, ...(requiredShown ? { required_shown: requiredShown } : {}) }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: 'questions_changed', error: W1 });
    expect(booked()).toBe(false);
    expect(metadataWrites).toEqual([]);
    expect(rpcCalls.map(c => c.name)).not.toContain('book_slot_authoritative_604');
  });

  // The page showed Q_ALL_REQ (required) and Q_SVC_OPT (optional) for this service.
  it.each([
    ['a question deleted', () => { questions = [Q_ALL_REQ]; }],
    ['a question that no longer applies', () => { questions = [Q_ALL_REQ, { ...Q_SVC_OPT, applies_to: ['appointment'] }]; }],
    ['required made optional', () => { questions = [{ ...Q_ALL_REQ, required: false }, Q_SVC_OPT]; }],
    ['a new optional question', () => { questions = [Q_ALL_REQ, Q_SVC_OPT, { id: 'q_new', question: 'New?', required: false }]; }],
    ['questions reordered', () => { questions = [Q_SVC_OPT, Q_ALL_REQ]; }],
    ['wording edited', () => { questions = [{ ...Q_ALL_REQ, question: 'Any injuries or pain?' }, Q_SVC_OPT]; }],
    ['a tick changed on a type that does not affect this item', () => { questions = [Q_ALL_REQ, Q_SVC_OPT, { ...Q_CLS_REQ, applies_to: ['class_booking', 'appointment'] }]; }],
    ['"all" changed to a list that still includes services', () => { questions = [{ ...Q_ALL_REQ, applies_to: ['scheduling', 'appointment'] }, Q_SVC_OPT]; }],
  ])('%s → accepted, answers that still apply saved', async (_label, setup) => {
    setup();
    const res = await POST(req({ answers: { q_all: 'Back', q_svc: 'Firm' }, required_shown: ['q_all'] }));
    expect(res.status).toBe(200);
    expect(booked()).toBe(true);
    const saved = (metadataWrites[0]?.metadata as { custom_answers?: Record<string, string> } | undefined)?.custom_answers ?? {};
    const stillApplying = applicablePreBookingQuestions(questions, 'scheduling').map(q => q.id);
    expect(Object.keys(saved).sort()).toEqual(['q_all', 'q_svc'].filter(id => stillApplying.includes(id)).sort());
  });

  it('a client listing extra ids in required_shown still has to answer every required question', async () => {
    const res = await POST(req({ answers: {}, required_shown: ['q_all', 'q_svc', 'q_cls', 'q_appt'] }));
    expect(res.status).toBe(400);
    expect((await res.json()).questionId).toBe('q_all');
  });
});

describe('#1180 S14: item type decided on the server, matching the page', () => {
  it('class service: class questions apply (is_class loaded from the service)', async () => {
    service = { ...SVC, is_class: true };
    const missingClass = await POST(req({ answers: { q_all: 'Back' }, required_shown: ['q_all'] }));
    expect(missingClass.status).toBe(409); // q_cls is required for classes and was not shown
    rpcCalls = [];
    const ok = await POST(req({ answers: { q_all: 'Back', q_cls: 'Yes', q_svc: 'ignored' }, required_shown: ['q_all', 'q_cls'] }));
    expect(ok.status).toBe(200);
    expect(metadataWrites.at(-1)!.metadata).toEqual({ ...OLD_BOOKING_META, custom_answers: { q_all: 'Back', q_cls: 'Yes' } });
  });

  it('the page and the server compute the same set for the same class item', async () => {
    service = { ...SVC, is_class: true };
    // What the page shows: the public fields filtered with the shared helper.
    const pageSet = applicablePreBookingQuestions(publicPreBookingQuestions(questions), preBookingTypeForWebItem({ isAppointment: false, isClass: true }));
    const pageRequired = pageSet.filter(q => q.required).map(q => q.id);
    const answers = Object.fromEntries(pageSet.map(q => [q.id, 'answer']));
    const res = await POST(req({ answers, required_shown: pageRequired }));
    expect(res.status).toBe(200);
    expect(Object.keys((metadataWrites[0].metadata as { custom_answers: object }).custom_answers).sort()).toEqual(pageSet.map(q => q.id).sort());
  });

  it('appointment: appointment questions apply', async () => {
    const res = await POST(req({ serviceId: undefined, appointmentId: 'ap-1', answers: { q_all: 'Back', q_appt: 'Two files' }, required_shown: ['q_all', 'q_appt'] }));
    expect(res.status).toBe(200);
    expect(metadataWrites[0].metadata).toEqual({ ...OLD_BOOKING_META, custom_answers: { q_all: 'Back', q_appt: 'Two files' } });
  });
});
