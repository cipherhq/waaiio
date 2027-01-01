// @vitest-environment jsdom
/**
 * #1180 S11/S13/S14: the booking page reads the questions on the server and
 * hands the form only id, question, required and applies_to: no other
 * businesses.metadata key reaches the browser. Class services carry is_class.
 */
import React from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({ props: null as any, serviceSelect: '', bizSelect: '' as string, bizSelects: [] as string[], bizResult: null as any }));

vi.mock('../BookingForm', () => ({ default: (props: unknown) => { captured.props = props; return null; } }));
vi.mock('@/lib/supabase/safe-view-query', () => ({
  queryBusinessesPublic: vi.fn(async () => ({
    data: { id: 'biz-1', name: 'Citadel', slug: 'citadel', logo_url: null, description: null, address: null, operating_hours: null, country_code: 'NG' },
    error: null,
  })),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const c: any = {
        select: (cols: string) => { captured.serviceSelect = cols; return c; },
        eq: () => c,
        order: async () => ({ data: [
          { id: 'svc-1', name: 'Massage', description: null, price: 0, deposit_amount: 0, duration_minutes: 30, image_url: null, metadata: {}, intake_form_id: null, is_class: false },
          { id: 'cls-1', name: 'Yoga', description: null, price: 0, deposit_amount: 0, duration_minutes: 60, image_url: null, metadata: {}, intake_form_id: null, is_class: true },
        ], error: null }),
      };
      return c;
    },
    rpc: async () => ({ data: [], error: null }),
  }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: () => {
      const c: any = {
        select: (cols: string) => {
          captured.bizSelects.push(cols);
          // The white-label read (Owner 2027-01-01) is its own select; the questions read is checked alone.
          if (cols !== 'subscription_tier, is_whitelabel') captured.bizSelect = cols;
          return c;
        },
        eq: () => c,
        maybeSingle: async () => captured.bizResult,
      };
      return c;
    },
  }),
}));

import PublicBookingPage from '../page';

beforeEach(() => { captured.props = null; captured.bizSelect = ''; captured.bizSelects = []; captured.serviceSelect = ''; });
afterEach(cleanup);

async function renderPage() {
  render(await PublicBookingPage({ params: Promise.resolve({ slug: 'citadel' }) }));
  return captured.props;
}

describe('#1180 S11: questions reach the form with the public fields only', () => {
  it('reads only the questions key and passes only id, question, required and applies_to', async () => {
    captured.bizResult = { data: { pre_booking_questions: [
      { id: 'q1', question: 'Any injuries?', required: true, applies_to: null, secret_note: 'internal' },
      { id: 'q2', question: 'Pressure?', required: false, applies_to: ['scheduling', 'bogus'] },
      { id: 'q3', question: 'Legacy, no flags' },
    ] }, error: null };
    const props = await renderPage();
    expect(captured.bizSelect).toBe('pre_booking_questions:metadata->pre_booking_questions');
    // The white-label read (Owner 2027-01-01) asks for the switch and the plan only.
    expect(captured.bizSelects).toContain('subscription_tier, is_whitelabel');
    expect(props.preBookingQuestions).toEqual([
      { id: 'q1', question: 'Any injuries?', required: true, applies_to: null },
      { id: 'q2', question: 'Pressure?', required: false, applies_to: ['scheduling'] },
      { id: 'q3', question: 'Legacy, no flags', required: true, applies_to: null },
    ]);
    for (const q of props.preBookingQuestions) expect(Object.keys(q).sort()).toEqual(['applies_to', 'id', 'question', 'required']);
    expect(JSON.stringify(props)).not.toContain('secret_note');
    expect(JSON.stringify(props.business)).not.toContain('metadata');
  });

  it.each([
    ['a read error', { data: null, error: { message: 'x' } }],
    ['no row', { data: null, error: null }],
    ['a bad value', { data: { pre_booking_questions: 'not a list' }, error: null }],
  ])('%s → no questions', async (_label, result) => {
    captured.bizResult = result;
    expect((await renderPage()).preBookingQuestions).toEqual([]);
  });
});

describe('#1180 S14: class services are marked for the shared helper', () => {
  it('loads is_class and passes it on each service', async () => {
    captured.bizResult = { data: { pre_booking_questions: [] }, error: null };
    const props = await renderPage();
    expect(captured.serviceSelect).toContain('is_class');
    expect(props.services.find((s: { id: string }) => s.id === 'cls-1').is_class).toBe(true);
    expect(props.services.find((s: { id: string }) => s.id === 'svc-1').is_class).toBe(false);
  });
});
