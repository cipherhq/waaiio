// @vitest-environment jsdom
//
// The markup convention in this codebase is a `ph-no-capture` class on an
// ancestor of any region that renders a person's contact details, as already
// used on the intake and booking pages and on the two address suggestion
// dropdowns.
//
// These tests pin that class on each region that carries it, so a later change
// cannot drop it unnoticed.
import fs from 'node:fs';
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConsentedCustomerPicker } from '@/components/dashboard/ConsentedCustomerPicker';
import { NativeFormEmailComposer } from '@/components/dashboard/forms/NativeFormEmailComposer';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('analytics autocapture suppression — rendered components', () => {
  it('ConsentedCustomerPicker keeps the matched customers out of analytics capture', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ customers: [{ phone: '+2348000000001', name: 'Ada Customer' }] }),
    }));
    render(<ConsentedCustomerPicker businessId="biz-1" onSelect={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText('Search name or phone'), { target: { value: 'Ada' } });

    const row = await screen.findByText(/Ada Customer/, {}, { timeout: 2000 });
    expect(row.closest('.ph-no-capture')).not.toBeNull();
  });

  it('NativeFormEmailComposer keeps respondent email addresses out of analytics capture', async () => {
    render(
      <NativeFormEmailComposer
        businessId="biz-1"
        responses={[{ id: 'r1', customer_email: 'ada@example.com', submission_source: 'native' }]}
      />,
    );
    fireEvent.click(screen.getByText('Email form respondents'));

    const row = await screen.findByText('ada@example.com');
    expect(row.closest('.ph-no-capture')).not.toBeNull();
  });
});

// Each entry: the file, the exact element that must carry the class, and a
// marker that the region still renders the data it is there for. The two
// assertions are independent source checks, not a containment proof — only the
// rendered-component tests above assert real DOM ancestry. If either string
// moves, the region must be re-checked by hand.
const REGIONS: Array<{ file: string; wrapper: string; renders: string }> = [
  {
    file: 'app/dashboard/customers/page.tsx',
    wrapper: '<tbody className="ph-no-capture divide-y divide-gray-50 dark:divide-gray-700">',
    renders: '{c.name || \'Unknown\'}',
  },
  {
    file: 'app/dashboard/guests/page.tsx',
    wrapper: '<tbody className="ph-no-capture divide-y divide-gray-50">',
    renders: '{g.guest_name || \'Unknown\'}',
  },
  {
    file: 'app/dashboard/reservations/page.tsx',
    wrapper: '<tbody className="ph-no-capture divide-y divide-gray-50 dark:divide-gray-700">',
    renders: '{r.guest_phone}',
  },
  {
    file: 'app/dashboard/properties/[id]/page.tsx',
    wrapper: '<tbody className="ph-no-capture divide-y divide-gray-50">',
    renders: '{r.guest_phone}',
  },
  {
    file: 'app/dashboard/tickets/page.tsx',
    wrapper: '<tbody className="ph-no-capture divide-y divide-gray-50">',
    renders: '{ticket.guest_name || \'—\'}',
  },
  {
    file: 'app/dashboard/orders/quotes/page.tsx',
    wrapper: '<div className="ph-no-capture mt-5 space-y-3">',
    renders: '{quote.customer_name || quote.customer_phone || \'Customer\'}',
  },
  {
    file: 'app/dashboard/chat/page.tsx',
    wrapper: '<div className="ph-no-capture flex-1 overflow-y-auto">',
    renders: '{conv.customer_name || conv.customer_phone}',
  },
  {
    file: 'app/dashboard/chat/page.tsx',
    wrapper: '<div className="ph-no-capture mt-1 rounded-lg border border-gray-200 bg-white shadow-sm dark:border-gray-700 dark:bg-gray-800">',
    renders: '{c.phone}',
  },
  {
    file: 'app/dashboard/polls/page.tsx',
    wrapper: '<div className="ph-no-capture max-h-60 overflow-y-auto space-y-1">',
    renders: '{c.name ? `${c.name} (${c.phone})` : c.phone}',
  },
  {
    file: 'app/dashboard/surveys/page.tsx',
    wrapper: '<div className="ph-no-capture max-h-60 overflow-y-auto space-y-1">',
    renders: '{c.name || c.phone}',
  },
  {
    file: 'app/dashboard/parties/page.tsx',
    wrapper: '<div className="ph-no-capture space-y-2">',
    renders: '{g.guest_name || \'guest\'}',
  },
  {
    file: 'app/dashboard/invoices/page.tsx',
    wrapper: '<div className="ph-no-capture rounded border border-gray-200 p-3 text-sm">',
    renders: '{priorDetails.customer_name}',
  },
  {
    file: 'components/dashboard/forms/FormSendPanel.tsx',
    wrapper: '<div className="ph-no-capture max-h-48 overflow-y-auto rounded border border-gray-200 bg-white">',
    renders: '{c.phone}',
  },
];

describe('analytics autocapture suppression — dashboard regions', () => {
  it.each(REGIONS)('$file keeps $wrapper marked', ({ file, wrapper, renders }) => {
    const source = fs.readFileSync(file, 'utf-8');
    expect(source).toContain(wrapper);
    expect(source).toContain(renders);
  });

  // The two shared address components stay covered (#1532).
  it.each([
    'components/ui/AddressAutocomplete.tsx',
    'components/ui/PlacesAutocomplete.tsx',
  ])('%s keeps the suggestion dropdown marked', (file) => {
    expect(fs.readFileSync(file, 'utf-8')).toContain('ph-no-capture');
  });
});
