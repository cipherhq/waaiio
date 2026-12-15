// @vitest-environment jsdom
/**
 * Late payment part 4 (L4), F37/F38 — the shop's order panel, rendered. The server
 * side (text, custody kept server-side, scoping) is proven in
 * lib/__tests__/late-payment-l4-routes.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LatePaymentPanel } from '@/components/dashboard/orders/LatePaymentPanel';

const BIZ = 'biz-1';
const ORDER = 'order-77';
const GET_URL = `/api/orders/${ORDER}/late-payment?businessId=${BIZ}`;
const POST_URL = `/api/orders/${ORDER}/late-payment`;
const TEXT = 'Payment for a closed order: ₦5,000, Thursday 17 December. Not a sale. It is in your Paystack account.';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('LatePaymentPanel', () => {
  it('renders nothing when the order has no case', async () => {
    fetchMock.mockResolvedValue(json({ panel: null }));
    const { container } = render(<LatePaymentPanel businessId={BIZ} orderId={ORDER} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(GET_URL));
    expect(container.innerHTML).toBe('');
  });

  it('shows the text and Acknowledge; Acknowledge posts the business and reloads', async () => {
    let acknowledged = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') { acknowledged = true; return json({ success: true, result: 'ok' }); }
      return json({ panel: { text: TEXT, status: null, canAcknowledge: !acknowledged, acknowledged } });
    });
    render(<LatePaymentPanel businessId={BIZ} orderId={ORDER} />);
    expect(await screen.findByText(TEXT)).toBeTruthy();
    expect(screen.queryByText('Acknowledged')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }));
    expect(await screen.findByText('Acknowledged')).toBeTruthy();
    const postCall = fetchMock.mock.calls.find(c => c[1]?.method === 'POST')!;
    expect(postCall[0]).toBe(POST_URL);
    expect(JSON.parse(postCall[1].body as string)).toEqual({ businessId: BIZ });
    // Initial load, POST, reload.
    expect(fetchMock.mock.calls.map(c => c[0])).toEqual([GET_URL, POST_URL, GET_URL]);
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
  });

  it('a failed Acknowledge keeps the panel and the button (re-enabled)', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({ error: 'Could not acknowledge. Please try again.' }, 500);
      return json({ panel: { text: TEXT, status: null, canAcknowledge: true, acknowledged: false } });
    });
    render(<LatePaymentPanel businessId={BIZ} orderId={ORDER} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Acknowledge' }));
    // The refusal stays on screen: no reload clears it (GET, POST only).
    expect((await screen.findByRole('alert')).textContent).toBe('Could not acknowledge. Please try again.');
    expect(fetchMock.mock.calls.map(c => c[0])).toEqual([GET_URL, POST_URL]);
    expect(screen.getByText(TEXT)).toBeTruthy();
    await waitFor(() => expect((screen.getByRole('button', { name: 'Acknowledge' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('a network failure on Acknowledge shows the error and keeps the button', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') throw new Error('offline');
      return json({ panel: { text: TEXT, status: null, canAcknowledge: true, acknowledged: false } });
    });
    render(<LatePaymentPanel businessId={BIZ} orderId={ORDER} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Acknowledge' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Could not acknowledge. Please try again.');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Acknowledge' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it.each(['Closed by hand', 'Refunded'])('a resolved case shows only "%s": no text, no Acknowledge', async (status) => {
    fetchMock.mockResolvedValue(json({ panel: { text: null, status, canAcknowledge: false, acknowledged: false } }));
    render(<LatePaymentPanel businessId={BIZ} orderId={ORDER} />);
    const panel = await screen.findByTestId('late-payment-panel');
    expect(await screen.findByText(status)).toBeTruthy();
    expect(panel.textContent).toBe(`Payment${status}`);
    expect(panel.textContent).not.toContain('Paystack');
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
  });

  it('shows the error on a failed load', async () => {
    fetchMock.mockResolvedValue(json({ error: 'Could not load the payment details' }, 500));
    render(<LatePaymentPanel businessId={BIZ} orderId={ORDER} />);
    expect((await screen.findByRole('alert')).textContent).toBe('Could not load the payment details');
  });

  it('a network failure on load shows the fallback error', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    render(<LatePaymentPanel businessId={BIZ} orderId={ORDER} />);
    expect((await screen.findByRole('alert')).textContent).toBe('Could not load the payment details');
  });
});
