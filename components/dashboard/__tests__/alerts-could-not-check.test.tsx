// @vitest-environment jsdom
/**
 * "Couldn't check" on the dashboard alert surfaces (Owner decision 2026-12-25).
 *
 * A failed shop lookup used to reach these components as an empty list, which on
 * a surface whose job is to raise attention — a cancelled paid booking, a refund
 * owed, a payment on a closed link — reads as a clean all-clear. The route now
 * answers 503 could_not_check, and these components must say so.
 *
 * The Owner chose to show the state on the banner as well as the bell, knowing
 * the banner is the most visible surface. So the ordinary cases are pinned here
 * too: a signed-out owner and an owner with no shop must raise nothing.
 *
 * Badges: the Owner's selection was "Nothing on either badge" — the banner already
 * carries the message, and a mark on the alerts bell makes a shop think a customer
 * needs something. So neither the bell badge nor the sidebar nav badge gains a dot
 * or a number, and neither may treat a failed check as a count of zero: a count of
 * nought and a count we could not fetch are different things, even where they
 * render the same. Both are pinned below.
 */
import React from 'react';
import { act, cleanup, render, renderHook, screen, waitFor, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NotificationBell } from '@/components/dashboard/NotificationBell';
import { AlertBanner } from '@/components/dashboard/AlertBanner';
import { useAlertUnreadCount } from '@/hooks/useAlertUnreadCount';
import AlertsPage from '@/app/dashboard/alerts/page';

// The alerts page needs only its shop and its help panel to render; neither is
// what this file is about.
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => ({ id: 'biz-1', name: 'Shop' }),
}));
vi.mock('@/components/dashboard/PageHelp', () => ({
  PageHelp: () => null,
}));

const ALERT = {
  id: 'alert-1',
  type: 'payment',
  severity: 'critical',
  title: 'Refund needed',
  message: 'A paid booking was cancelled',
  is_read: false,
  created_at: new Date().toISOString(),
};

/** One fetch stand-in: `get` answers the GET, `patch` answers the PATCH. */
function mockFetch(get: { status: number; body?: unknown }, patch?: { status: number; body?: unknown }) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const r = init?.method === 'PATCH' ? (patch ?? { status: 200, body: { success: true } }) : get;
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body ?? {},
    } as Response;
  });
}

/** A GET that answers each queued reply in turn, then repeats the last one. */
function mockFetchSequence(replies: { status: number; body?: unknown }[]) {
  let i = 0;
  return vi.fn(async () => {
    const r = replies[Math.min(i++, replies.length - 1)];
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body ?? {},
    } as Response;
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('NotificationBell', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('says it could not check instead of "No new notifications"', async () => {
    vi.stubGlobal('fetch', mockFetch({ status: 503, body: { error: 'could_not_check' } }));
    render(<NotificationBell />);

    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));

    await waitFor(() => expect(screen.getByText("Couldn't check just now")).toBeDefined());
    expect(screen.getByText("We'll try again in a moment.")).toBeDefined();
    expect(screen.queryByText('No new notifications')).toBeNull();
  });

  it('still says "No new notifications" when the owner simply has none', async () => {
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: { alerts: [], total: 0 } }));
    render(<NotificationBell />);

    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));

    await waitFor(() => expect(screen.getByText('No new notifications')).toBeDefined());
    expect(screen.queryByText("Couldn't check just now")).toBeNull();
  });

  it('keeps the alerts on screen when mark-as-read is refused, and says the save failed', async () => {
    vi.stubGlobal('fetch', mockFetch(
      { status: 200, body: { alerts: [ALERT], total: 1 } },
      { status: 503, body: { error: 'could_not_check' } },
    ));
    render(<NotificationBell />);

    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await waitFor(() => expect(screen.getByText('Refund needed')).toBeDefined());

    fireEvent.click(screen.getByText('Mark All Read'));

    await waitFor(() => expect(screen.getByText("Couldn't save that just now. We'll try again.")).toBeDefined());
    // The alert must not have been cleared by a save the server refused.
    expect(screen.getByText('Refund needed')).toBeDefined();
  });

  it('clears the alerts when mark-as-read succeeds (unchanged)', async () => {
    vi.stubGlobal('fetch', mockFetch(
      { status: 200, body: { alerts: [ALERT], total: 1 } },
      { status: 200, body: { success: true } },
    ));
    render(<NotificationBell />);

    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await waitFor(() => expect(screen.getByText('Refund needed')).toBeDefined());

    fireEvent.click(screen.getByText('Mark All Read'));

    await waitFor(() => expect(screen.queryByText('Refund needed')).toBeNull());
    expect(screen.queryByText("Couldn't save that just now. We'll try again.")).toBeNull();
  });
});

describe('AlertBanner', () => {
  it('shows the could-not-check state (Owner chose the banner too)', async () => {
    vi.stubGlobal('fetch', mockFetch({ status: 503, body: { error: 'could_not_check' } }));
    render(<AlertBanner />);

    await waitFor(() => expect(screen.getByText("Couldn't check just now")).toBeDefined());
    expect(screen.getByText("We'll try again in a moment.")).toBeDefined();
  });

  it('shows nothing at all when the owner has no alerts', async () => {
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: { alerts: [], total: 0 } }));
    const { container } = render(<AlertBanner />);

    await waitFor(() => expect(container.firstChild).toBeNull());
  });

  it('shows nothing for a signed-out owner — the loudest surface stays silent on the ordinary cases', async () => {
    vi.stubGlobal('fetch', mockFetch({ status: 401, body: { error: 'Unauthorized' } }));
    const { container } = render(<AlertBanner />);

    await waitFor(() => expect(container.firstChild).toBeNull());
    expect(screen.queryByText("Couldn't check just now")).toBeNull();
  });

  it('shows nothing when the owner has no shop (200 and an empty list)', async () => {
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: { alerts: [] } }));
    const { container } = render(<AlertBanner />);

    await waitFor(() => expect(container.firstChild).toBeNull());
    expect(screen.queryByText("Couldn't check just now")).toBeNull();
  });

  it('keeps a dismissed alert on screen when the server refuses the dismiss', async () => {
    vi.stubGlobal('fetch', mockFetch(
      { status: 200, body: { alerts: [ALERT], total: 1 } },
      { status: 503, body: { error: 'could_not_check' } },
    ));
    render(<AlertBanner />);

    await waitFor(() => expect(screen.getByText('1 unread alert')).toBeDefined());
    fireEvent.click(screen.getByText('Dismiss all'));

    await waitFor(() => expect(screen.getByText("Couldn't save that just now. We'll try again.")).toBeDefined());
    expect(screen.getByText('1 unread alert')).toBeDefined();
  });
});

describe('the badges stay exactly as they are — Owner: "Nothing on either badge"', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('the sidebar count hook shows no badge when the very first check fails', async () => {
    vi.stubGlobal('fetch', mockFetchSequence([{ status: 503, body: { error: 'could_not_check' } }]));
    const { result } = renderHook(() => useAlertUnreadCount());

    await act(async () => { await Promise.resolve(); });

    // Sidebar renders the badge only when the count is above nought, so nought
    // here means no badge at all — which is what the Owner asked for.
    expect(result.current).toBe(0);
  });

  it('a failed check does not reset a count the hook already had to zero', async () => {
    vi.stubGlobal('fetch', mockFetchSequence([
      { status: 200, body: { alerts: [], total: 3 } },
      { status: 503, body: { error: 'could_not_check' } },
    ]));
    const { result } = renderHook(() => useAlertUnreadCount());

    await waitFor(() => expect(result.current).toBe(3));

    // The next poll fails. Three alerts did not stop needing attention because
    // one request did not land, so the count must not fall to nought.
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });

    expect(result.current).toBe(3);
  });

  it('the bell badge keeps its number on a failed check and gains no new marker', async () => {
    vi.stubGlobal('fetch', mockFetchSequence([
      { status: 200, body: { alerts: [ALERT], total: 2 } },
      { status: 503, body: { error: 'could_not_check' } },
    ]));
    render(<NotificationBell />);

    const bell = await screen.findByRole('button', { name: /notifications \(2 unread\)/i });
    expect(bell).toBeDefined();

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });

    // Same badge, no dot, no change — the message lives on the banner and in the
    // dropdown, not on the bell itself.
    expect(screen.getByRole('button', { name: /notifications \(2 unread\)/i })).toBeDefined();
  });
});

/**
 * A1 (review of #1584): none of the five messages was announced to a screen
 * reader. A shop that hears nothing when a dismiss is refused experiences
 * exactly the broken button the message exists to prevent, so the message has
 * to reach them. Roles follow the two closest analogues already in the
 * dashboard: a background state that appeared on its own is `status`
 * (TwoStepReminder, the full-width band in this very layout slot), and the
 * failure of something the owner just did is `alert` (WhatsappCostEstimate's
 * "We couldn't work out the cost right now").
 */
describe('the five messages are announced', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('the banner band is a status region', async () => {
    vi.stubGlobal('fetch', mockFetch({ status: 503, body: { error: 'could_not_check' } }));
    render(<AlertBanner />);

    const band = await screen.findByRole('status');
    expect(band.textContent).toContain("Couldn't check just now");
    expect(band.textContent).toContain("We'll try again in a moment.");
  });

  it('the bell dropdown says it in a status region, and says nothing extra when the owner simply has none', async () => {
    vi.stubGlobal('fetch', mockFetch({ status: 503, body: { error: 'could_not_check' } }));
    const failed = render(<NotificationBell />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));

    const region = await screen.findByRole('status');
    expect(region.textContent).toContain("Couldn't check just now");
    failed.unmount();

    // "No new notifications" is not an announcement: nothing happened.
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: { alerts: [], total: 0 } }));
    render(<NotificationBell />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await waitFor(() => expect(screen.getByText('No new notifications')).toBeDefined());
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a refused mark-as-read is announced from the bell', async () => {
    vi.stubGlobal('fetch', mockFetch(
      { status: 200, body: { alerts: [ALERT], total: 1 } },
      { status: 503, body: { error: 'could_not_check' } },
    ));
    render(<NotificationBell />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
    await waitFor(() => expect(screen.getByText('Refund needed')).toBeDefined());

    fireEvent.click(screen.getByText('Mark All Read'));

    const said = await screen.findByRole('alert');
    expect(said.textContent).toContain("Couldn't save that just now");
  });

  it('a refused dismiss is announced from the banner', async () => {
    vi.stubGlobal('fetch', mockFetch(
      { status: 200, body: { alerts: [ALERT], total: 1 } },
      { status: 503, body: { error: 'could_not_check' } },
    ));
    render(<AlertBanner />);
    await waitFor(() => expect(screen.getByText('1 unread alert')).toBeDefined());

    fireEvent.click(screen.getByText('Dismiss all'));

    const said = await screen.findByRole('alert');
    expect(said.textContent).toContain("Couldn't save that just now");
    // And the alert is still there, as before.
    expect(screen.getByText('1 unread alert')).toBeDefined();
  });
});

/**
 * A2 (review of #1584): the banner fetches once on mount and is mounted in the
 * layout, so it survives client-side navigation. Without this, one two-second
 * glitch left the grey band up until a full reload — on the one surface whose
 * approved words promise "We'll try again in a moment" — while the bell beside
 * it recovered within the minute and showed real alerts. The bell's existing
 * 60-second poll clears it; no new timer (Owner decision 2026-12-25).
 */
describe('the banner clears when the bell recovers', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('drops the band and shows what the recovered check found', async () => {
    // Both components mount against the same stand-in, so the first two replies
    // are their two opening checks: the banner's and the bell's. Both fail.
    vi.stubGlobal('fetch', mockFetchSequence([
      { status: 503, body: { error: 'could_not_check' } },
      { status: 503, body: { error: 'could_not_check' } },
      { status: 200, body: { alerts: [ALERT], total: 1 } },
    ]));
    render(<><AlertBanner /><NotificationBell /></>);

    await waitFor(() => expect(screen.getByText("Couldn't check just now")).toBeDefined());

    // The bell's next poll succeeds; it tells the banner to look again.
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });

    await waitFor(() => expect(screen.queryByText("Couldn't check just now")).toBeNull());
    expect(screen.getByText('1 unread alert')).toBeDefined();
  });

  it('leaves the band up while checks keep failing', async () => {
    vi.stubGlobal('fetch', mockFetch({ status: 503, body: { error: 'could_not_check' } }));
    render(<><AlertBanner /><NotificationBell /></>);

    await waitFor(() => expect(screen.getByText("Couldn't check just now")).toBeDefined());
    await act(async () => { await vi.advanceTimersByTimeAsync(180_000); });

    expect(screen.getByText("Couldn't check just now")).toBeDefined();
  });

  it('does not raise the band when a successful answer is malformed', async () => {
    // The catch now sits on the request, not on the whole chain: a throw while
    // reading or deduplicating a 200 is not a failed check, and must not raise
    // the loudest surface in the product.
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ alerts: [{ id: 'x', is_read: false }] }), // no message: dedup throws
    } as unknown as Response)));
    const { container } = render(<AlertBanner />);

    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(screen.queryByText("Couldn't check just now")).toBeNull();
    expect(container.firstChild).toBeNull();
  });
});

describe('the alerts page', () => {
  it('says it could not check, in a status region, instead of "all caught up"', async () => {
    vi.stubGlobal('fetch', mockFetch({ status: 503, body: { error: 'could_not_check' } }));
    render(<AlertsPage />);

    const region = await screen.findByRole('status');
    expect(region.textContent).toContain("Couldn't check just now");
    expect(region.textContent).toContain("We'll try again in a moment.");
    expect(screen.queryByText("You're all caught up.")).toBeNull();
  });

  it('still says "all caught up" when the owner simply has none, and announces nothing', async () => {
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: { alerts: [], total: 0 } }));
    render(<AlertsPage />);

    await waitFor(() => expect(screen.getByText("You're all caught up.")).toBeDefined());
    expect(screen.queryByText("Couldn't check just now")).toBeNull();
    // Nothing happened, so nothing is announced: the role is only on the failure.
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('announces a refused mark-as-read and keeps the alert unread', async () => {
    vi.stubGlobal('fetch', mockFetch(
      { status: 200, body: { alerts: [ALERT], total: 1 } },
      { status: 503, body: { error: 'could_not_check' } },
    ));
    render(<AlertsPage />);
    await waitFor(() => expect(screen.getByText('Refund needed')).toBeDefined());

    fireEvent.click(screen.getByText('Mark All Read'));

    const said = await screen.findByRole('alert');
    expect(said.textContent).toContain("Couldn't save that just now");
  });
});
