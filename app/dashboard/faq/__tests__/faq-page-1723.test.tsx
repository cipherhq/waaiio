// @vitest-environment jsdom
/**
 * #1723 F12–F15, F20, F23, F24: the dashboard FAQ page after FAQs moved to the shop's web page.
 * Rendered page with the FAQ API stood in by fetch. Also covers the other surfaces whose words
 * changed: the sidebar link and its hover title, the AI Settings switch and the weekly tip.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  business: {} as Row,
  faqs: [] as Row[],
  calls: [] as Array<{ method: string; body: Row }>,
  aiRow: null as Row | null,
  aiWrites: [] as Row[],
}));

vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => state.business,
  useDashboard: () => ({ business: state.business, allBusinesses: [state.business], switchingBusiness: false, switchBusiness: vi.fn() }),
  useCapabilities: () => ({ capabilities: state.business.capabilities, hasCapability: (c: string) => (state.business.capabilities as string[]).includes(c) }),
  useIsReseller: () => false,
}));
vi.mock('next/link', () => ({ default: ({ children, href, ...props }: React.PropsWithChildren<{ href: string }>) => <a href={href} {...props}>{children}</a> }));
// eslint-disable-next-line @next/next/no-img-element -- a plain stand-in for next/image in jsdom
vi.mock('next/image', () => ({ default: ({ alt = '', ...props }: Record<string, unknown>) => <img alt={String(alt)} {...props} /> }));
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard', useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { signOut: vi.fn().mockResolvedValue({}) },
    from: () => {
      const c: Record<string, unknown> = {};
      c.select = () => c; c.eq = () => c;
      c.limit = async () => ({ data: state.aiRow ? [state.aiRow] : [], error: null });
      c.update = (payload: Row) => { state.aiWrites.push(payload); return { eq: async () => ({ error: null }) }; };
      c.insert = (payload: Row) => { state.aiWrites.push(payload); return { select: async () => ({ data: [{ id: 'new' }] }) }; };
      return c;
    },
  }),
}));
vi.mock('@/hooks/useChatUnreadCount', () => ({ useChatUnreadCount: () => 0 }));
vi.mock('@/hooks/useAlertUnreadCount', () => ({ useAlertUnreadCount: () => 0 }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: null }) }));
vi.mock('@/components/dashboard/ThemeToggle', () => ({ ThemeToggle: () => <div /> }));

import FAQPage from '../page';
import { Sidebar } from '@/components/dashboard/Sidebar';
import AISettingsPage from '@/app/dashboard/ai-settings/page';
import { PAGE_TOOLTIPS } from '@/lib/tooltips';
import { generateRecommendations } from '@/lib/intelligence/recommendations';

const HOURS = {
  sunday: { open: '10:00', close: '14:00' },
  monday: { open: '09:00', close: '17:00' },
  wednesday: { open: '09:00', close: '17:00', closed: true },
};

function baseBusiness(over: Row = {}): Row {
  return {
    id: 'biz-1', name: 'Scent House', slug: 'scent-house', category: 'retail', subscription_tier: 'growth',
    logo_url: null, bot_code: 'SCENT', timezone: 'Africa/Lagos', status: 'active', messaging_suspended: false,
    address: '12 Allen Ave', city: 'Ikeja', operating_hours: HOURS, country_code: 'NG', payment_channels: null,
    metadata: {}, capabilities: ['ordering'], ...over,
  };
}

function faqRow(over: Row = {}): Row {
  return { id: 'faq-1', business_id: 'biz-1', question: 'Do you deliver?', answer: 'Yes.', keywords: ['deliver', 'shipping'], sort_order: 0, is_active: true, hit_count: 987654, created_at: '2026-12-01', ...over };
}

beforeEach(() => {
  localStorage.clear();
  Object.assign(state, { business: baseBusiness(), faqs: [], calls: [], aiRow: null, aiWrites: [] });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (method !== 'GET') state.calls.push({ method, body });
    const payload = url.startsWith('/api/faq') && method === 'GET' ? { faqs: state.faqs } : { faq: {} };
    return new Response(JSON.stringify(payload), { status: 200 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function renderPage() {
  render(<FAQPage />);
  await screen.findByRole('heading', { level: 1 });
}

const suggestionCards = () => {
  const heading = screen.queryByRole('heading', { name: 'Suggested FAQs' });
  if (!heading) return [];
  return [...heading.parentElement!.querySelectorAll('h4')].map(h => h.closest('div')!);
};
const suggestion = (question: string) => suggestionCards().find(card => card.querySelector('h4')!.textContent === question);

describe('#1723 F12–F15: page wording', () => {
  it('title, subtitle and help box say FAQs show on the shop\'s web page', async () => {
    await renderPage();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('FAQs');
    expect(screen.getByText("Answers to common questions, shown on your shop's web page.")).toBeTruthy();
    const helpText = await screen.findByText("Add answers to common questions. They show at the bottom of your shop's web page.");
    // The help box title, next to its text.
    expect(helpText.parentElement!.querySelector('p')!.textContent).toBe('FAQs');
    expect(document.body.textContent).not.toMatch(/FAQ Bot|Auto-Replies|Auto-respond|auto-respond/);
  });

  it('empty state wording', async () => {
    await renderPage();
    expect(screen.getByText("No FAQs yet. Add your first question and answer to show it on your shop's web page.")).toBeTruthy();
  });

  it('no hits badge or keyword chips on list cards', async () => {
    state.faqs = [faqRow()];
    await renderPage();
    await screen.findByText('Do you deliver?');
    expect(document.body.textContent).not.toMatch(/hits|987654/);
    expect(screen.queryByText('deliver')).toBeNull();
    expect(screen.queryByText('shipping')).toBeNull();
  });

  it('the add form: new placeholder and Active wording, no Keywords field', async () => {
    await renderPage();
    fireEvent.click(screen.getAllByRole('button', { name: '+ Add FAQ' })[0]);
    expect(screen.getByPlaceholderText("The answer customers will see on your shop's web page...")).toBeTruthy();
    expect(screen.getByText("Show this question on your shop's web page")).toBeTruthy();
    expect(screen.queryByText('Keywords')).toBeNull();
    expect(screen.queryByText(/These help match customer messages/)).toBeNull();
  });

  it('the edit form: no Hit Count panel, and saving keeps the stored keywords', async () => {
    state.faqs = [faqRow()];
    await renderPage();
    fireEvent.click(await screen.findByText('Do you deliver?'));
    expect(screen.queryByText('Hit Count')).toBeNull();
    expect(screen.queryByText(/Times this FAQ auto-responded/)).toBeNull();
    fireEvent.change(screen.getByDisplayValue('Yes.'), { target: { value: 'Yes, in Lagos.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(state.calls).toHaveLength(1));
    expect(state.calls[0]).toEqual({ method: 'PUT', body: expect.objectContaining({ id: 'faq-1', answer: 'Yes, in Lagos.', keywords: ['deliver', 'shipping'], isActive: true }) });
  });
});

describe('#1723 F20: the Active switch when adding', () => {
  async function addWith(switchOff: boolean) {
    await renderPage();
    fireEvent.click(screen.getAllByRole('button', { name: '+ Add FAQ' })[0]);
    fireEvent.change(screen.getByPlaceholderText('e.g., What are your hours?'), { target: { value: 'Do you gift wrap?' } });
    fireEvent.change(screen.getByPlaceholderText("The answer customers will see on your shop's web page..."), { target: { value: 'Yes.' } });
    if (switchOff) {
      const row = screen.getByText("Show this question on your shop's web page").closest('div')!.parentElement!;
      fireEvent.click(within(row).getByRole('button'));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Add FAQ' }));
    await waitFor(() => expect(state.calls).toHaveLength(1));
    return state.calls[0];
  }

  it('switch off: the add request sends isActive false', async () => {
    expect(await addWith(true)).toEqual({ method: 'POST', body: expect.objectContaining({ question: 'Do you gift wrap?', isActive: false, keywords: [] }) });
  });

  it('switch left on: isActive true', async () => {
    expect((await addWith(false)).body.isActive).toBe(true);
  });
});

describe('#1723 F23: suggestions filled from the shop\'s settings', () => {
  it('every detail set: exactly Hours, Location and Payment with the exact texts, no chips, no old cards', async () => {
    await renderPage();
    expect(suggestionCards().map(c => c.querySelector('h4')!.textContent)).toEqual(['What are your hours?', 'Where are you located?', 'How can I pay?']);
    expect(suggestion('What are your hours?')!.querySelector('p')!.textContent).toBe('Monday: 09:00 - 17:00\nWednesday: Closed\nSunday: 10:00 - 14:00');
    expect(suggestion('Where are you located?')!.querySelector('p')!.textContent).toBe('We are located at 12 Allen Ave, Ikeja.');
    expect(suggestion('How can I pay?')!.querySelector('p')!.textContent).toBe('You can pay by card, bank transfer, USSD or QR code.');
    expect(document.body.textContent).not.toMatch(/How do I book\?|cancellation policy/i);
    for (const card of suggestionCards()) expect(card.querySelectorAll('span.rounded-full')).toHaveLength(0);
    expect(screen.getByText('One-click add common questions pre-filled with your business info.')).toBeTruthy();
  });

  it('no address: no Location; no hours: no Hours; nothing qualifies: no block at all', async () => {
    state.business = baseBusiness({ address: '  ' });
    await renderPage();
    expect(suggestion('Where are you located?')).toBeUndefined();
    expect(suggestion('What are your hours?')).toBeDefined();
    cleanup();
    state.business = baseBusiness({ operating_hours: {} });
    await renderPage();
    expect(suggestion('What are your hours?')).toBeUndefined();
    cleanup();
    state.business = baseBusiness({ operating_hours: null, address: '', capabilities: ['scheduling'] });
    await renderPage();
    expect(screen.queryByRole('heading', { name: 'Suggested FAQs' })).toBeNull();
    expect(screen.queryByText('One-click add common questions pre-filled with your business info.')).toBeNull();
  });

  it('payment list: a stored list without transfer still lists bank transfer; a US shop lists card only', async () => {
    state.business = baseBusiness({ payment_channels: ['card', 'ussd'] });
    await renderPage();
    expect(suggestion('How can I pay?')!.querySelector('p')!.textContent).toBe('You can pay by card, bank transfer or USSD.');
    cleanup();
    state.business = baseBusiness({ country_code: 'US' });
    await renderPage();
    expect(suggestion('How can I pay?')!.querySelector('p')!.textContent).toBe('You can pay by card.');
    cleanup();
    state.business = baseBusiness({ country_code: 'GH' });
    await renderPage();
    expect(suggestion('How can I pay?')!.querySelector('p')!.textContent).toBe('You can pay by card, bank transfer, USSD or mobile money.');
  });

  it('(r5) no payment capability: no Payment card even with payment_channels null; ordering gets the list', async () => {
    state.business = baseBusiness({ capabilities: ['scheduling', 'chat'], payment_channels: null });
    await renderPage();
    expect(suggestion('How can I pay?')).toBeUndefined();
    cleanup();
    for (const cap of ['payment', 'ticketing', 'crowdfunding']) {
      state.business = baseBusiness({ capabilities: [cap] });
      await renderPage();
      expect(suggestion('How can I pay?')).toBeDefined();
      cleanup();
    }
  });

  it('(r5) no country_code: lists the Nigerian methods, like the Payments tab', async () => {
    state.business = baseBusiness({ country_code: null });
    await renderPage();
    expect(suggestion('How can I pay?')!.querySelector('p')!.textContent).toBe('You can pay by card, bank transfer, USSD or QR code.');
  });

  it('(r5) an existing "What are your hours?" shows as Already added, with no second add', async () => {
    state.faqs = [faqRow({ question: 'What are your hours?', answer: 'Old hours' })];
    await renderPage();
    await screen.findByText('Old hours');
    const card = suggestion('What are your hours?')!;
    expect(within(card).getByText('Already added')).toBeTruthy();
    expect(within(card).queryByRole('button', { name: '+ Add This FAQ' })).toBeNull();
  });

  it('(r5) location: a city already in the address is not repeated (case-insensitive)', async () => {
    state.business = baseBusiness({ address: '12 Allen Ave, lagos', city: 'Lagos' });
    await renderPage();
    expect(suggestion('Where are you located?')!.querySelector('p')!.textContent).toBe('We are located at 12 Allen Ave, lagos.');
    cleanup();
    state.business = baseBusiness({ city: '' });
    await renderPage();
    expect(suggestion('Where are you located?')!.querySelector('p')!.textContent).toBe('We are located at 12 Allen Ave.');
  });

  it('(r5) one click saves the text as shown, with no keywords; a later hours change does not alter it', async () => {
    await renderPage();
    fireEvent.click(within(suggestion('What are your hours?')!).getByRole('button', { name: '+ Add This FAQ' }));
    await waitFor(() => expect(state.calls).toHaveLength(1));
    const saved = state.calls[0].body;
    expect(saved).toEqual({ businessId: 'biz-1', question: 'What are your hours?', answer: 'Monday: 09:00 - 17:00\nWednesday: Closed\nSunday: 10:00 - 14:00', keywords: [] });
    // The merchant later changes their hours: the saved FAQ is the merchant's own text and stays as saved.
    cleanup();
    state.faqs = [faqRow({ question: saved.question, answer: saved.answer as string })];
    state.business = baseBusiness({ operating_hours: { monday: { open: '08:00', close: '12:00' } } });
    await renderPage();
    const listCard = (await screen.findAllByText('What are your hours?')).find(el => el.tagName === 'H3')!.closest('div.cursor-pointer')!;
    expect(listCard.textContent).toContain('Monday: 09:00 - 17:00');
    expect(state.calls).toHaveLength(1);
  });
});

describe('#1723 F23: suggestion cards show the whole answer (coordinator, 2027-01-01)', () => {
  it('a Monday-to-Sunday hours suggestion shows all seven days, not cut to three lines', async () => {
    const day = { open: '09:00', close: '17:00' };
    state.business = baseBusiness({ operating_hours: { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day, saturday: day, sunday: day } });
    await renderPage();
    const preview = suggestion('What are your hours?')!.querySelector('p')!;
    expect(preview.textContent!.split('\n')).toHaveLength(7);
    expect(preview.textContent).toContain('Sunday: 09:00 - 17:00');
    expect(preview.className).not.toMatch(/line-clamp/);
  });
});

describe('#1723 F23: a suggested FAQ that fails to save (Graphify on #1806)', () => {
  const hours = () => within(suggestion('What are your hours?')!).getByRole('button', { name: '+ Add This FAQ' });
  function stubFetch(post: () => Promise<Response>, list: () => Promise<Response> = async () => new Response(JSON.stringify({ faqs: state.faqs }), { status: 200 })) {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if ((init?.method || 'GET') !== 'GET') { state.calls.push({ method: init!.method!, body: JSON.parse(String(init!.body)) }); return post(); }
      return list();
    }));
  }

  it.each([
    ['the server refuses it', async () => new Response(JSON.stringify({ error: 'nope' }), { status: 500 })],
    ['the request fails', async () => { throw new TypeError('offline'); }],
  ])('tells the owner when %s, as a failed manual save does, and keeps the suggestion offered', async (_l, post) => {
    const alert = vi.fn();
    vi.stubGlobal('alert', alert);
    stubFetch(post as () => Promise<Response>);
    await renderPage();
    fireEvent.click(hours());
    await waitFor(() => expect(alert).toHaveBeenCalledWith('Failed to save FAQ. Please try again.'));
    expect(state.calls).toHaveLength(1);
    await waitFor(() => expect((hours() as HTMLButtonElement).disabled).toBe(false));
  });

  it('keeps the add button busy until the list has reloaded, so one suggestion cannot be saved twice', async () => {
    let releaseList: (() => void) | null = null;
    let posted = false;
    stubFetch(
      async () => { posted = true; return new Response(JSON.stringify({ faq: {} }), { status: 200 }); },
      () => posted
        ? new Promise<Response>(resolve => { releaseList = () => resolve(new Response(JSON.stringify({ faqs: [faqRow({ question: 'What are your hours?' })] }), { status: 200 })); })
        : Promise.resolve(new Response(JSON.stringify({ faqs: [] }), { status: 200 })),
    );
    await renderPage();
    fireEvent.click(hours());
    await waitFor(() => expect(releaseList).not.toBeNull());
    // Saved, list not back yet: the button is still disabled, and a second click sends nothing.
    expect((hours() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(hours());
    expect(state.calls).toHaveLength(1);
    await act(async () => { releaseList!(); });
    await waitFor(() => expect(within(suggestion('What are your hours?')!).queryByRole('button', { name: '+ Add This FAQ' })).toBeNull());
    expect(state.calls).toHaveLength(1);
  });
});

describe('#1723 F24: note when FAQs show nowhere', () => {
  const NOTE = "Your shop page is switched off, so customers can't see these yet.";

  it.each([
    ['with FAQs', [faqRow()]],
    ['with no FAQs (empty state)', []],
  ])('shown for an active, not-suspended business whose shop page switch is off, %s', async (_l, faqs) => {
    state.faqs = faqs as Row[];
    state.business = baseBusiness({ metadata: { web_shop_enabled: false } });
    await renderPage();
    expect(screen.getByText(NOTE)).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('FAQs');
  });

  it.each([
    ['switch missing', {}],
    ['switch on', { metadata: { web_shop_enabled: true } }],
    ['messaging suspended', { metadata: { web_shop_enabled: false }, messaging_suspended: true }],
    ['status pending', { metadata: { web_shop_enabled: false }, status: 'pending' }],
  ])('not shown when %s', async (_l, over) => {
    state.business = baseBusiness(over as Row);
    await renderPage();
    expect(screen.queryByText(NOTE)).toBeNull();
  });
});

describe('#1723 F15: the other surfaces', () => {
  const TOOLTIP = "Add common questions and answers. They show on your shop's web page.";

  it('the page tooltip has the new text, and the sidebar link "FAQs" shows it as its hover title', async () => {
    expect(PAGE_TOOLTIPS.faq).toBe(TOOLTIP);
    render(<Sidebar />);
    const link = (await screen.findAllByRole('link')).find(a => a.getAttribute('href') === '/dashboard/faq')!;
    expect(link).toBeDefined();
    expect(link.textContent).toContain('FAQs');
    expect(link.textContent).not.toContain('Auto-Replies');
    expect(link.getAttribute('title')).toBe(TOOLTIP);
  });

  it('AI Settings has no "FAQ Answers" switch, and saving still sends the stored faq_enabled', async () => {
    state.aiRow = { id: 'cfg-1', faq_enabled: false };
    render(<AISettingsPage />);
    await screen.findByText('Knowledge Responses');
    expect(screen.queryByText('FAQ Answers')).toBeNull();
    expect(screen.queryByText(/auto-replies/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save Settings' }));
    await waitFor(() => expect(state.aiWrites).toHaveLength(1));
    expect(state.aiWrites[0].faq_enabled).toBe(false);
  });

  it('the weekly escalation tip no longer mentions FAQ', async () => {
    const sessions = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, is_active: false, session_data: { escalated_to_human: i < 3 } }));
    const chain = (table: string): Record<string, unknown> => {
      const c: Record<string, unknown> = {};
      for (const k of ['select', 'eq', 'gte', 'lte', 'in', 'order', 'limit', 'neq', 'not', 'is']) c[k] = () => c;
      c.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: table === 'bot_sessions' ? sessions : [], error: null }).then(resolve);
      return c;
    };
    const recs = await generateRecommendations({ from: chain } as unknown as SupabaseClient, 'biz-1');
    const tip = recs.find(r => r.id === 'reduce-escalation')!;
    expect(tip.description).toBe('3 of 10 conversations this week were escalated. Review your bot keywords to handle common questions automatically.');
  });
});
