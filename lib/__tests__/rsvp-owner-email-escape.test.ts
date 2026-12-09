// @vitest-environment jsdom
/**
 * The "New RSVP Response" email to the host shows the guest's name as plain text: it is
 * escaped before it goes into the email HTML. Normal text, emoji and accents are unchanged.
 *
 * Runs the real BotService RSVP button path and the real notifyOwnerGeneric; only the email
 * client, the merchant alert queue and BotService's unrelated start-up dependencies are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: h.sendEmail }));
vi.mock('@/lib/merchant-notifications/alerts', () => ({ queueMerchantAlert: vi.fn(async () => 0) }));
vi.mock('@/lib/bot/flows/executor', () => ({ FlowExecutor: class { execute = vi.fn(async () => undefined); } }));
vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn(async () => []) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimitAsync: vi.fn(async () => ({ allowed: true })) }));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: vi.fn(async () => ({ bot_rate_limit_per_minute: 30 })) }));
vi.mock('@/lib/bot/launch-optin', () => ({ handleLaunchOptIn: vi.fn(async () => false) }));
vi.mock('@/lib/bot/translations', () => ({ createOverridesLoader: () => ({ get: async () => ({}), empty: {} }), runWithTranslationOverrides: (_x: unknown, fn: () => unknown) => fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { BotService } from '@/lib/bot/bot.service';

const INVITE_ID = '00000000-0000-4000-a000-000000000042';

function harness(guestName: string, eventName: string) {
  const rows: Record<string, unknown> = {
    platform_settings: { value: false },
    // An event (not party) invite: the RSVP button saves the answer and tells the host.
    event_invites: { party_id: null, event_id: 'event-1', business_id: 'business', guest_name: guestName, guest_phone: '15551234567', invite_token: 'a'.repeat(24), businesses: { subscription_tier: 'business' } },
    events: { name: eventName },
  };
  const db = {
    rpc: vi.fn(async () => ({ data: null, error: null })),
    from: (table: string) => {
      // notifyOwnerGeneric's owner lookup is the only businesses query that selects the owner's profile.
      let ownerLookup = false;
      const data = () => table === 'businesses'
        ? (ownerLookup ? { phone: null, owner_id: 'owner-1', wa_method: 'shared', whatsapp_channel_id: null, subscription_tier: 'business', metadata: null, profiles: { email: 'host@example.test', phone: null } } : null)
        : rows[table] ?? null;
      const q: Record<string, unknown> = {};
      for (const m of ['eq', 'neq', 'not', 'or', 'in', 'is', 'order', 'limit', 'gte', 'lt', 'update', 'insert', 'upsert']) q[m] = () => q;
      q.select = (cols: string) => { if (table === 'businesses' && /profiles:owner_id/.test(cols)) ownerLookup = true; return q; };
      q.single = async () => ({ data: data(), error: null });
      q.maybeSingle = async () => ({ data: data(), error: null });
      q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: data(), error: null }).then(resolve);
      return q;
    },
  };
  const sender = { sendText: vi.fn(async () => ({ success: true })), bindBusiness: vi.fn() };
  const intelligence = { isTimedOut: () => ({ timedOut: false }), containsProfanity: () => false };
  return new BotService(db as never, sender as never, {} as never, intelligence as never);
}

async function sentEmail() {
  await vi.waitFor(() => expect(h.sendEmail).toHaveBeenCalledTimes(1));
  const { to, html } = (h.sendEmail.mock.calls[0] as unknown as [{ to: string; html: string }])[0];
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return { to, html, doc, text: doc.body.textContent ?? '' };
}

beforeEach(() => { h.sendEmail.mockClear(); });

describe('New RSVP Response email: guest name is escaped', () => {
  it('renders a typed name with markup as text', async () => {
    const typed = '<b>Ann</b> <img src="https://example.test/x.png"> <script>x()</script>';
    await harness(typed, 'Summer Gala').handleMessage('15551234567', `rsvp_yes_${INVITE_ID}`, 'text');
    const { to, html, doc, text } = await sentEmail();
    expect(to).toBe('host@example.test');
    expect(doc.querySelector('b')).toBeNull();
    expect(doc.querySelector('img[src="https://example.test/x.png"]')).toBeNull();
    expect(doc.querySelector('script')).toBeNull();
    expect(text).toContain(`${typed} has accepted ✅ your invitation to Summer Gala.`);
    expect(html).toContain('&lt;b&gt;Ann&lt;/b&gt; &lt;img src=&quot;https://example.test/x.png&quot;&gt;');
    // Our own markup is still there.
    expect(doc.querySelector('h2')?.textContent).toBe('New RSVP Response');
    expect(doc.querySelector('strong')?.textContent).toBe('Summer Gala');
  });

  it('normal text, emoji and accents are unchanged', async () => {
    await harness('Chiọma Ébùn 💃', 'Àṣẹ Party 🎉').handleMessage('15551234567', `rsvp_no_${INVITE_ID}`, 'text');
    const { html } = await sentEmail();
    expect(html).toContain('<p>Chiọma Ébùn 💃 has declined ❌ your invitation to <strong>Àṣẹ Party 🎉</strong>.</p>');
  });
});
