// @vitest-environment jsdom
/**
 * Own number, S4 words (Owner-approved 2026-12-01): exact text, switch off and open, on the marketing pages, help,
 * the checklist and the dashboard. Pages are rendered; only the open value, the shop's number and the network are stubbed.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';

const H = vi.hoisted(() => ({
  open: false, ownNumber: false, calls: [] as string[],
  send: { status: 200, body: {} as unknown } as { status: number; body: unknown } | 'down',
  rows: {} as Record<string, unknown>,
  countries: ['Nigeria', 'United States', 'United Kingdom', 'Canada'] as string[] | 'fail',
}));
vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => H.open }));
/** Only /llms.txt reads with the service client here: the active countries, in their order. */
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ from: (table: string) => {
  const q: any = {};
  for (const m of ['select', 'eq', 'order']) q[m] = () => q;
  q.abortSignal = async () => (table === 'countries' && H.countries !== 'fail'
    ? { data: H.countries.map((name) => ({ name })), error: null } : { data: null, error: { message: 'x' } });
  return q;
} }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams(), usePathname: () => '/' }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('framer-motion', () => ({
  motion: new Proxy({}, { get: (_t, tag: string) => ({ children, className }: { children?: React.ReactNode; className?: string }) => React.createElement(tag, { className }, children) }),
  useScroll: () => ({ scrollYProgress: 0 }), useTransform: () => 0, useReducedMotion: () => true, useInView: () => true,
}));
vi.mock('@/components/marketing/AnimatedSection', () => ({ default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/app/(marketing)/white-label/DemoForm', () => ({ default: () => null }));
const business = vi.hoisted(() => ({ id: 'shop', name: 'Shop', bot_code: 'SHOP', wa_method: 'shared', country_code: 'NG', category: 'salon', metadata: {}, subscription_tier: 'free' }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => business, useCapabilities: () => ({ capabilities: ['scheduling'], hasCapability: () => true }), useRequireCapability: () => true,
}));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ rpc: async () => ({ data: null, error: null }), from: (table: string) => {
  const result = { data: H.rows[table] ?? [], error: null, count: 0 };
  const q: any = { then: (ok: (v: unknown) => unknown) => Promise.resolve(result).then(ok), single: async () => ({ ...result, data: null }), maybeSingle: async () => ({ ...result, data: H.rows[table] ?? null }) };
  for (const m of ['select', 'eq', 'neq', 'is', 'not', 'in', 'or', 'gt', 'gte', 'lte', 'lt', 'order', 'limit', 'range', 'ilike']) q[m] = () => q;
  return q;
} }) }));

import HomePage from '@/app/(marketing)/page';
import FaqPage from '@/app/(marketing)/faq/page';
import HelpPage from '@/app/(marketing)/help/page';
import DettyPage from '@/app/(marketing)/detty/page';
import WhiteLabelPage, { generateMetadata } from '@/app/(marketing)/white-label/page';
import PricingPage from '@/app/(marketing)/pricing/page';
import DashboardHelpPage from '@/app/dashboard/help/page';
import { OnboardingChecklist } from '@/components/dashboard/OnboardingChecklist';
import WhatsAppUsagePage from '@/app/dashboard/whatsapp-usage/page';
import CustomersPage from '@/app/dashboard/customers/page';
import GuestsPage from '@/app/dashboard/guests/page';
import { GET as llms } from '@/app/llms.txt/route';
import { sendFailureText, NOT_MESSAGED_YET, NOT_MESSAGED_YET_CODE, SEND_FAILED, WINDOW_CLOSED, WINDOW_CLOSED_CODE } from '@/lib/own-number-words';

const price = { free: { price: 0, feePercentage: 3, feeFlat: 0 }, growth: { price: 49, feePercentage: 1.5, feeFlat: 0 }, business: { price: 99, feePercentage: 1, feeFlat: 0 } };
const NG = { code: 'NG', name: 'Nigeria', flag: 'NG', currencyCode: 'NGN', currencySymbol: '₦', currencyLocale: 'en-NG', gateway: 'paystack', pricing: price };
const PRICING = { trialDays: 14, annualDiscountPercentage: 0, tierFees: price, categoryFees: {}, byoFeePolicy: '', country: NG, countries: [NG] };

beforeEach(() => {
  H.open = false; H.ownNumber = false; H.calls = []; H.rows = {}; H.send = { status: 200, body: { success: true } };
  H.countries = ['Nigeria', 'United States', 'United Kingdom', 'Canada'];
  localStorage.clear();
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    H.calls.push(String(url));
    if (url === '/api/own-number/open') return new Response(JSON.stringify({ open: H.open }));
    if (String(url).startsWith('/api/own-number/in-use')) return new Response(JSON.stringify({ in_use: H.ownNumber }));
    if (String(url).startsWith('/api/public/pricing')) return new Response(JSON.stringify(PRICING));
    if (url === '/api/chat/send') {
      if (H.send === 'down') throw new Error('network');
      return new Response(JSON.stringify(H.send.body), { status: H.send.status });
    }
    return new Response('{}', { status: 404 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const text = () => (document.body.textContent || '').replace(/\s+/g, ' ');
const jsonLd = () => [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => JSON.parse(s.textContent!));
/** A help answer. The public page always has it in the page; the dashboard page shows it after a click. */
function answer(question: string) {
  const details = screen.getByText(question).closest('details');
  if (details) return details.querySelector('p:last-of-type')!.textContent!;
  const button = screen.getByText(question).closest('button')!;
  fireEvent.click(button);
  return button.parentElement!.textContent!.replace(question, '').trim();
}

/** The page's own quotes are curly; the approved wording is compared without minding that. */
const straight = (s: string) => s.replace(/’/g, "'");
const MARKETING_OFF = "Not yet. Your own number is coming soon. You can't connect one yet, so there's no need to buy a new SIM. For now, customers reach you on Waaiio's shared number.";
// Shorter wording agreed by the Owner with the new pages on 2026-12-25, who also asked to keep the two fee sentences word for word.
const FEES = 'Waaiio adds no WhatsApp message fee. Your Waaiio plan and transaction fees still apply.';
const MARKETING_OPEN = `Yes, on any plan. It has to be a number that has never been on WhatsApp. You also need a Facebook business account with a card on it, because Meta bills you for the messages. ${FEES} You can also start on Waaiio's shared number.`;
const HOME_OFF = "No. Customers reach you on Waaiio's shared number. Your own number is coming soon. You can't connect one yet, so there's no need to buy a new SIM.";
const HOME_OPEN = `No. You can start on Waaiio's shared number. You can connect your own later, on any plan. It has to be a number that has never been on WhatsApp, and Meta bills you for its messages. ${FEES}`;

describe('home and FAQ (A1 to A4)', () => {
  it.each([[false, HOME_OFF], [true, HOME_OPEN]])('home, open=%s', async (open, expected) => {
    H.open = open;
    render(await HomePage());
    expect(straight(screen.getByRole('heading', { name: 'Do I need my own WhatsApp number?' }).nextElementSibling!.textContent!)).toBe(expected);
    expect(text()).not.toMatch(/Connect WhatsApp|brand-new number/);
    if (!open) expect(text()).not.toContain('on any plan');
  });

  it.each([[false, MARKETING_OFF], [true, MARKETING_OPEN]])('FAQ, open=%s: the page and the Google data say the same', async (open, expected) => {
    H.open = open;
    render(await FaqPage());
    const q = 'Can I use my own WhatsApp number?';
    const faq = jsonLd().find((d) => d['@type'] === 'FAQPage').mainEntity;
    expect(straight(faq.find((e: { name: string }) => e.name === q).acceptedAnswer.text)).toBe(expected);
    expect(straight(screen.getByText(q).closest('details')!.querySelector('p')!.textContent!)).toBe(expected);
  });
});

const HELP_OFF = { q: 'Can I connect my own WhatsApp number?', a: "You can't connect one yet. It's coming soon, so there's no need to buy a new SIM. For now, customers reach you on Waaiio's shared number with your shop link or shop code." };
const HELP_OPEN = [
  ['How do I connect my own WhatsApp number?', 'Any plan. The shop owner does this. Get a new SIM with a number that has never had WhatsApp. You also need a Facebook business account, a card on your Meta account, and a display name that matches your business name. In your dashboard, open WhatsApp Setup, choose your own number, confirm your email with the code we send, then tap "Connect with Facebook" and follow Meta\'s steps. Connect at a quiet time. You can\'t use the WhatsApp app on this number. Your Waaiio link stays the same.'],
  ['Who pays for WhatsApp messages on my own number?', 'You do, through Meta, with the card on your Meta account. Waaiio adds no WhatsApp message fee. Your Waaiio plan and transaction fees still apply. SMS, and WhatsApp alerts Waaiio sends you, are charged as before.'],
  ['What happens to my customers when I connect?', 'Your Waaiio link now opens your own number. Chats already going on the shared number can finish for up to 24 hours. Customers you are chatting with may miss your replies until they message your new number. Anyone else who looks for you on the shared number gets your link, at most once a day.'],
  ['Can I change or stop using my own number?', "Yes. Open WhatsApp Setup. We email you a code to confirm it. If you stop, your shop goes back to Waaiio's shared number and your link stays the same. If there is no shared number for your country, your number keeps working; contact Waaiio support. Receipts for payments already started are still sent for 30 days. Your number stays on your Meta account. If you can't get the code, contact Waaiio support."],
  ['What if Meta blocks my number?', "We email you, and your Waaiio link tells customers to try again later. Your shop isn't moved to the shared number automatically. Open WhatsApp Setup and choose Reconnect, or contact Waaiio support. Please share your Waaiio link, not the number itself."],
];
describe.each([
  ['public help (A5 to A11)', async () => { render(await HelpPage()); }],
  ['dashboard help (C1 to C5)', async () => { render(<DashboardHelpPage />); await waitFor(() => expect(H.calls).toContain('/api/own-number/open')); }],
])('%s', (name, show) => {
  it('off: one answer, and none of the open questions', async () => {
    await show();
    expect(answer(HELP_OFF.q)).toBe(HELP_OFF.a);
    for (const [q] of HELP_OPEN) expect(screen.queryByText(q)).toBeNull();
    expect(text()).not.toMatch(/Meta bills you/);
  });
  it('open: the five answers, in order', async () => {
    H.open = true;
    await show();
    await screen.findByText(HELP_OPEN[0][0]);
    for (const [q, a] of HELP_OPEN) expect(answer(q)).toBe(a);
    expect(screen.queryByText(HELP_OFF.q)).toBeNull();
    const order = HELP_OPEN.map(([q]) => text().indexOf(q));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
  it('the loose lines', async () => {
    await show();
    if (name.startsWith('public')) {
      expect(answer('How do bookings work?')).toMatch(/^A customer opens your link and messages you\. The bot shows your services/);
      expect(answer('How does the bot work?')).toMatch(/^When someone messages your shop, the bot works out what they want/);
      // The booking reminder job sends two, at 24 and 2 hours unless the shop changes them (words agreed 2026-12-25).
      expect(answer('Does the bot send reminders?')).toContain('Two reminders are planned before each appointment, and you can change when they go out.');
    } else {
      expect(answer('How do customers find my business?')).toBe('Share your Waaiio link or QR code from the QR Code & Link page. On Waaiio\'s shared number, customers can also send your bot code (e.g. "KINGS-CUTS").');
      expect(answer('How do bookings work?')).toMatch(/^When a customer messages you on WhatsApp, the bot shows/);
    }
  });
});

describe('fees answers (A13 to A15)', () => {
  const META = ' On your own WhatsApp number, Meta bills you for WhatsApp messages.';
  // Owner Q4 A and OQ2 (2026-12-07): in both states (interpretation I2).
  const CREDIT = " SMS, optional WhatsApp alerts, and marketing messages sent from Waaiio's number, are charged from your messaging credit.";
  it.each([false, true])('help, open=%s', async (open) => {
    H.open = open;
    render(await HelpPage());
    expect(answer('Are there any hidden fees?')).toBe(`No. You pay for your plan, our fee on each payment and your payment provider’s fee.${CREDIT}${open ? META : ''}`);
  });
  it.each([false, true])('pricing, open=%s', async (open) => {
    H.open = open;
    render(<PricingPage />);
    await screen.findByText('Are there any hidden fees?');
    await waitFor(() => expect(H.calls).toContain('/api/own-number/open'));
    if (open) await screen.findByText('Does my own WhatsApp number cost extra?');
    for (const q of ['Are there any hidden fees?', ...(open ? ['Does my own WhatsApp number cost extra?'] : [])]) fireEvent.click(screen.getByText(q));
    expect(text()).toContain(`Payment gateway fees (Paystack/Stripe/Square) are separate and are paid by your business.${CREDIT}${open ? META : ''}`);
    expect(text().includes('Waaiio adds no WhatsApp message fee. Meta bills your own card for WhatsApp messages. Your Waaiio plan and transaction fees still apply.')).toBe(open);
    expect(text().includes(META.trim())).toBe(open);
  });
});

describe('/detty (A18 to A21)', () => {
  const card = () => screen.getByRole('heading', { name: 'Your own number' }).closest('div')!.parentElement!.textContent!;
  it('off is as before', async () => {
    render(await DettyPage());
    expect(card()).toContain('Your own numberComing soonTop of the chat, when it’s ready:');
    expect(card()).toContain('Customers will message your shop’s own number.You can’t connect one yet, so there’s no need to buy a new SIM.');
    expect(text()).toContain('No. Your shop uses Waaiio’s shared number, so your own WhatsApp stays as it is.');
  });
  it('open', async () => {
    H.open = true;
    render(await DettyPage());
    expect(card()).toContain('Your own numberWorks todayTop of the chat, once Meta approves your name:');
    expect(card()).toContain('Customers message your shop’s own number.You need an email you confirm with a code from us, a new SIM, a Facebook business account and a card on your Meta account.Meta bills you for WhatsApp messages. Waaiio adds no WhatsApp message fee. Plan and transaction fees still apply.');
    expect(text()).toContain('No. Your shop starts on Waaiio’s shared number, so your own WhatsApp stays as it is. If you connect a number later, use a new SIM.');
    expect(text()).not.toMatch(/Coming soon|can’t connect one yet/);
  });
});

describe('white label (A23 to A27)', () => {
  it('off', async () => {
    render(await WhiteLabelPage());
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Bring your customers — we power the automation, under your brand.');
    expect(screen.getByText('Your Own WhatsApp Number')).toBeTruthy();
    expect(text()).toContain("Your Own WhatsApp NumberComing soon. Customers will message your own number. For now, they use Waaiio's shared number.");
    const meta = await generateMetadata();
    expect(meta.description).toBe('White label by arrangement, book a demo. Bring your customers — we power the automation, under your brand.');
    expect(meta.openGraph!.description).toBe('Branded dashboard. Your own WhatsApp number is coming soon. We handle the engine and support.');
  });
  it('open', async () => {
    H.open = true;
    render(await WhiteLabelPage());
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Bring your own WhatsApp number and your customers — we power the automation, under your brand.');
    expect(text()).toContain('Your Customers, Your WhatsAppYour customers message your own number. Once Meta approves your display name, they see it. You use your own Meta account and card.');
    const meta = await generateMetadata();
    expect(meta.description).toBe('White label by arrangement, book a demo. Bring your own WhatsApp number and your customers — we power the automation, under your brand.');
    expect(meta.openGraph!.description).toBe('Branded dashboard, your own WhatsApp number. We handle the engine and support.');
  });
  it.each([false, true])('open=%s: no badge or verified-number promise', async (open) => {
    H.open = open;
    render(await WhiteLabelPage());
    expect(text() + JSON.stringify(await generateMetadata())).not.toMatch(/verified|badge|WhatsApp Business account/i);
  });
  it('white label is by arrangement, with a way to book a demo (Owner, 2026-12-27)', async () => {
    render(await WhiteLabelPage());
    expect(text()).toContain('White label by arrangement');
    expect(text()).toContain('on the dashboard your team uses every day, by arrangement.');
    expect(text()).toContain('By arrangement, we set up a dashboard with your logo and your colors.');
    expect(text()).not.toMatch(/custom domain|stay invisible|remove all waaiio/i);
    expect(screen.getAllByRole('link', { name: 'Book a Demo' })[0].getAttribute('href')).toBe('#demo');
  });
  it('the demo form question is in plain words', () => {
    expect(readFileSync('app/(marketing)/white-label/DemoForm.tsx', 'utf8')).toContain('Do you have a WhatsApp Business account?');
  });
});

describe('/llms.txt (A28, A29)', () => {
  it('off: no catalog or own-number line', async () => {
    const body = await (await llms()).text();
    expect(body).toMatch(/^# Waaiio\n/);
    expect(body).not.toMatch(/Catalog Sync|own WhatsApp number/);
    expect(body).toContain('- **4 Countries**: Nigeria, United States, United Kingdom, Canada\n- **Email OTP Verification**');
    expect(body).toContain('across 16 industries in 4 countries.');
    expect(body).not.toMatch(/5 countries/i);
  });
  it('countries follow the active list (Owner 2026-12-07): a newly active country is named', async () => {
    H.countries = ['Nigeria', 'United States', 'United Kingdom', 'Canada', 'Kenya'];
    const body = await (await llms()).text();
    expect(body).toContain('- **5 Countries**: Nigeria, United States, United Kingdom, Canada, Kenya\n');
    expect(body).toContain('across 16 industries in 5 countries.');
  });
  it('the list cannot be read: no country lines, never a fixed list', async () => {
    H.countries = 'fail';
    const body = await (await llms()).text();
    expect(body).not.toMatch(/Countries\*\*|in \d+ countries/);
    expect(body).toContain('across 16 industries. Key differentiators');
  });
  it('open', async () => {
    H.open = true;
    const body = await (await llms()).text();
    expect(body).toContain("- **WhatsApp Catalog Sync**: Sync products to WhatsApp's native catalog (Premium, with your own WhatsApp number)\n- **Your own WhatsApp number**: Shops use Waaiio's shared number, or connect their own number with their own Meta account and card. Meta bills them for WhatsApp messages; Waaiio adds no WhatsApp message fee. Waaiio plan and transaction fees still apply.\n- **Email OTP Verification**");
  });
});

describe('set-up checklist (C6, C7)', () => {
  it.each([
    [false, "Customers use it to reach you on Waaiio's shared number. Your own number is coming soon."],
    [true, 'Customers use it to reach you on WhatsApp. You can connect your own number in WhatsApp Setup.'],
  ])('open=%s', async (open, expected) => {
    H.open = open;
    render(<OnboardingChecklist />);
    await screen.findByText('Get your shop link');
    await screen.findByText(expected);
    expect(document.querySelector('a[href="/dashboard/whatsapp/connect"]')).toBeNull();
    expect(screen.getByText('Open your shop link and send a message to see the bot respond.')).toBeTruthy();
    expect(text()).not.toMatch(/dedicated number|Connect your WhatsApp number/);
  });
});

describe('WhatsApp usage (C38, C39)', () => {
  it.each([['shared', "Waaiio's shared number"], ['dedicated', 'Your own number']])('%s', async (channel_type, label) => {
    H.rows.whatsapp_channels = { phone_number: '15550001111', display_name: 'Shop', quality_rating: null, messaging_limit: null, connection_status: 'active', channel_type };
    render(<WhatsAppUsagePage />);
    expect(await screen.findByText(label)).toBeTruthy();
    expect(text()).not.toMatch(/Provider|Meta Cloud API|shared channel|dedicated channel/i);
  });
});

describe('Customers and Guests message box (C43 to C45)', () => {
  it('the reason is named only for its own code', () => {
    expect(NOT_MESSAGED_YET).toBe("This customer hasn't messaged your new number yet.");
    expect(SEND_FAILED).toBe("We couldn't send the message. Please try again.");
    expect(WINDOW_CLOSED).toBe("WhatsApp only lets you reply within 24 hours of the customer's last message. Ask them to message you again.");
    expect(sendFailureText({ code: NOT_MESSAGED_YET_CODE })).toBe(NOT_MESSAGED_YET);
    expect(sendFailureText({ code: WINDOW_CLOSED_CODE })).toBe(WINDOW_CLOSED);
    for (const body of [null, {}, { code: 'other' }]) expect(sendFailureText(body)).toBe(SEND_FAILED);
  });
  const GUESTS = [{ guest_name: 'Ada', guest_phone: '+2348012345678', guest_email: null, date: '2026-11-01', total_amount: 0, deposit_amount: 0, status: 'confirmed', created_at: '2026-11-01T00:00:00Z', party_size: 1 }];
  async function openGuest() {
    H.rows.bookings = GUESTS; H.rows.reservations = [];
    render(<GuestsPage />);
    fireEvent.click((await screen.findAllByText('Ada'))[0]);
    fireEvent.change(await screen.findByPlaceholderText('Type a message to send via WhatsApp...'), { target: { value: 'Hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send via WhatsApp' }));
  }
  it.each(['shared', 'transfer'])('Guests, wa_method %s: the same box, never a personal WhatsApp link', async (method) => {
    business.wa_method = method;
    try {
      await openGuest();
      expect(await screen.findByText('Message sent!')).toBeTruthy();
      expect(document.body.innerHTML).not.toContain('wa.me');
      expect(screen.queryByText('Message on WhatsApp')).toBeNull();
    } finally { business.wa_method = 'shared'; }
  });
  it.each<[string, typeof H.send, string]>([
    ['not written to the new number', { status: 409, body: { code: NOT_MESSAGED_YET_CODE } }, NOT_MESSAGED_YET],
    ['reply window closed', { status: 409, body: { code: WINDOW_CLOSED_CODE } }, WINDOW_CLOSED],
    ['any other refusal', { status: 502, body: { error: 'Message was not accepted.' } }, SEND_FAILED],
    ['no readable answer', { status: 500, body: null }, SEND_FAILED],
    ['no connection', 'down', SEND_FAILED],
  ])('Guests, %s: shown, and not as sent', async (_name, send, expected) => {
    H.send = send;
    await openGuest();
    expect((await screen.findByRole('alert')).textContent).toBe(expected);
    expect(screen.queryByText('Message sent!')).toBeNull();
  });
  async function openCustomer() {
    H.rows.customer_profiles = [{ id: 'c', name: 'Ada', phone: '+2348012345678', email: null, tags: [], notes: '', total_bookings: 0, total_orders: 0, total_spent: 0, created_at: '2026-11-01T00:00:00Z' }];
    render(<CustomersPage />);
    fireEvent.click((await screen.findAllByText('Ada'))[0]);
    fireEvent.change(await screen.findByPlaceholderText('Type a message to send via WhatsApp...'), { target: { value: 'Hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send via WhatsApp' }));
  }
  it.each(['shared', 'transfer'])('Customers, wa_method %s: the same box, never a personal WhatsApp link', async (method) => {
    business.wa_method = method;
    try {
      await openCustomer();
      expect(await screen.findByText('Message sent!')).toBeTruthy();
      expect(document.body.innerHTML).not.toContain('wa.me');
    } finally { business.wa_method = 'shared'; }
  });
  it.each<[typeof H.send, string]>([
    [{ status: 409, body: { code: NOT_MESSAGED_YET_CODE } }, NOT_MESSAGED_YET],
    [{ status: 409, body: { code: WINDOW_CLOSED_CODE } }, WINDOW_CLOSED],
    [{ status: 502, body: {} }, SEND_FAILED],
    ['down', SEND_FAILED],
  ])('Customers, %j: the reason is shown', async (send, expected) => {
    H.send = send;
    await openCustomer();
    expect((await screen.findByRole('alert')).textContent).toBe(expected);
    expect(screen.queryByText('Message sent!')).toBeNull();
  });
});

/** Lines on pages too large to render here: the exact text and what it depends on. */
describe('other dashboard lines (source)', () => {
  const src = (p: string) => readFileSync(p, 'utf8');
  it('C16 to C18 QR page', () => {
    const s = src('app/dashboard/qr-code/page.tsx');
    expect(s).toContain('href="/dashboard/support"');
    expect(s).toContain('even if your WhatsApp number changes.');
    expect(s).not.toMatch(/Connect a WhatsApp number|Connect an active WhatsApp|dashboard\/whatsapp\/connect|connected WhatsApp number/);
  });
  it('C20 tooltip, C21 broadcast and C22 form errors', () => {
    expect(src('lib/tooltips.ts')).toContain("Add your services and test your bot.'");
    // C22's words moved with the publish body (#1336 S10).
    for (const p of ['app/api/broadcasts/send/route.ts', 'lib/whatsapp-forms/publish-native-form.ts']) {
      expect(src(p)).toContain(`"WhatsApp isn't connected for this business yet. Please contact support."`);
    }
  });
  it('C26, C27 parties: both tick boxes follow the shop, not wa_method', () => {
    const s = src('app/dashboard/parties/page.tsx');
    expect(s).toContain(`"Invite saved but WhatsApp isn't set up. Please contact support."`);
    expect(s.match(/buttons\{ownNumber \? '\. Meta bills you for it\.' : ', charged as a marketing message from your messaging balance\.'\} Guests who opted out/g)).toHaveLength(2);
    expect(s).toContain('useOwnNumberInUse(business.id)');
  });
  it('C28 features and C40 broadcasts', () => {
    expect(src('app/dashboard/settings/tabs/FeaturesTab.tsx')).toContain("{!ownNumber && 'Bot replies to customers are free. '}When one customer reaches");
    expect(src('app/dashboard/broadcasts/page.tsx')).toContain("non-promotional content.{ownNumber && ' Meta bills you for messages on your own number.'}");
  });
  it('C46 chat: all three sends (text, voice, new conversation) show the reason; rendered in chat-send-failure-ui.test.tsx', () => {
    const s = src('app/dashboard/chat/page.tsx');
    expect(s.match(/await noteRefusal\(res, |await noteRefusal\(sendRes, /g)).toHaveLength(3);
    expect(s.match(/noteRefusal\(null, /g)).toHaveLength(3);
    // M602: the reason is rendered through SendFailureText (the "Top up to keep replying" link; reply-usage-card.test.tsx).
    expect(s.match(/role="alert"[^>]*><SendFailureText text=\{sendError\.text\} \/>/g)).toHaveLength(2);
  });
});
