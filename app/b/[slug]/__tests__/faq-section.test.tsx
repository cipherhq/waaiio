// @vitest-environment jsdom
/**
 * #1723 F16–F19, F21, S2: the "Questions" section on /b/<slug>.
 * Part 1 renders the server page with a stand-in BookingForm that shows the slot it is given,
 * to prove when FAQs are read and passed. Part 2 renders the real BookingForm with the real
 * section, to prove where it shows: each form step, the no-services state, not the confirmation.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  business: null as Row | null,
  /** The service-role businesses row (status, messaging_suspended, web_shop_enabled), or an error. */
  bizRow: null as Row | null,
  bizError: null as unknown,
  faqs: [] as Row[],
  faqError: null as unknown,
  faqSelects: [] as string[],
  formProps: null as Row | null,
  whiteLabel: false,
}));

vi.mock('@/lib/supabase/server', () => {
  const chain = (): Record<string, unknown> => {
    const c: Record<string, unknown> = {};
    for (const k of ['select', 'eq', 'order', 'in', 'limit']) c[k] = () => c;
    (c as { then: (r: (v: unknown) => unknown) => Promise<unknown> }).then = (resolve) => Promise.resolve({ data: [], error: null }).then(resolve);
    return c;
  };
  return { createClient: async () => ({ from: () => chain(), rpc: async () => ({ data: [], error: null }) }) };
});
vi.mock('@/lib/supabase/safe-view-query', () => ({ queryBusinessesPublic: async () => ({ data: state.business }) }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      if (table === 'business_faq') {
        const c: Record<string, unknown> = {};
        c.select = (cols: string) => { state.faqSelects.push(cols); return c; };
        for (const k of ['eq', 'order', 'limit']) c[k] = () => c;
        c.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: state.faqs, error: state.faqError }).then(resolve);
        return c;
      }
      // businesses: storefront state and pre-booking questions.
      const c: Record<string, unknown> = {};
      c.select = () => c; c.eq = () => c;
      c.maybeSingle = async () => ({ data: state.bizRow, error: state.bizError });
      return c;
    },
  }),
}));
vi.mock('@/lib/whitelabel-lookup', () => ({ lookupBusinessWhiteLabel: async () => state.whiteLabel }));
vi.mock('@/lib/shop/public-shop', async (orig) => ({ ...(await orig<object>()), loadPublicShop: async () => ({ kind: 'none' }) }));
vi.mock('../BookingForm', () => ({
  default: (props: Row) => { state.formProps = props; return <div data-testid="booking-form">{props.questions as React.ReactNode}</div>; },
}));
vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => null }));
vi.mock('@/components/intake/IntakeFormView', () => ({ IntakeFormView: () => null }));

import PublicBookingPage from '../page';
import ShopQuestions from '@/components/storefront/ShopQuestions';

const BUSINESS = { id: 'biz-1', name: 'Citadel', slug: 'citadel', logo_url: null, description: null, address: null, operating_hours: null, country_code: 'NG', bot_code: 'CITADEL' };
const ACTIVE = { status: 'active', messaging_suspended: false };

const questionsRegion = () => screen.queryByRole('region', { name: 'Questions' });

async function renderPage() {
  render(await PublicBookingPage({ params: Promise.resolve({ slug: 'citadel' }) }));
}

beforeEach(() => {
  Object.assign(state, {
    business: BUSINESS, bizRow: ACTIVE, bizError: null, faqError: null, faqSelects: [], formProps: null, whiteLabel: false,
    faqs: [
      { question: 'Do I need to arrive early?', answer: 'Ten minutes, please.' },
      { question: 'Can I bring a friend?', answer: 'Yes.' },
    ],
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('#1723 part 1: when the booking page gets FAQs', () => {
  it('an active business with active FAQs: an h2 "Questions" with the items in the order read', async () => {
    await renderPage();
    const region = questionsRegion();
    expect(region).not.toBeNull();
    expect(within(region!).getByRole('heading', { level: 2 }).textContent).toBe('Questions');
    expect([...region!.querySelectorAll('summary')].map(s => s.textContent)).toEqual(['Do I need to arrive early?', 'Can I bring a friend?']);
    expect(state.faqSelects).toEqual(['question, answer']);
  });

  it('no FAQs, or a failed FAQ read: no section, and the booking form still renders', async () => {
    state.faqs = [];
    await renderPage();
    expect(screen.getByTestId('booking-form')).toBeTruthy();
    expect(questionsRegion()).toBeNull();
    expect(state.formProps!.questions).toBeUndefined();
    cleanup();
    state.faqs = [{ question: 'Q', answer: 'A' }];
    state.faqError = { message: 'boom' };
    await renderPage();
    expect(screen.getByTestId('booking-form')).toBeTruthy();
    expect(questionsRegion()).toBeNull();
  });

  it('business not found: no FAQs and none read', async () => {
    state.business = null;
    await renderPage();
    expect(screen.getByText('Not Found')).toBeTruthy();
    expect(questionsRegion()).toBeNull();
    expect(state.faqSelects).toEqual([]);
  });

  it('storefront switched off: the WhatsApp-only landing, no FAQs and none read', async () => {
    state.bizRow = { ...ACTIVE, web_shop_enabled: false };
    await renderPage();
    expect(screen.getByText('This shop is currently accepting bookings on WhatsApp only.')).toBeTruthy();
    expect(questionsRegion()).toBeNull();
    expect(state.faqSelects).toEqual([]);
  });

  it('messaging suspended: the booking form shows but no FAQs and none read', async () => {
    state.bizRow = { status: 'active', messaging_suspended: true };
    await renderPage();
    expect(screen.getByTestId('booking-form')).toBeTruthy();
    expect(questionsRegion()).toBeNull();
    expect(state.faqSelects).toEqual([]);
  });

  it.each([
    ['the row read errors', null, { message: 'boom' }],
    ['no row comes back', null, null],
  ])('fails closed when %s: the booking form shows, no FAQs', async (_label, row, error) => {
    state.bizRow = row;
    state.bizError = error;
    await renderPage();
    expect(screen.getByTestId('booking-form')).toBeTruthy();
    expect(questionsRegion()).toBeNull();
    expect(state.faqSelects).toEqual([]);
  });

  it('a business hidden from the directory still shows its FAQs', async () => {
    state.bizRow = { ...ACTIVE, discovery_enabled: false };
    await renderPage();
    expect(questionsRegion()).not.toBeNull();
  });

  it('white-label: the section shows, with no Waaiio name in it', async () => {
    state.whiteLabel = true;
    await renderPage();
    expect(questionsRegion()).not.toBeNull();
    expect(questionsRegion()!.textContent).not.toMatch(/waaiio/i);
    expect((state.formProps!.business as Row).whiteLabel).toBe(true);
  });

  it('only the rendered slot reaches BookingForm: no FAQ rows, keywords or hit counts in its props', async () => {
    state.faqs = [{ question: 'Q1', answer: 'A1', keywords: ['kw-secret'], hit_count: 987654 }];
    await renderPage();
    const props = state.formProps!;
    expect(Object.keys(props).sort()).toEqual(['business', 'preBookingQuestions', 'questions', 'services']);
    expect(React.isValidElement(props.questions)).toBe(true);
    expect((props.questions as React.ReactElement<{ faqs: unknown }>).props.faqs).toEqual([{ question: 'Q1', answer: 'A1' }]);
    expect(document.body.innerHTML).not.toContain('kw-secret');
    expect(document.body.innerHTML).not.toContain('987654');
  });
});

describe('#1723 part 2: where the section shows inside BookingForm', async () => {
  const { default: RealBookingForm } = await vi.importActual<typeof import('../BookingForm')>('../BookingForm');
  const FORM_BUSINESS = { id: 'biz-1', name: 'Citadel Wellness', slug: 'citadel', logo_url: null, description: null, address: null, operating_hours: null, country_code: 'NG' };
  const SERVICES = [{ id: 'svc-1', name: 'Massage', description: null, price: 0, deposit_amount: 0, duration_minutes: 30, image_url: null, is_dropoff: false, is_appointment: false, is_class: false }];
  const slot = <ShopQuestions faqs={[{ question: 'Do I need to arrive early?', answer: 'Ten minutes.' }]} className="mt-8" />;

  function renderForm(over: { services?: typeof SERVICES; whiteLabel?: boolean } = {}) {
    render(<RealBookingForm business={{ ...FORM_BUSINESS, whiteLabel: over.whiteLabel }} services={over.services ?? SERVICES} questions={slot} />);
  }

  function expectAbovePoweredBy() {
    const region = questionsRegion();
    expect(region).not.toBeNull();
    const powered = screen.getByRole('link', { name: /Automate your business on WhatsApp/ });
    expect(region!.compareDocumentPosition(powered) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status });
      if (url.startsWith('/api/bookings/public/slots')) return json(200, { slots: [{ time: '10:00', available: 1 }] });
      if (url === '/api/auth/email-otp') return json(200, { challengeId: 'ch-1' });
      if (url === '/api/auth/email-otp?action=verify') return json(200, { verified: true, otpToken: 'otp-1' });
      if (url === '/api/bookings/public/create' && body.preview) return json(200, { total: 0, deposit: 0, tax_snapshot: null, currentTerms: { price: 0, deposit: 0, country: 'NG', quantity: 1 } });
      if (url === '/api/bookings/public/create') return json(200, { success: true, referenceCode: 'REF1' });
      return json(404, {});
    }));
  });

  it('step 1: above "Powered by"', () => {
    renderForm();
    expect(screen.getByText('Massage')).toBeTruthy();
    expectAbovePoweredBy();
  });

  it('the "No services available" state: still shown', () => {
    renderForm({ services: [] });
    expect(screen.getByText('No services available at this time.')).toBeTruthy();
    expectAbovePoweredBy();
  });

  it('a later step (step 3, choose a time): still shown', async () => {
    renderForm();
    fireEvent.click(screen.getByText('Massage'));
    const dateButtons = await screen.findAllByRole('button', { name: /\d/ });
    fireEvent.click(dateButtons.find(b => !(b as HTMLButtonElement).disabled && b.textContent !== 'Back')!);
    await screen.findByText('Choose a time');
    expectAbovePoweredBy();
  });

  it('white-label: shown, with no "Powered by"', () => {
    renderForm({ whiteLabel: true });
    expect(questionsRegion()).not.toBeNull();
    expect(screen.queryByRole('link', { name: /Automate your business on WhatsApp/ })).toBeNull();
  });

  it('the confirmation screen after a booking: no FAQs', async () => {
    renderForm();
    fireEvent.click(screen.getByText('Massage'));
    const dateButtons = await screen.findAllByRole('button', { name: /\d/ });
    fireEvent.click(dateButtons.find(b => !(b as HTMLButtonElement).disabled && b.textContent !== 'Back')!);
    fireEvent.click(await screen.findByText('10:00'));
    await screen.findByText('Your details');
    fireEvent.change(screen.getByPlaceholderText('John Doe'), { target: { value: 'Ada Guest' } });
    fireEvent.change(screen.getByPlaceholderText('john@example.com'), { target: { value: 'ada@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    fireEvent.change(await screen.findByPlaceholderText('6-digit code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Verify' }));
    await screen.findByRole('button', { name: 'Change' });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText('Confirm your booking');
    expectAbovePoweredBy();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Book Now' }));
    await screen.findByText('Booking Confirmed!');
    await waitFor(() => expect(questionsRegion()).toBeNull());
  });
});
