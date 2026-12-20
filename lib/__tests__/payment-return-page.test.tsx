/**
 * Payment return page: when the ticket button is shown.
 *
 * Renders the real server page with the real reference resolver on an
 * in-memory database. Only provider reconciliation is mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';

const H = vi.hoisted(() => ({ db: null as unknown, reconcile: vi.fn() }));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => H.db }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/payments/reconcile', () => ({ reconcilePayment: H.reconcile }));

const BIZ = '11111111-1111-4111-8111-111111111111';
const TICKET_HREF = 'href="/tickets/TK-ABCDEF123"';

function seed(gateway: string, gatewayReference: string, channel = 'web', metadata: Record<string, unknown> = {}): MemoryDb {
  const db = createMemoryDb({
    payments: [{
      id: 'p1', gateway, gateway_reference: gatewayReference, status: 'success', amount: 5000, booking_id: 'b1',
      business_id: BIZ, metadata,
      created_at: '2026-11-01T00:00:00Z',
      businesses: { phone: '2348099999999', name: 'Biz', country_code: 'NG', subscription_tier: 'free' },
    }],
    bookings: [{ id: 'b1', reference_code: 'WA-TK-1234', channel, flow_type: 'ticketing', guest_phone: '2348011111111' }],
    event_tickets: [{ booking_id: 'b1', ticket_code: 'TK-ABCDEF123' }],
    businesses: [{ id: BIZ, assigned_channel_id: null, whatsapp_channel_id: null }],
    whatsapp_channels: [
      { id: 'c2', phone_number: '2348000000001', channel_type: 'shared', country_code: 'NG', is_active: true, business_id: null, shared_routing_priority: 0 },
      { id: 'c1', phone_number: '2348000000000', channel_type: 'shared', country_code: 'NG', is_active: true, business_id: null, shared_routing_priority: 100 },
    ],
  });
  H.db = db;
  return db;
}

async function render(ref: string): Promise<string> {
  const { default: Page } = await import('@/app/payment-success/page');
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ ref }) }));
}

beforeEach(() => {
  H.reconcile.mockReset().mockResolvedValue({ lifecycle: { status: 'completed' } });
});

describe('ticket button', () => {
  it.each(['paystack', 'flutterwave', 'paypal', 'square'])('%s return by order reference: confirmed, no ticket link', async gateway => {
    seed(gateway, 'WA-TK-1234');
    const html = await render('WA-TK-1234');
    expect(html).toContain('Your payment is confirmed. Confirmation sent to your email.');
    expect(html).not.toContain('/tickets/');
    expect(H.reconcile).toHaveBeenCalledTimes(1);
  });

  it('return through the booking lookup: confirmed, no ticket link', async () => {
    seed('stripe', 'cs_test_a1B2c3D4');
    const html = await render('WA-TK-1234');
    expect(html).toContain('Your payment is confirmed. Confirmation sent to your email.');
    expect(html).not.toContain('/tickets/');
  });

  it('return through the metadata lookup: confirmed, no ticket link', async () => {
    const db = seed('stripe', 'cs_test_a1B2c3D4', 'web', { reference_code: 'cs_other_reference' });
    db.tables.bookings[0].reference_code = 'WA-TK-9999';
    const html = await render('cs_other_reference');
    expect(html).toContain('Your payment is confirmed. Confirmation sent to your email.');
    expect(html).not.toContain('/tickets/');
  });

  it('Stripe return by checkout session: ticket link', async () => {
    seed('stripe', 'cs_test_a1B2c3D4');
    const html = await render('cs_test_a1B2c3D4');
    expect(html).toContain(TICKET_HREF);
    expect(html).toContain('View Your Tickets');
    expect(H.reconcile).toHaveBeenCalledTimes(1);
  });

  it('Stripe return by checkout session: no ticket link until confirmed', async () => {
    H.reconcile.mockResolvedValue({ lifecycle: { status: 'processing' } });
    seed('stripe', 'cs_test_a1B2c3D4');
    expect(await render('cs_test_a1B2c3D4')).not.toContain('/tickets/');
  });

  it('WhatsApp ticket purchase: no button, as before', async () => {
    seed('stripe', 'cs_test_a1B2c3D4', 'whatsapp');
    expect(await render('cs_test_a1B2c3D4')).not.toContain('/tickets/');
  });

  it.each(['WA-TK-1234', 'cs_test_a1B2c3D4'])('Return to WhatsApp is unchanged (%s)', async ref => {
    seed('stripe', 'cs_test_a1B2c3D4');
    expect(await render(ref)).toContain('href="https://wa.me/2348000000000"');
  });
});
