// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #1180: each pre-booking question can be asked for "All booking types" or
// "Only these" booking types the business uses (Settings → Bot & Booking).
const writes = vi.hoisted(() => [] as Array<{ table: string; payload: any }>);
const capRows = vi.hoisted(() => ({ rows: [] as Array<{ capability: string; custom_label: string | null }> }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      const chain: Record<string, any> = {};
      for (const key of ['select', 'eq', 'neq', 'order', 'limit']) chain[key] = () => chain;
      chain.maybeSingle = () => Promise.resolve({ data: null, error: null });
      chain.update = (payload: unknown) => { writes.push({ table, payload }); return chain; };
      chain.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data: table === 'business_capabilities' ? capRows.rows : [], error: null }).then(resolve);
      return chain;
    },
  }),
}));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: { personLabel: 'guest', entityNamePlural: 'bookings' } }) }));
vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => null }));
vi.mock('@/components/ui/PlacesAutocomplete', () => ({ default: () => null }));
vi.mock('next/image', () => ({ default: () => null }));

import { BusinessTab, PRE_BOOKING_NO_TYPE_ERROR } from '@/app/dashboard/settings/tabs/BusinessTab';

// Booking settings are saved through /api/business/metadata (only their own keys).
function recordMetadataSaves() {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    if (url === '/api/business/metadata') writes.push({ table: 'businesses', payload: { metadata: JSON.parse(init.body).set } });
    return { ok: true, json: async () => ({ saved: true }) };
  }));
}
beforeEach(() => { writes.length = 0; capRows.rows = []; recordMetadataSaves(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function renderTab(metadata: Record<string, unknown>, capabilities: string[]) {
  const props = {
    business: { id: 'business-1', name: 'Citadel', slug: 'citadel', bot_code: 'CITADEL', status: 'active', address: '', city: '', phone: '', email: '', description: '', subscription_tier: 'growth', category: 'fitness', flow_type: 'scheduling', metadata },
    capabilities, country: 'NG', curr: 'NGN', saving: false, saved: false,
    setSaving: vi.fn(), setSaved: vi.fn(), openSections: ['booking'], toggleSection: vi.fn(),
  } as unknown as React.ComponentProps<typeof BusinessTab>;
  render(<BusinessTab {...props} />);
}

const askFor = (i: number) => screen.getByRole('group', { name: `Question ${i}: ask for` });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save Booking Settings' }));
const savedQuestions = () => writes[0].payload.metadata.pre_booking_questions;

const Q = (extra: Record<string, unknown> = {}) => ({ id: 'q1', question: 'Any injuries?', required: true, ...extra });

describe('#1180 F1/F2: "Ask for" control', () => {
  it('shows "All booking types" (default) and "Only these:" for an existing question', () => {
    renderTab({ pre_booking_questions: [Q()] }, ['scheduling', 'class_booking', 'appointment', 'table_reservation', 'payment']);
    const g = askFor(1);
    expect((within(g).getByLabelText('All booking types') as HTMLInputElement).checked).toBe(true);
    expect((within(g).getByLabelText('Only these:') as HTMLInputElement).checked).toBe(false);
    // Ticks appear only once "Only these" is chosen.
    expect(within(g).queryByLabelText('Services')).toBeNull();
    expect(screen.getByText(/Choose which booking types each question is asked for/)).toBeTruthy();
  });

  it('shows ticks only for the booking types the business uses, with default names', () => {
    renderTab({ pre_booking_questions: [Q({ applies_to: ['appointment'] })] }, ['scheduling', 'appointment', 'payment']);
    const g = askFor(1);
    expect((within(g).getByLabelText('Only these:') as HTMLInputElement).checked).toBe(true);
    expect(within(g).getByLabelText('Services')).toBeTruthy();
    expect((within(g).getByLabelText('Appointments') as HTMLInputElement).checked).toBe(true);
    expect(within(g).queryByLabelText('Classes')).toBeNull();
    expect(within(g).queryByLabelText('Tables & Sections')).toBeNull();
  });

  it('uses the business bot-menu names when set', async () => {
    capRows.rows = [{ capability: 'class_booking', custom_label: 'Group Sessions' }, { capability: 'scheduling', custom_label: null }];
    renderTab({ pre_booking_questions: [Q({ applies_to: ['class_booking'] })] }, ['scheduling', 'class_booking', 'table_reservation']);
    const g = askFor(1);
    await waitFor(() => expect(within(g).getByLabelText('Group Sessions')).toBeTruthy());
    expect(within(g).getByLabelText('Services')).toBeTruthy();
    expect(within(g).getByLabelText('Tables & Sections')).toBeTruthy();
  });
});

describe('#1180 F2a: one or no booking type → no choice', () => {
  it('one type: no control; a new question is saved as All booking types', async () => {
    renderTab({}, ['scheduling', 'payment']);
    fireEvent.click(screen.getByRole('button', { name: /Add Question/ }));
    fireEvent.change(screen.getByLabelText('Question 1'), { target: { value: 'Anything else?' } });
    expect(screen.queryByRole('group', { name: 'Question 1: ask for' })).toBeNull();
    expect(screen.queryByText('Only these:')).toBeNull();
    save();
    await waitFor(() => expect(writes.length).toBe(1));
    expect(savedQuestions()).toHaveLength(1);
    expect(savedQuestions()[0]).not.toHaveProperty('applies_to');
  });

  it('no type: no control; saved questions are kept as they are', async () => {
    renderTab({ pre_booking_questions: [Q({ applies_to: ['appointment'] })] }, ['payment']);
    expect(screen.queryByText('Only these:')).toBeNull();
    save();
    await waitFor(() => expect(writes.length).toBe(1));
    expect(savedQuestions()).toEqual([Q({ applies_to: ['appointment'] })]);
  });
});

describe('#1180 F4a/F5: saving', () => {
  it('"Only these" with nothing ticked is refused with the message, and nothing is written', async () => {
    renderTab({ pre_booking_questions: [Q()] }, ['scheduling', 'appointment']);
    fireEvent.click(within(askFor(1)).getByLabelText('Only these:'));
    save();
    expect((await screen.findByRole('alert')).textContent).toBe(PRE_BOOKING_NO_TYPE_ERROR);
    expect(PRE_BOOKING_NO_TYPE_ERROR).toBe('Pick at least one booking type, or choose All booking types.');
    expect(writes.length).toBe(0);
  });

  it('ticking a type saves applies_to with just that type', async () => {
    renderTab({ pre_booking_questions: [Q()] }, ['scheduling', 'appointment']);
    fireEvent.click(within(askFor(1)).getByLabelText('Only these:'));
    fireEvent.click(within(askFor(1)).getByLabelText('Appointments'));
    save();
    await waitFor(() => expect(writes.length).toBe(1));
    expect(savedQuestions()).toEqual([Q({ applies_to: ['appointment'] })]);
  });

  it('a tick for a type the business turned off is kept (hidden) when saving', async () => {
    renderTab({ pre_booking_questions: [Q({ applies_to: ['table_reservation', 'scheduling'] })] }, ['scheduling', 'appointment']);
    expect(within(askFor(1)).queryByLabelText('Tables & Sections')).toBeNull();
    fireEvent.click(within(askFor(1)).getByLabelText('Appointments'));
    save();
    await waitFor(() => expect(writes.length).toBe(1));
    expect(savedQuestions()[0].applies_to.sort()).toEqual(['appointment', 'scheduling', 'table_reservation']);
  });

  it('only hidden ticks left → refused (nothing the business uses is ticked)', async () => {
    renderTab({ pre_booking_questions: [Q({ applies_to: ['table_reservation', 'scheduling'] })] }, ['scheduling', 'appointment']);
    fireEvent.click(within(askFor(1)).getByLabelText('Services'));
    save();
    expect((await screen.findByRole('alert')).textContent).toBe(PRE_BOOKING_NO_TYPE_ERROR);
    expect(writes.length).toBe(0);
  });

  it('choosing "All booking types" saves the question with no applies_to (like before #1180)', async () => {
    renderTab({ pre_booking_questions: [Q({ applies_to: ['appointment'] })] }, ['scheduling', 'appointment']);
    fireEvent.click(within(askFor(1)).getByLabelText('All booking types'));
    save();
    await waitFor(() => expect(writes.length).toBe(1));
    expect(savedQuestions()).toEqual([Q()]);
  });

  it('a new type turned on later is not ticked automatically', () => {
    renderTab({ pre_booking_questions: [Q({ applies_to: ['scheduling'] })] }, ['scheduling', 'appointment', 'class_booking']);
    expect((within(askFor(1)).getByLabelText('Classes') as HTMLInputElement).checked).toBe(false);
    expect((within(askFor(1)).getByLabelText('Appointments') as HTMLInputElement).checked).toBe(false);
  });
});

describe('#1180 F6: unchanged', () => {
  it('still caps at 3 questions and keeps Required and editing', async () => {
    renderTab({ pre_booking_questions: [Q(), Q({ id: 'q2', question: 'Two', required: false }), Q({ id: 'q3', question: 'Three' })] }, ['scheduling', 'appointment']);
    expect(screen.queryByRole('button', { name: /Add Question/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('Question 2'), { target: { value: 'Two edited' } });
    save();
    await waitFor(() => expect(writes.length).toBe(1));
    expect(savedQuestions().map((q: { question: string; required: boolean }) => [q.question, q.required])).toEqual([
      ['Any injuries?', true], ['Two edited', false], ['Three', true],
    ]);
  });
});
