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
    const fetchMock = vi.fn(async () => ({ ok: false, json: async () => ({ error: message, state: 'failed' }) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<RefundModal open onClose={() => {}} paymentId="p" paymentAmount={5000} existingRefundAmount={0} currency="NGN"
      businessId="b" isDirectSplit={false} countryCode="NG" onSuccess={onSuccess} />);
    const confirm = screen.getByText('Confirm Refund') as HTMLButtonElement;
    await vi.waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    expect(await screen.findByText(message)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onSuccess).not.toHaveBeenCalled();
  });
});
