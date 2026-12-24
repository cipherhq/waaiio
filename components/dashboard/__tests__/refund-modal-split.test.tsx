// @vitest-environment jsdom
/** The refund screen shows the Owner-approved wording when a split payment's refund is refused. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RefundModal } from '../RefundModal';

vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }));
vi.mock('@/lib/tax/refund-ui', () => ({ loadTaxRefundLines: async () => null, refundLineSelection: vi.fn(), zeroValueReturnSelection: vi.fn() }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('RefundModal', () => {
  it('shows the refusal and does not report success', async () => {
    const message = "Waaiio can't send refunds for this payment yet, because Paystack split it to your account. Please refund the customer directly.";
    const onSuccess = vi.fn();
    const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) => ({ ok: false, json: async () => ({ error: message, state: 'failed' }) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<RefundModal open onClose={() => {}} paymentId="p" paymentAmount={5000} existingRefundAmount={0} currency="NGN"
      businessId="b" isDirectSplit={false} countryCode="NG" onSuccess={onSuccess} />);
    const confirm = screen.getByText('Confirm Refund') as HTMLButtonElement;
    await vi.waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    expect(await screen.findByText(message)).toBeTruthy();
    // One refund request (the preview's reads are GETs to another route).
    expect(fetchMock.mock.calls.filter((c) => String(c[0]) === '/api/payments/refund')).toHaveLength(1);
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('F54: the default and "Full Refund" are the exact amount left, in whole cents (no float tail)', async () => {
    vi.stubGlobal('fetch', vi.fn());
    // 50.30 paid, 20.10 refunded: 30.20 left (a float difference would be 30.199999999999996).
    render(<RefundModal open onClose={() => {}} paymentId="p" paymentAmount={50.3} existingRefundAmount={20.1} currency="USD"
      businessId="b" isDirectSplit={false} countryCode="US" onSuccess={() => {}} />);
    const input = screen.getByRole('spinbutton') as HTMLInputElement;
    expect(input.value).toBe('30.2');
    fireEvent.change(input, { target: { value: '1' } });
    fireEvent.click(screen.getByText('Full Refund'));
    expect(input.value).toBe('30.2');
  });

  it('review A-P3-5: on a Waaiio Delivery payment the default and "Full Refund" are the goods only (M609)', async () => {
    vi.stubGlobal('fetch', vi.fn());
    // ₦6,250 paid = ₦5,000 goods + ₦1,250 Waaiio Delivery; ₦100 already refunded: ₦4,900 of goods left.
    render(<RefundModal open onClose={() => {}} paymentId="p" paymentAmount={6250} existingRefundAmount={100} waaiioDeliveryAmount={1250}
      currency="NGN" businessId="b" isDirectSplit={false} countryCode="NG" onSuccess={() => {}} />);
    const input = screen.getByRole('spinbutton') as HTMLInputElement;
    expect(input.value).toBe('4900');
    fireEvent.change(input, { target: { value: '1' } });
    fireEvent.click(screen.getByText('Full Refund'));
    expect(input.value).toBe('4900');
  });
});
