// @vitest-environment jsdom
/**
 * #1336 F9, S14: the missing-forms banner, rendered. Only the network is stubbed. Plus a source check that the
 * WhatsApp connect page and the Forms page render it with the signed-in shop's id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { FormsMissingBanner, FORMS_MISSING_POLL_MS, FORMS_MISSING_POLLS, FORMS_MISSING_WORDS, refreshFormsMissing } from '@/components/dashboard/FormsMissingBanner';

const WORDS = "Some of your WhatsApp forms couldn't be set up again after your number was reconnected. Our team has been told and will finish them.";
const biz = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const fetchMock = vi.fn();
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
/** Let the fetch promise chain settle. */
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)); });

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('FormsMissingBanner', () => {
  it('uses the Owner-approved words exactly', () => {
    expect(FORMS_MISSING_WORDS).toBe(WORDS);
  });
  it('renders exactly the approved words when the server says missing: true', async () => {
    fetchMock.mockResolvedValue(reply({ missing: true }));
    const { container } = render(<FormsMissingBanner businessId={biz} />);
    const banner = await screen.findByRole('status');
    expect(banner.textContent).toBe(WORDS);
    expect(container.textContent).toBe(WORDS);
  });
  it('calls /api/whatsapp/forms-missing?businessId=<id> with no-store', async () => {
    fetchMock.mockResolvedValue(reply({ missing: false }));
    render(<FormsMissingBanner businessId={biz} />);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(`/api/whatsapp/forms-missing?businessId=${biz}`, { cache: 'no-store' });
  });
  it.each([
    ['missing: false', () => fetchMock.mockResolvedValue(reply({ missing: false }))],
    ['a non-ok reply', () => fetchMock.mockResolvedValue(reply({ missing: true }, 503))],
    ['a 403 reply', () => fetchMock.mockResolvedValue(reply({ error: 'Forbidden' }, 403))],
    ['a fetch error', () => fetchMock.mockRejectedValue(new Error('offline'))],
    ['a non-boolean missing', () => fetchMock.mockResolvedValue(reply({ missing: 'yes' }))],
  ])('renders nothing for %s', async (_name, arrange) => {
    arrange();
    const { container } = render(<FormsMissingBanner businessId={biz} />);
    await settle();
    expect(fetchMock).toHaveBeenCalled();
    expect(container.innerHTML).toBe('');
    expect(screen.queryByRole('status')).toBeNull();
  });
  it('asks again and clears when the shop changes', async () => {
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    fetchMock.mockImplementation(async (url: string) => reply({ missing: url.includes(biz) }));
    const { container, rerender } = render(<FormsMissingBanner businessId={biz} />);
    await screen.findByRole('status');
    rerender(<FormsMissingBanner businessId={other} />);
    await waitFor(() => expect(container.innerHTML).toBe(''));
    expect(fetchMock).toHaveBeenLastCalledWith(`/api/whatsapp/forms-missing?businessId=${other}`, { cache: 'no-store' });
  });
});

describe('FormsMissingBanner keeps itself current (Codex P2 on #1339)', () => {
  const tick = async () => { act(() => { vi.advanceTimersByTime(FORMS_MISSING_POLL_MS); }); await settle(); };
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] }); });

  it('checks again every 2 minutes and clears once the forms are finished', async () => {
    fetchMock.mockResolvedValue(reply({ missing: true }));
    const { container } = render(<FormsMissingBanner businessId={biz} />);
    await screen.findByRole('status');
    fetchMock.mockResolvedValue(reply({ missing: false }));
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.innerHTML).toBe('');
  });

  it('stops polling after 30 minutes', async () => {
    fetchMock.mockResolvedValue(reply({ missing: false }));
    render(<FormsMissingBanner businessId={biz} />);
    await settle();
    for (let i = 0; i < FORMS_MISSING_POLLS + 5; i++) await tick();
    expect(FORMS_MISSING_POLL_MS * FORMS_MISSING_POLLS).toBe(30 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(1 + FORMS_MISSING_POLLS);
  });

  it('checks again when the tab is shown again', async () => {
    fetchMock.mockResolvedValue(reply({ missing: false }));
    render(<FormsMissingBanner businessId={biz} />);
    await settle();
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a Reconnect on the page shows the banner at once and restarts the 30 minutes', async () => {
    fetchMock.mockResolvedValue(reply({ missing: false }));
    const { container } = render(<FormsMissingBanner businessId={biz} />);
    await settle();
    for (let i = 0; i < FORMS_MISSING_POLLS; i++) await tick();
    const before = fetchMock.mock.calls.length;
    fetchMock.mockResolvedValue(reply({ missing: true }));
    act(() => { refreshFormsMissing(); });
    await screen.findByRole('status');
    expect(container.textContent).toBe(WORDS);
    await tick();
    expect(fetchMock.mock.calls.length).toBe(before + 2);
  });

  it('stops everything when it is removed', async () => {
    fetchMock.mockResolvedValue(reply({ missing: false }));
    const { unmount } = render(<FormsMissingBanner businessId={biz} />);
    await settle();
    unmount();
    await tick();
    act(() => { refreshFormsMissing(); document.dispatchEvent(new Event('visibilitychange')); });
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('pages render the banner with the shop id (source check)', () => {
  it.each(['app/dashboard/whatsapp/connect/page.tsx', 'app/dashboard/forms/page.tsx'])('%s', file => {
    const source = readFileSync(path.join(process.cwd(), file), 'utf8');
    expect(source).toMatch(/import \{ FormsMissingBanner(, refreshFormsMissing)? \} from '@\/components\/dashboard\/FormsMissingBanner';/);
    expect(source).toMatch(/<FormsMissingBanner businessId=\{business\.id\}/);
  });
  it('the connect page refreshes the banner right after a successful Reconnect', () => {
    const source = readFileSync(path.join(process.cwd(), 'app/dashboard/whatsapp/connect/page.tsx'), 'utf8');
    expect(source).toMatch(/setNotice\('Your number was reconnected\.'\);\s+await load\(\);\s+\/\/[^\n]*\n\s+refreshFormsMissing\(\);\s+return;/);
  });
});
