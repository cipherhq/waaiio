// @vitest-environment jsdom
/**
 * Terms page: the Owner-approved "Deliveries and riders" section (2026-12-09; point 4 reworded 2026-12-16;
 * points 2 and 4 reworded 2026-12-26, because Waaiio Delivery is not offered yet).
 * The page is rendered; IR-W61 will link customers to /terms#deliveries, so the anchor must exist.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => false }));
vi.mock('@/components/marketing/AnimatedSection', () => ({ default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> }));

import TermsPage from '@/app/(marketing)/terms/page';

const APPROVED = [
  'Waaiio is a platform that connects shops with riders and with their customers. Waaiio is not a delivery company, does not employ riders, and does not carry, hold or own any goods.',
  'Riders, including Waaiio Delivery riders where that service is offered, are independent. The shop, the rider and the customer are responsible to each other for the delivery.',
  'Waaiio is not liable for goods that are damaged, lost, stolen, late or not delivered, or for anything a rider, shop or customer does or fails to do.',
  'When a shop’s own rider takes payment in cash or by transfer at the door, it is paid directly between the customer and that rider, outside Waaiio. Where Waaiio Delivery is offered, its riders never take cash or transfers. Waaiio does not receive, hold or refund that money and is not liable for it. Waaiio may record whether it was paid, for tracking only.',
  'Any claim about damaged, lost or late goods, or about money paid at the door, must be settled between the shop, the rider and the customer.',
  'This doesn’t change your rights over payments made online through Waaiio, which are refunded online under our refund rules.',
];

describe('terms page: Deliveries and riders', () => {
  it('renders the six approved points, in order, under the #deliveries anchor inside Limitation of Liability', async () => {
    const page = await (TermsPage as unknown as () => Promise<React.ReactElement> | React.ReactElement)();
    const { container } = render(page);
    const heading = container.querySelector('#deliveries');
    expect(heading?.textContent?.trim()).toBe('Deliveries and riders');
    expect(heading?.closest('section')?.querySelector('h2')?.textContent).toBe('9. Limitation of Liability');
    const items = Array.from(heading!.nextElementSibling!.querySelectorAll('li')).map(li => li.textContent);
    expect(items).toEqual(APPROVED);
  });
});
