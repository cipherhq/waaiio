// @vitest-environment jsdom
/**
 * Refund fix PR 6b: the refund window shows the fee sentences (W1, W2, W3, N2)
 * for the amount being refunded, from the preview route; Q3 = A: no "Waiting
 * for approval" before Confirm; a failed preview shows no sentence.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RefundModal } from '../RefundModal';

vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }));
vi.mock('@/lib/tax/refund-ui', () => ({ loadTaxRefundLines: async () => null, refundLineSelection: vi.fn(), zeroValueReturnSelection: vi.fn() }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

type Answer = Record<string, unknown> | 'fail';
function stubPreview(answer: (amount: number) => Answer) {
  const reads: number[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).startsWith('/api/payments/refund/preview')) {
      const amount = Number(new URL(String(url), 'http://x').searchParams.get('amount'));
      reads.push(amount);
      const a = answer(amount);
      return a === 'fail' ? { ok: false, json: async () => ({}) } : { ok: true, json: async () => a };
    }
    return { ok: true, json: async () => ({ success: true, state: 'awaiting_approval' }) };
  }));
  return reads;
}
const modal = (paymentAmount = 100000, existing = 0) => (
  <RefundModal open onClose={() => {}} paymentId="11111111-1111-4111-8111-111111111111" paymentAmount={paymentAmount} existingRefundAmount={existing}
    currency="NGN" businessId="22222222-2222-4222-8222-222222222222" isDirectSplit={false} countryCode="NG" onSuccess={() => {}} />
);
const plain = (t: string | null) => (t ?? '').replace(/[  ]/g, ' ');

describe('RefundModal fee sentences', () => {
  it('a full refund: W1 for the full amount; changing the amount reads again (part refund: W2); "Full Refund" previews the full amount', async () => {
    const reads = stubPreview((amount) => (amount >= 100000
      ? { held: true, full: true, partly_refunded_before: false, provider_fee: 1600, fee_recorded: true, waived: false, waaiio_fee_returned: 3000 }
      : { held: true, full: false, waived: false }));
    render(modal());
    const box = await screen.findByTestId('refund-preview');
    expect(plain(box.textContent)).toContain('Your payment provider does not return its fee.');
    expect(plain(box.textContent)).toContain("Waaiio's fee of");
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '40000' } });
    await waitFor(() => expect(plain(screen.getByTestId('refund-preview').textContent))
      .toBe("Waaiio's fee goes down in proportion. Your payment provider's fee is not returned."));
    fireEvent.click(screen.getByText('Full Refund'));
    await waitFor(() => expect(reads.at(-1)).toBe(100000));
    expect(reads).toContain(40000);
  });

  it('Q4 = B: a full refund with no provider fee recorded shows W3 then Waaiio\'s fee returned; Q1 = A: a waived part refund only the provider sentence', async () => {
    stubPreview((amount) => (amount >= 100000
      ? { held: true, full: true, partly_refunded_before: false, provider_fee: 0, fee_recorded: false, waived: false, waaiio_fee_returned: 3000 }
      : { held: true, full: false, waived: true }));
    render(modal());
    await waitFor(() => expect(plain(screen.getByTestId('refund-preview').textContent))
      .toMatch(/^Your payment provider may not return its fee\.Waaiio's fee of .*3,000 is returned to you\.$/));
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '40000' } });
    await waitFor(() => expect(plain(screen.getByTestId('refund-preview').textContent)).toBe("Your payment provider's fee is not returned."));
  });

  it('nothing for a sale Waaiio does not hold, or when the preview fails; never an amount above what is left', async () => {
    const reads = stubPreview((amount) => (amount === 100000 ? { held: false } : 'fail'));
    render(modal());
    await waitFor(() => expect(reads).toContain(100000));
    expect(screen.queryByTestId('refund-preview')).toBeNull();
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '40000' } });
    await waitFor(() => expect(reads).toContain(40000));
    expect(screen.queryByTestId('refund-preview')).toBeNull();
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '200000' } });
    await new Promise((r) => setTimeout(r, 400));
    expect(reads).not.toContain(200000);
  });

  it('Q3 = A: no "Waiting for approval" before Confirm; N12 only after it, and the fee sentences go', async () => {
    stubPreview(() => ({ held: true, full: true, partly_refunded_before: false, provider_fee: 1600, fee_recorded: true, waived: false, waaiio_fee_returned: 3000 }));
    render(modal());
    await screen.findByTestId('refund-preview');
    expect(screen.queryByText('Waiting for approval')).toBeNull();
    fireEvent.click(screen.getByText('Confirm Refund'));
    expect(await screen.findByTestId('refund-awaiting-approval')).toBeTruthy();
    expect(screen.queryByTestId('refund-preview')).toBeNull();
  });
});

/**
 * AT-23c in PR CI (rendered, 375 px): jsdom has no layout, so these checks prove
 * that the fee sentences render at phone width and sit in no element hidden on
 * small screens; they do not prove pixel layout. The real-browser check runs on
 * staging before release (e2e/staging/refund-fix-merchant.spec.ts).
 */
describe('RefundModal fee sentences at 375 px (rendered)', () => {
  it('the sentences render and are not hidden on a phone', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
    window.dispatchEvent(new Event('resize'));
    stubPreview(() => ({ held: true, full: true, partly_refunded_before: false, provider_fee: 1600, fee_recorded: true, waived: false, waaiio_fee_returned: 3000 }));
    render(modal());
    const box = await screen.findByTestId('refund-preview');
    expect(plain(box.textContent)).toContain('Your payment provider does not return its fee.');
    // No ancestor is hidden at small sizes (a bare `hidden`, or shown only from a breakpoint up).
    for (let el: HTMLElement | null = box; el; el = el.parentElement) {
      const cls = el.className && typeof el.className === 'string' ? el.className.split(/\s+/) : [];
      expect({ cls: el.className, hiddenOnPhone: cls.includes('hidden') }).toEqual({ cls: el.className, hiddenOnPhone: false });
    }
    // The window keeps to the screen: full width with a max, no fixed width wider than 375 px.
    const dialog = screen.getByRole('dialog').firstElementChild as HTMLElement;
    expect(dialog.className).toContain('w-full');
    expect(dialog.className).not.toMatch(/\b(min-)?w-\[(3[8-9]\d|[4-9]\d\d)px\]/);
  });

  it('chargeback pickup F17: an open provider refund or dispute shows the route\'s words in the window', async () => {
    const words = 'Waaiio is reviewing a bank dispute or provider refund on this payment. Contact support before refunding.';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).startsWith('/api/payments/refund/preview')
      ? { ok: false, status: 409, json: async () => ({ error: words, code: 'provider_event_open' }) }
      : { ok: true, json: async () => ({}) })));
    const view = render(modal());
    expect((await screen.findByRole('alert')).textContent).toBe(words);
    expect(screen.queryByTestId('refund-preview')).toBeNull();
    // Closed and opened again once the event is resolved: the old refusal is gone.
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ held: false }) })));
    view.rerender(<RefundModal open={false} onClose={() => {}} paymentId="11111111-1111-4111-8111-111111111111" paymentAmount={100000} existingRefundAmount={0}
      currency="NGN" businessId="22222222-2222-4222-8222-222222222222" isDirectSplit={false} countryCode="NG" onSuccess={() => {}} />);
    view.rerender(modal());
    await new Promise((r) => setTimeout(r, 400));
    expect(screen.queryByText(words)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
