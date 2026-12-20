// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RefundModal } from '../RefundModal';

vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }));
vi.mock('@/lib/tax/refund-ui', () => ({ loadTaxRefundLines: async () => null, refundLineSelection: vi.fn(), zeroValueReturnSelection: vi.fn() }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('DVA refund request identity', () => {
  it('reuses the exact request ID after reopening an uncertain refund, and clears it after success', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/payments/refund/preview')) return { ok: false, json: async () => null };
      sent.push(JSON.parse(String(init?.body)));
      if (sent.length === 1) return { ok: false, json: async () => ({ state: 'provider_ambiguous', error: 'Unknown outcome' }) };
      return { ok: true, json: async () => ({ state: 'success', success: true }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    const open = () => render(<RefundModal open onClose={() => {}} paymentId="dva-fixture-pay" paymentAmount={1000}
      existingRefundAmount={0} currency="NGN" businessId="dva-fixture-business" isDirectSplit={false} isDvaPayment
      countryCode="NG" onSuccess={() => {}} />);
    const submit = async (count: number) => {
      const confirm = screen.getByRole('button', { name: 'Confirm Refund' }) as HTMLButtonElement;
      await waitFor(() => expect(confirm.disabled).toBe(false));
      fireEvent.click(confirm);
      await waitFor(() => {
        expect(sent).toHaveLength(count);
        expect(screen.queryByRole('button', { name: 'Confirm Refund' })).toBeNull();
      });
    };
    const one = open(); await submit(1); one.unmount();
    const two = open(); await submit(2); two.unmount();
    const three = open(); await submit(3); three.unmount();
    expect(sent[0].dvaRequestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent[1].dvaRequestId).toBe(sent[0].dvaRequestId);
    expect(sent[2].dvaRequestId).not.toBe(sent[0].dvaRequestId);
    expect(sent[0].requestId).toBeUndefined(); // ordinary untaxed semantics unchanged
  });
});
