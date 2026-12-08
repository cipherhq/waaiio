// @vitest-environment jsdom
/**
 * The "New Refund Request" email to the shop owner shows the customer's name and
 * reason as plain text: anything typed by the customer is escaped before it goes
 * into the email's HTML. Rendered with the real notifyOwnerGeneric; only the email
 * client, the dashboard notification and the merchant alert queue are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: h.sendEmail }));
vi.mock('@/lib/merchant-notifications/alerts', () => ({ queueMerchantAlert: vi.fn(async () => 0) }));
vi.mock('@/lib/bot/flows/shared/notifications', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/bot/flows/shared/notifications')>()),
  createNotification: vi.fn(async () => undefined),
}));

import { handleRefundRequest } from '@/lib/bot/handlers/refund-request';

const TYPED_NAME = '<b>Ann</b> <img src="https://example.test/x.png">';
const TYPED_REASON = 'Late <a href="https://example.test/pay">Pay here</a> & "quoted" <script>x()</script>';

function supabaseFor() {
  const answers: Record<string, unknown> = {
    refund_requests: null, // no open request
    profiles: { first_name: TYPED_NAME, last_name: null },
    whatsapp_config: null,
  };
  const chain = (table: string): Record<string, unknown> => {
    const c: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'in', 'or', 'order', 'limit', 'insert']) c[m] = vi.fn(() => c);
    c.maybeSingle = vi.fn(async () => ({ data: answers[table] ?? null, error: null }));
    c.single = vi.fn(async () => ({
      data: table === 'businesses'
        ? { phone: null, owner_id: 'owner-1', wa_method: 'shared', whatsapp_channel_id: null, subscription_tier: 'starter', metadata: null, profiles: { email: 'owner@example.test', phone: null } }
        : { id: 'new-request' },
      error: null,
    }));
    return c;
  };
  return { from: vi.fn((t: string) => chain(t)), rpc: vi.fn(async () => ({ data: { success: true }, error: null })) };
}

const session = {
  id: 's1', user_id: 'u1', business_id: 'biz-1', current_step: 'refund_reason', version: 1,
  session_data: { refund_selected: { id: 'pay-1', amount: 5000, currency: 'NGN', refundAmount: 0, businessId: 'biz-1', bookingId: null } },
};

describe('New Refund Request email: customer text is escaped', () => {
  beforeEach(() => { h.sendEmail.mockClear(); });

  it('renders the typed name and reason as text, with no markup from the customer', async () => {
    await handleRefundRequest(supabaseFor() as never, {} as never, async () => {}, structuredClone(session) as never, '+2348000000000', TYPED_REASON, 'en');
    await vi.waitFor(() => expect(h.sendEmail).toHaveBeenCalledTimes(1));
    const { to, html } = (h.sendEmail.mock.calls[0] as unknown as [{ to: string; html: string }])[0];
    expect(to).toBe('owner@example.test');

    const doc = new DOMParser().parseFromString(html, 'text/html');
    // Nothing the customer typed became an element.
    expect(doc.querySelector('a[href="https://example.test/pay"]')).toBeNull();
    expect(doc.querySelector('img[src="https://example.test/x.png"]')).toBeNull();
    expect(doc.querySelector('script')).toBeNull();
    expect(doc.querySelector('strong b')).toBeNull();
    // It is shown exactly as typed, as text.
    expect(doc.body.textContent).toContain(TYPED_NAME);
    expect(doc.body.textContent).toContain(`Reason: ${TYPED_REASON}`);
    expect(html).toContain('&lt;a href=&quot;https://example.test/pay&quot;&gt;Pay here&lt;/a&gt; &amp; &quot;quoted&quot;');
  });

  it('plain text is unchanged', async () => {
    await handleRefundRequest(supabaseFor() as never, {} as never, async () => {}, structuredClone(session) as never, '+2348000000000', 'Item arrived damaged', 'en');
    await vi.waitFor(() => expect(h.sendEmail).toHaveBeenCalledTimes(1));
    const { html } = (h.sendEmail.mock.calls[0] as unknown as [{ html: string }])[0];
    expect(new DOMParser().parseFromString(html, 'text/html').body.textContent).toContain('Reason: Item arrived damaged');
  });
});
