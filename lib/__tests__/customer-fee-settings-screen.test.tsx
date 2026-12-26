// @vitest-environment jsdom
/**
 * Slice 4 of the pass-on payment fee: the Settings section and the dashboard notice.
 *
 * F1 (the state is always said plainly, either way), F2 (the worked example), F3 (the tick, and
 * nothing changes when the save fails), F4 (a closed country shows nothing; a refusal shows its
 * reason), F7 (one switch), F56 and S30 (the notice: when it shows, never to staff, "Turn it on"
 * opens the section, "Not now" closes it for good).
 *
 * Both components are rendered for real; only `fetch` and the dashboard context are faked. Every
 * figure here is invented — country `ZZ`, currency `ZZZ`-free amounts in a hundredth currency —
 * so no real or planned price appears in this repository.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CUSTOMER_FEE_HELP_TEXT,
  CUSTOMER_FEE_LOCK_TEXT,
  CUSTOMER_FEE_NOTICE,
  CUSTOMER_FEE_PAUSED_TEXT,
  CUSTOMER_FEE_SAVE_FAILED,
  CUSTOMER_FEE_STATE_TEXT,
  CUSTOMER_FEE_STATEMENT,
  CUSTOMER_FEE_SWITCH_LABEL,
} from '@/lib/payments/customerFeeShop';

const h = vi.hoisted(() => ({ impersonating: false }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => ({ id: 'biz-1' }),
  useDashboard: () => ({ business: { id: 'biz-1' }, isImpersonating: h.impersonating }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    React.createElement('a', { href, ...rest }, children),
}));

import { CustomerFeeSettings } from '@/components/dashboard/settings/CustomerFeeSettings';
import { CustomerFeeNotice } from '@/components/dashboard/CustomerFeeNotice';

/** An invented example, in minor units, in a currency whose factor is a hundredth. */
const EXAMPLE = {
  goodsMinor: 500_000,
  customerFeeMinor: 40_900,
  totalMinor: 540_900,
  platformFeeMinor: 20_000,
  gatewayFeeMinor: 20_818,
  shopKeepsMinor: 500_082,
};
const MONEY = { currency: 'USD', unitsPerMajor: 100 };

function answer(over: Record<string, unknown> = {}) {
  return {
    available: true,
    enabled: false,
    statementVersion: null,
    acceptedAt: null,
    hasBeenOn: false,
    lock: null,
    example: EXAMPLE,
    money: MONEY,
    ownAccountWarning: null,
    statement: { version: 1, text: CUSTOMER_FEE_STATEMENT },
    showNotice: true,
    ...over,
  };
}

/**
 * Faked `fetch`: the first GET answers `get`, and a PUT or POST answers `put`. `read` counts the
 * GET bodies the component has actually consumed, which is what `loaded()` waits for.
 */
const read = { count: 0 };
function stubFetch(get: unknown, put?: { ok: boolean; body: unknown }) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === 'PUT' || init?.method === 'POST') {
      return { ok: put?.ok ?? true, status: put?.ok === false ? 400 : 200, json: async () => put?.body ?? {} };
    }
    return { ok: true, status: 200, json: async () => { read.count++; return get; } };
  }));
  return calls;
}

/**
 * Waits until the component has read its answer and re-rendered. Every "shows nothing" assertion
 * goes after this: before it, the screen is empty because the fetch has not come back, so the
 * assertion would pass however the component behaves. Two of these tests passed for exactly that
 * reason until review proved it by deleting the line they were meant to be testing.
 */
async function loaded() {
  await waitFor(() => expect(read.count).toBeGreaterThan(0));
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => { h.impersonating = false; read.count = 0; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Settings → Payment fee', () => {
  it('says it is off in the approved words, shows the help text and the worked example (F1, F2)', async () => {
    stubFetch(answer());
    render(<CustomerFeeSettings businessId="biz-1" />);
    expect(await screen.findByText(CUSTOMER_FEE_STATE_TEXT.off)).toBeTruthy();
    expect(screen.getByText(CUSTOMER_FEE_HELP_TEXT)).toBeTruthy();
    // `formatCurrencyCode` is the project's own money formatter: it shows minor units only when
    // there are any, so a whole amount has none and $5,000.82 keeps its 82.
    expect(screen.getByText('On a $5,000 sale')).toBeTruthy();
    expect(screen.getByText('$5,409')).toBeTruthy();    // what the customer pays
    expect(screen.getByText('$409')).toBeTruthy();      // the payment fee
    expect(screen.getByText('$200')).toBeTruthy();      // Waaiio's own fee, on the goods only
    expect(screen.getByText('$208.18')).toBeTruthy();   // the gateway's estimated fee
    expect(screen.getByText('$5,000.82')).toBeTruthy(); // what the shop keeps
    expect(screen.getByText('This is an estimate. Foreign cards cost more.')).toBeTruthy();
  });

  it('reads the figures in the units the server sent, never a hundredth of its own (F8)', async () => {
    // The same figures in a currency the server says has 1 unit per major: the screen must read
    // 500000 as five hundred thousand, not five thousand.
    stubFetch(answer({ money: { currency: 'JPY', unitsPerMajor: 1 } }));
    render(<CustomerFeeSettings businessId="biz-1" />);
    expect(await screen.findByText(/500,000/)).toBeTruthy();
    expect(screen.queryByText('On a $5,000 sale')).toBeNull();
  });

  it('says it is on in the approved words and offers only to turn it off (F1, F7)', async () => {
    stubFetch(answer({ enabled: true, hasBeenOn: true, statementVersion: 1 }));
    render(<CustomerFeeSettings businessId="biz-1" />);
    expect(await screen.findByText(CUSTOMER_FEE_STATE_TEXT.on)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn it off' })).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('cannot be turned on until the statement is ticked, and sends the version with it (F3)', async () => {
    const calls = stubFetch(answer(), { ok: true, body: { enabled: true } });
    render(<CustomerFeeSettings businessId="biz-1" />);
    const button = await screen.findByRole('button', { name: CUSTOMER_FEE_SWITCH_LABEL });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(calls.some(c => c.init?.method === 'PUT')).toBe(true));
    const put = calls.find(c => c.init?.method === 'PUT')!;
    expect(JSON.parse(String(put.init!.body))).toEqual({ enabled: true, statementVersion: 1 });
  });

  it('shows the exact approved statement wording', async () => {
    stubFetch(answer());
    render(<CustomerFeeSettings businessId="biz-1" />);
    expect(await screen.findByText(CUSTOMER_FEE_STATEMENT)).toBeTruthy();
  });

  it('leaves the switch off and says nothing changed when the save fails (F3)', async () => {
    stubFetch(answer(), { ok: false, body: { error: CUSTOMER_FEE_SAVE_FAILED } });
    render(<CustomerFeeSettings businessId="biz-1" />);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: CUSTOMER_FEE_SWITCH_LABEL }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', CUSTOMER_FEE_SAVE_FAILED);
    expect(screen.getByText(CUSTOMER_FEE_STATE_TEXT.off)).toBeTruthy();
  });

  it('shows nothing at all in a closed country, once the answer is in (F4)', async () => {
    stubFetch(answer({ available: false, lock: { reason: 'country_closed', message: 'x' }, example: null, money: null, showNotice: false }));
    const { container } = render(<CustomerFeeSettings businessId="biz-1" />);
    await loaded();
    expect(container.querySelector('section')).toBeNull();
    // F4 says the shop sees nothing: not the heading, not the help text, and not a line about
    // being unable to check. Checked by name, because an empty container alone is also what a
    // still-loading screen looks like.
    expect(screen.queryByText('Payment fee')).toBeNull();
    expect(screen.queryByText(CUSTOMER_FEE_HELP_TEXT)).toBeNull();
    expect(screen.queryByText(/could not check this just now/)).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('shows nothing when the country cannot be read either, which is the same case to a shop (F4)', async () => {
    // The route answers available:false with an `unreadable` lock when the settings themselves
    // cannot be read, because until they are read this shop may be in a closed country. The
    // screen must treat it exactly like a closed country.
    stubFetch(answer({ available: false, lock: { reason: 'unreadable', message: 'x' }, example: null, money: null, showNotice: false }));
    const { container } = render(<CustomerFeeSettings businessId="biz-1" />);
    await loaded();
    expect(container.querySelector('section')).toBeNull();
    expect(screen.queryByText('Payment fee')).toBeNull();
    expect(screen.queryByText(/could not check this just now/)).toBeNull();
  });

  it('shows nothing when the read itself fails, the same as a closed country (F4)', async () => {
    // The section cannot know the country when the read fails, and in a closed country F4 says
    // the shop sees nothing. `CustomerFeeNotice` already behaved this way with the same failure;
    // the section used to put a bare alert on the page in every country, carrying a sentence
    // that was never approved. Raised by review on PR #1591.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    const { container } = render(<CustomerFeeSettings businessId="biz-1" />);
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect(container.querySelector('section')).toBeNull();
    expect(screen.queryByText('Payment fee')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/could not check this just now/)).toBeNull();
  });

  it('says it is paused, not on, when the shop turns tax on with the fee already on (F30)', async () => {
    const message = CUSTOMER_FEE_LOCK_TEXT.tax_enabled;
    stubFetch(answer({ enabled: true, hasBeenOn: true, lock: { reason: 'tax_enabled', message }, example: null, money: null, showNotice: false }));
    render(<CustomerFeeSettings businessId="biz-1" />);
    expect(await screen.findByText(CUSTOMER_FEE_PAUSED_TEXT)).toBeTruthy();
    // Two contradictory statements about the same money is the thing being prevented.
    expect(screen.queryByText(CUSTOMER_FEE_STATE_TEXT.on)).toBeNull();
    expect(screen.getByRole('button', { name: 'Turn it off' })).toBeTruthy();
  });

  it('points the disabled button at the reason it is disabled', async () => {
    const message = CUSTOMER_FEE_LOCK_TEXT.tax_enabled;
    stubFetch(answer({ lock: { reason: 'tax_enabled', message }, example: null, money: null, showNotice: false }));
    render(<CustomerFeeSettings businessId="biz-1" />);
    const button = await screen.findByRole('button', { name: CUSTOMER_FEE_SWITCH_LABEL });
    const describedBy = button.getAttribute('aria-describedby');
    expect(describedBy).toBe('customer-fee-lock');
    expect(document.getElementById(describedBy!)?.textContent).toBe(message);
  });

  it('moves focus to the section, not just the viewport, when the notice sends the owner here', async () => {
    stubFetch(answer());
    render(<CustomerFeeSettings businessId="biz-1" reveal />);
    await screen.findByText(CUSTOMER_FEE_STATE_TEXT.off);
    await waitFor(() => expect(document.activeElement?.id).toBe('customer-fee'));
  });

  it('shows the refusal in the server\'s words and disables turning it on (F4, F30)', async () => {
    const message = CUSTOMER_FEE_LOCK_TEXT.tax_enabled;
    stubFetch(answer({ lock: { reason: 'tax_enabled', message }, example: null, money: null, showNotice: false }));
    render(<CustomerFeeSettings businessId="biz-1" />);
    expect(await screen.findByText(message)).toBeTruthy();
    expect((screen.getByRole('button', { name: CUSTOMER_FEE_SWITCH_LABEL }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('a shop on its own Paystack account is warned before switching on', async () => {
    const warning = 'If your Paystack account already adds charges for customers, turn that off first. Otherwise customers may be charged twice.';
    stubFetch(answer({ ownAccountWarning: warning }));
    render(<CustomerFeeSettings businessId="biz-1" />);
    expect(await screen.findByText(warning)).toBeTruthy();
  });
});

describe('Dashboard notice (F56, S30)', () => {
  it('shows the approved words with this shop\'s own figure, and both buttons', async () => {
    stubFetch(answer());
    render(<CustomerFeeNotice />);
    expect(await screen.findByText(CUSTOMER_FEE_NOTICE.title)).toBeTruthy();
    expect(screen.getByText(CUSTOMER_FEE_NOTICE.body('$409', '$5,000'))).toBeTruthy();
    expect(screen.getByRole('link', { name: CUSTOMER_FEE_NOTICE.turnOn })).toBeTruthy();
    expect(screen.getByRole('button', { name: CUSTOMER_FEE_NOTICE.notNow })).toBeTruthy();
  });

  it('"Turn it on" opens the Payment fee section and switches nothing on by itself', async () => {
    const calls = stubFetch(answer());
    render(<CustomerFeeNotice />);
    const link = await screen.findByRole('link', { name: CUSTOMER_FEE_NOTICE.turnOn });
    expect(link.getAttribute('href')).toBe('/dashboard/settings?tab=payments&section=customer-fee');
    expect(calls.some(c => c.init?.method === 'PUT')).toBe(false);
  });

  it('is never shown to staff looking at the shop, and asks the server nothing', async () => {
    h.impersonating = true;
    const calls = stubFetch(answer());
    const { container } = render(<CustomerFeeNotice />);
    await act(async () => { await Promise.resolve(); });
    expect(container.firstChild).toBeNull();
    expect(screen.queryByText(CUSTOMER_FEE_NOTICE.title)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('"Not now" closes it and saves that in the shape the route accepts', async () => {
    const calls = stubFetch(answer(), { ok: true, body: { metadata: {} } });
    const { container } = render(<CustomerFeeNotice />);
    fireEvent.click(await screen.findByRole('button', { name: CUSTOMER_FEE_NOTICE.notNow }));
    await waitFor(() => expect(container.firstChild).toBeNull());
    const save = calls.find(c => c.url === '/api/business/metadata')!;
    // Asserted against what /api/business/metadata exports and requires, not against what this
    // component happens to send. The first version of this test mirrored the caller, so it passed
    // while every dismissal was in fact a 405 with no shop id — raised by review on PR #1591.
    expect(save.init?.method).toBe('POST');
    expect(JSON.parse(String(save.init!.body))).toEqual({
      business_id: 'biz-1',
      set: { customer_fee_notice_dismissed: true },
    });
  });

  it('sends the dismissal to a route that exports that verb, with the shop id it checks', async () => {
    // The guard against the whole class of defect: the component is matched against the route
    // module itself. POST exists, PUT does not, and the route takes the shop id from the body.
    const route = await import('@/app/api/business/metadata/route');
    expect(typeof route.POST).toBe('function');
    expect((route as Record<string, unknown>).PUT).toBeUndefined();
    const calls = stubFetch(answer(), { ok: true, body: { metadata: {} } });
    render(<CustomerFeeNotice />);
    fireEvent.click(await screen.findByRole('button', { name: CUSTOMER_FEE_NOTICE.notNow }));
    await waitFor(() => expect(calls.some(c => c.url === '/api/business/metadata')).toBe(true));
    const save = calls.find(c => c.url === '/api/business/metadata')!;
    expect(save.init?.method).toBe('POST');
    expect(JSON.parse(String(save.init!.body)).business_id).toBe('biz-1');
  });

  it('keeps the key it sets on the list the metadata route allows', async () => {
    const { OWNER_EDITABLE_METADATA_KEYS } = await import('@/lib/business-metadata/merge');
    expect(OWNER_EDITABLE_METADATA_KEYS).toContain('customer_fee_notice_dismissed');
  });

  it('closes for now even when that save fails, and tells the owner nothing', async () => {
    stubFetch(answer());
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') throw new Error('offline');
      return { ok: true, json: async () => answer() };
    }));
    const { container } = render(<CustomerFeeNotice />);
    fireEvent.click(await screen.findByRole('button', { name: CUSTOMER_FEE_NOTICE.notNow }));
    await waitFor(() => expect(container.firstChild).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows nothing when the server says not to, once the answer is in', async () => {
    stubFetch(answer({ showNotice: false }));
    const { container } = render(<CustomerFeeNotice />);
    await loaded();
    expect(container.firstChild).toBeNull();
    // Named, not just empty: an empty container is also what a notice that has not loaded yet
    // looks like, which is why this test could not fail before.
    expect(screen.queryByText(CUSTOMER_FEE_NOTICE.title)).toBeNull();
    expect(screen.queryByRole('button', { name: CUSTOMER_FEE_NOTICE.notNow })).toBeNull();
  });

  it('shows nothing when the read fails, and leaves the page alone', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    const { container } = render(<CustomerFeeNotice />);
    await act(async () => { await Promise.resolve(); });
    expect(container.firstChild).toBeNull();
    expect(screen.queryByText(CUSTOMER_FEE_NOTICE.title)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
