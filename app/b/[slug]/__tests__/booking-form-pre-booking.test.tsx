// @vitest-environment jsdom
/**
 * #1180 F14–F21: the website booking page asks the business's pre-booking
 * questions on the Details step, under the same rules as the bot.
 * Rendered BookingForm; every request goes to a mocked fetch that records bodies.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicPreBookingQuestion } from '@/lib/bookings/pre-booking-answers';

vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => null }));
vi.mock('@/components/intake/IntakeFormView', () => ({ IntakeFormView: () => null }));

import BookingForm from '../BookingForm';

const BUSINESS = {
  id: 'biz-1', name: 'Citadel Wellness', slug: 'citadel', logo_url: null, description: null, address: null,
  operating_hours: null, country_code: 'NG',
};
const SERVICES = [
  { id: 'svc-1', name: 'Massage', description: null, price: 0, deposit_amount: 0, duration_minutes: 30, image_url: null, is_dropoff: false, is_appointment: false, is_class: false },
  { id: 'cls-1', name: 'Yoga Class', description: null, price: 0, deposit_amount: 0, duration_minutes: 60, image_url: null, is_dropoff: false, is_appointment: false, is_class: true },
  { id: 'ap-1', name: 'Consultation', description: null, price: 0, deposit_amount: 0, duration_minutes: 30, image_url: null, is_dropoff: false, is_appointment: true },
];
const QUESTIONS: PublicPreBookingQuestion[] = [
  { id: 'q_all', question: 'Any injuries?', required: true, applies_to: null },
  { id: 'q_svc', question: 'Pressure preference?', required: false, applies_to: ['scheduling'] },
  { id: 'q_cls', question: 'Bring a mat?', required: true, applies_to: ['class_booking'] },
  { id: 'q_tbl', question: 'Which table?', required: true, applies_to: ['table_reservation'] },
];

type Call = { url: string; body: Record<string, any> };
let calls: Call[] = [];
let createReply: { status: number; body: Record<string, unknown> } = { status: 200, body: { success: true, referenceCode: 'REF1' } };

beforeEach(() => {
  calls = [];
  createReply = { status: 200, body: { success: true, referenceCode: 'REF1' } };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url, body });
    const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
    if (url.startsWith('/api/bookings/public/slots')) return json(200, { slots: [{ time: '10:00', available: 1 }] });
    if (url === '/api/auth/email-otp') return json(200, { challengeId: 'ch-1' });
    if (url === '/api/auth/email-otp?action=verify') return json(200, { verified: true, otpToken: 'otp-1' });
    if (url === '/api/bookings/public/create' && body.preview) return json(200, { total: 0, deposit: 0, tax_snapshot: null, currentTerms: { price: 0, deposit: 0, country: 'NG', quantity: 1 } });
    if (url === '/api/bookings/public/create') return json(createReply.status, createReply.body);
    return json(404, {});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const creates = () => calls.filter(c => c.url === '/api/bookings/public/create' && !c.body.preview);
const previews = () => calls.filter(c => c.url === '/api/bookings/public/create' && c.body.preview);

async function pickItem(name: string) {
  fireEvent.click(screen.getByText(name));
  const dateButtons = await screen.findAllByRole('button', { name: /\d/ });
  fireEvent.click(dateButtons.find(b => !(b as HTMLButtonElement).disabled && b.textContent !== 'Back')!);
  fireEvent.click(await screen.findByText('10:00'));
  await screen.findByText('Your details');
}

async function fillContact() {
  fireEvent.change(screen.getByPlaceholderText('John Doe'), { target: { value: 'Ada Guest' } });
  fireEvent.change(screen.getByPlaceholderText('john@example.com'), { target: { value: 'ada@example.com' } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  fireEvent.change(await screen.findByPlaceholderText('6-digit code'), { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
  await screen.findByRole('button', { name: 'Change' });
}

function renderForm(questions: PublicPreBookingQuestion[] = QUESTIONS) {
  render(<BookingForm business={BUSINESS} services={SERVICES} preBookingQuestions={questions} />);
}

async function toConfirmAndBook() {
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await screen.findByText('Confirm your booking');
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Book Now' }));
  await waitFor(() => expect(creates().length).toBe(1));
}

describe('#1180 F14/F15: questions on the Details step, per item type', () => {
  it('service: the heading, the questions that apply, red * and "(optional)", 4,096 limit', async () => {
    renderForm();
    await pickItem('Massage');
    expect(screen.getByText('Questions from Citadel Wellness')).toBeTruthy();
    const injuries = screen.getByLabelText(/Any injuries\?/) as HTMLTextAreaElement;
    expect(injuries.tagName).toBe('TEXTAREA');
    expect(injuries.maxLength).toBe(4096);
    expect(injuries.closest('div')!.querySelector('label .text-red-500')!.textContent).toBe('*');
    expect(screen.getByLabelText(/Pressure preference\?/).closest('div')!.textContent).toContain('(optional)');
    expect(screen.queryByText(/Bring a mat\?/)).toBeNull();
    expect(screen.queryByText(/Which table\?/)).toBeNull();
  });

  it('class item: class questions shown, services-only hidden', async () => {
    renderForm();
    await pickItem('Yoga Class');
    expect(screen.getByLabelText(/Bring a mat\?/)).toBeTruthy();
    expect(screen.queryByText(/Pressure preference\?/)).toBeNull();
  });

  it('appointment: only the all-types question', async () => {
    renderForm();
    await pickItem('Consultation');
    expect(screen.getByLabelText(/Any injuries\?/)).toBeTruthy();
    expect(screen.queryByText(/Pressure preference\?/)).toBeNull();
    expect(screen.queryByText(/Bring a mat\?/)).toBeNull();
  });

  it('F18: no question applies → nothing extra, the page works as today', async () => {
    renderForm([QUESTIONS[3]]);
    await pickItem('Massage');
    expect(screen.queryByText(/Questions from/)).toBeNull();
    await fillContact();
    await toConfirmAndBook();
    expect(creates()[0].body.answers).toEqual({});
    expect(creates()[0].body.required_shown).toEqual([]);
  });
});

describe('#1180 F16/F19: answering and booking', () => {
  it('Continue is blocked while a required question is empty or blank, with the message under it', async () => {
    renderForm();
    await pickItem('Massage');
    await fillContact();
    fireEvent.change(screen.getByLabelText(/Any injuries\?/), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Please answer this question.')).toBeTruthy();
    expect(previews()).toEqual([]);
    expect(screen.queryByText('Confirm your booking')).toBeNull();
  });

  it('an optional question can be left empty; the booking sends answers and the required ids shown', async () => {
    renderForm();
    await pickItem('Massage');
    await fillContact();
    fireEvent.change(screen.getByLabelText(/Any injuries\?/), { target: { value: ' Sore back ' } });
    await toConfirmAndBook();
    expect(creates()[0].body.answers).toEqual({ q_all: 'Sore back' });
    expect(creates()[0].body.required_shown).toEqual(['q_all']);
    expect(await screen.findByText('Booking Confirmed!')).toBeTruthy();
  });
});

describe('#1180 F16a/F16b/F17: errors, Back and changing the item', () => {
  it('server refuses an answer → back to Details with the error under that question, answers kept', async () => {
    createReply = { status: 400, body: { code: 'answer_too_long', questionId: 'q_svc', error: 'Please keep your answer to 4,096 characters or fewer.' } };
    renderForm();
    await pickItem('Massage');
    await fillContact();
    fireEvent.change(screen.getByLabelText(/Any injuries\?/), { target: { value: 'Back' } });
    fireEvent.change(screen.getByLabelText(/Pressure preference\?/), { target: { value: 'Firm' } });
    await toConfirmAndBook();
    await screen.findByText('Your details');
    const svcBox = screen.getByLabelText(/Pressure preference\?/) as HTMLTextAreaElement;
    expect(document.getElementById('pbq-q_svc-error')!.textContent).toBe('Please keep your answer to 4,096 characters or fewer.');
    expect(svcBox.getAttribute('aria-describedby')).toBe('pbq-q_svc-error');
    expect(svcBox.value).toBe('Firm');
    expect((screen.getByLabelText(/Any injuries\?/) as HTMLTextAreaElement).value).toBe('Back');
  });

  it('a failed submit for another reason (time taken) keeps the answers, and Back keeps them too', async () => {
    createReply = { status: 409, body: { error: 'This time slot is no longer available. Please choose another.' } };
    renderForm();
    await pickItem('Massage');
    await fillContact();
    fireEvent.change(screen.getByLabelText(/Any injuries\?/), { target: { value: 'Back' } });
    await toConfirmAndBook();
    expect(await screen.findByText(/no longer available/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Back/ }));
    expect((await screen.findByLabelText(/Any injuries\?/) as HTMLTextAreaElement).value).toBe('Back');
  });

  it('picking another item keeps answers that still apply and drops the rest', async () => {
    renderForm();
    await pickItem('Massage');
    fireEvent.change(screen.getByLabelText(/Any injuries\?/), { target: { value: 'Back' } });
    fireEvent.change(screen.getByLabelText(/Pressure preference\?/), { target: { value: 'Firm' } });
    // Back to the list: Details → Time → Date → Service.
    for (let i = 0; i < 3; i++) fireEvent.click(screen.getAllByRole('button', { name: /Back/ })[0]);
    await pickItem('Yoga Class');
    expect((screen.getByLabelText(/Any injuries\?/) as HTMLTextAreaElement).value).toBe('Back');
    expect((screen.getByLabelText(/Bring a mat\?/) as HTMLTextAreaElement).value).toBe('');
    // Back to Massage: the dropped answer is gone.
    for (let i = 0; i < 3; i++) fireEvent.click(screen.getAllByRole('button', { name: /Back/ })[0]);
    await pickItem('Massage');
    expect((screen.getByLabelText(/Pressure preference\?/) as HTMLTextAreaElement).value).toBe('');
  });
});

describe('#1180 F20/F21: questions changed while the form was open (W1)', () => {
  it('shows W1 with a Refresh page button; no booking confirmation', async () => {
    createReply = { status: 409, body: { code: 'questions_changed', error: 'x' } };
    const reload = vi.fn();
    Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, reload } });
    renderForm();
    await pickItem('Massage');
    await fillContact();
    fireEvent.change(screen.getByLabelText(/Any injuries\?/), { target: { value: 'Back' } });
    await toConfirmAndBook();
    const w1 = await screen.findByText('Citadel Wellness has just updated its booking questions. Please refresh the page and fill in the form again.');
    expect(w1.closest('[role="alert"]')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Book Now' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('Booking Confirmed!')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh page' }));
    expect(reload).toHaveBeenCalled();
  });
});
