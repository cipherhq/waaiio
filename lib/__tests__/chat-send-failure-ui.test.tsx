// @vitest-environment jsdom
/**
 * Chat page (C46; Owner Q7 A; interpretation I3): a refused reply shows the words for its reason, under that
 * customer's conversation only, and is never added to the thread. Rendered page; only the network and the browser
 * database client are stubbed.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const H = vi.hoisted(() => ({ send: { status: 200, body: {} as unknown } as { status: number; body: unknown } | 'down', sends: 0 }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams(), usePathname: () => '/dashboard/chat' }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => ({ id: 'shop', name: 'Shop', bot_code: 'SHOP', wa_method: 'shared', country_code: 'NG', category: 'salon', metadata: {}, subscription_tier: 'free' }),
  useCapabilities: () => ({ capabilities: ['chat'], hasCapability: () => true }), useRequireCapability: () => true,
}));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => {
  const result = { data: null, error: null, count: 0 };
  const q: any = { then: (ok: (v: unknown) => unknown) => Promise.resolve({ ...result, data: [] }).then(ok), single: async () => result, maybeSingle: async () => result };
  for (const m of ['select', 'eq', 'neq', 'is', 'not', 'in', 'or', 'gt', 'gte', 'lte', 'lt', 'order', 'limit', 'range', 'ilike']) q[m] = () => q;
  const channel: any = { on: () => channel, subscribe: () => channel };
  return { from: () => q, rpc: async () => result, channel: () => channel, removeChannel: () => {}, auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) } };
} }));

import ChatPage from '@/app/dashboard/chat/page';

const ADA = '2348012345678';
const now = '2026-12-07T10:00:00Z';
const LIST = {
  conversations: [{ id: 'c1', business_id: 'shop', customer_phone: ADA, customer_name: 'Ada', status: 'open', escalated_from_step: null, escalated_at: null, last_message_at: now, created_at: now, assigned_to: null, assigned_at: null }],
  messages: [{ id: 'm1', business_id: 'shop', customer_phone: ADA, customer_name: 'Ada', direction: 'inbound', message_text: 'Hello there', is_read: true, staff_id: null, conversation_id: 'c1', created_at: now }],
};

beforeEach(() => {
  H.sends = 0;
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = String(url);
    if (u.startsWith('/api/chat/list')) return new Response(JSON.stringify(LIST));
    if (u === '/api/chat/send') {
      H.sends++;
      if (H.send === 'down') throw new Error('network');
      return new Response(JSON.stringify(H.send.body), { status: H.send.status });
    }
    return new Response('{}');
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const NOT_YET = "This customer hasn't messaged your new number yet.";
const WINDOW = "WhatsApp only lets you reply within 24 hours of the customer's last message. Ask them to message you again.";
const GENERIC = "We couldn't send the message. Please try again.";

async function reply(text: string) {
  render(<ChatPage />);
  fireEvent.click((await screen.findAllByText('Ada'))[0]);
  const box = await screen.findByPlaceholderText('Type a message...');
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: 'Enter' });
  await waitFor(() => expect(H.sends).toBe(1));
}

describe('Chat: a refused reply', () => {
  it.each<[string, typeof H.send, string]>([
    ['1. not written to the new number', { status: 409, body: { code: 'customer_not_on_new_number', error: NOT_YET } }, NOT_YET],
    ['2. reply window closed', { status: 409, body: { code: 'reply_window_closed', error: WINDOW } }, WINDOW],
    ['3. any other refusal', { status: 500, body: { error: 'Internal server error' } }, GENERIC],
    ['3. not accepted', { status: 502, body: { error: 'Message was not accepted. Please try again.' } }, GENERIC],
    ['3. no connection', 'down', GENERIC],
  ])('%s: shows its words and adds nothing to the thread', async (_name, send, expected) => {
    H.send = send;
    await reply('Are you coming today?');
    expect((await screen.findByRole('alert')).textContent).toBe(expected);
    // Still in the reply box for another try, but never shown as a sent message.
    expect(screen.queryAllByText('Are you coming today?').map((e) => e.tagName)).toEqual(['TEXTAREA']);
  });
  it('a reply that is sent shows no failure words', async () => {
    H.send = { status: 200, body: { success: true, message: { ...LIST.messages[0], id: 'm2', direction: 'outbound', message_text: 'On my way' } } };
    await reply('On my way');
    await waitFor(() => expect(screen.queryAllByText('On my way').some((e) => e.tagName !== 'TEXTAREA')).toBe(true));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
