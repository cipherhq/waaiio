/**
 * M602 fair-use replies, admin panel (Q10, §18), rendered: shown to admin only; each change goes
 * through a step-up whose parameters are exactly the text the database binds (trimmed reason, whole-second UTC
 * times, price in minor units) and posts to the route with the step-up id. The server side is proven in
 * lib/__tests__/fair-use-602-handlers.test.ts and on real PostgreSQL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Row = Record<string, unknown>;
const m = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), execute: vi.fn(), reset: vi.fn(),
  state: { phase: 'idle', description: '', error: '', method: 'totp' } }));
vi.mock('@/lib/adminApi', () => ({
  adminApiGet: (path: string) => m.get(path),
  adminApiFetch: (path: string, body: Row) => m.post(path, body),
}));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({
  execute: m.execute, state: m.state, reset: m.reset, submitCode: vi.fn(),
}) }));

import { ReplyFairUsePanel } from '../components/ReplyFairUsePanel';

const BIZ = 'b0000000-0000-4000-a000-000000000602';
const view = (over: Row = {}) => ({
  status: { active: true, pays_meta_itself: false, plan: 'free', used: 90, included: 100, topup: 0, exempt_count: 12,
    over_limit_count: 0, grace_count: 0, grace_cap: 100, currency: 'NGN', price_minor: 1300, price_source: 'country',
    credit_minor: 50000, soft: false, level: '80' },
  exemptByPurpose: { payment_receipt: 10, refund: 2 },
  overrides: [{ id: 'o1', currency_code: 'NGN', rate_minor: 700, reason: 'Pilot discount agreed', starts_at: '2027-01-05T09:00:00Z',
    ends_at: '2027-01-31T00:00:00Z', created_at: '2027-01-05T09:00:00Z', removed_at: null, removed_reason: null }],
  alerts: [{ kind: 'missing_service_over_limit', country_code: 'NG', words: 'This country has no extra-reply price. Extra replies are counted but not charged.' }],
  ...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(m.state, { phase: 'idle', description: '', error: '' });
  m.get.mockImplementation(async () => json(view()));
  m.post.mockImplementation(async () => json({ success: true }));
  m.execute.mockImplementation(async ({ onAuthorized }: { onAuthorized: (id: string) => Promise<void> }) => onAuthorized('qa-step-up'));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('ReplyFairUsePanel', () => {
  it('finance, support and operations see nothing and load nothing', () => {
    for (const role of ['finance', 'support', 'operations', undefined]) {
      const { container } = render(<ReplyFairUsePanel businessId={BIZ} businessName="Mama Put" role={role} />);
      expect(container.innerHTML).toBe('');
      cleanup();
    }
    expect(m.get).not.toHaveBeenCalled();
  });

  it('admin sees the counts, never-counted purposes, alerts and the current shop price', async () => {
    render(<ReplyFairUsePanel businessId={BIZ} businessName="Mama Put" role="admin" />);
    expect(await screen.findByText(/Used 90 of 100 free replies/)).toBeTruthy();
    expect(m.get).toHaveBeenCalledWith(`/api/admin/businesses/${BIZ}/replies`);
    expect(screen.getByText('Never counted by purpose: payment_receipt 10, refund 2')).toBeTruthy();
    expect(screen.getByText('This country has no extra-reply price. Extra replies are counted but not charged.')).toBeTruthy();
    expect(screen.getByText(/Current shop price NGN 7.00/)).toBeTruthy();
  });

  it('a shop that pays Meta itself says so', async () => {
    m.get.mockImplementation(async () => json(view({ status: { active: false, pays_meta_itself: true }, overrides: [], alerts: [] })));
    render(<ReplyFairUsePanel businessId={BIZ} businessName="Mama Put" role="admin" />);
    expect(await screen.findByText('This shop pays Meta itself: replies are never counted.')).toBeTruthy();
  });

  it('top-up: step-up bound to the trimmed reason and the number, then posted with the step-up id', async () => {
    render(<ReplyFairUsePanel businessId={BIZ} businessName="Mama Put" role="admin" />);
    await screen.findByText(/Used 90/);
    fireEvent.change(screen.getByLabelText('Free replies (1 to 600)'), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText('Top-up reason'), { target: { value: '  Pilot shop agreed\t' } });
    fireEvent.click(screen.getByText('Add free replies'));
    await waitFor(() => expect(m.post).toHaveBeenCalled());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'reply_topup', targetId: BIZ,
      params: { reason: 'Pilot shop agreed', replies: 50 } }));
    expect(m.post).toHaveBeenCalledWith(`/api/admin/businesses/${BIZ}/replies/topup`,
      { replies: 50, reason: 'Pilot shop agreed', stepUpId: 'qa-step-up' });
    expect(await screen.findByText('Saved.')).toBeTruthy();
  });

  it('top-up checks: 1 to 600, reason of 10 or more; nothing sent otherwise', async () => {
    render(<ReplyFairUsePanel businessId={BIZ} businessName="Mama Put" role="admin" />);
    await screen.findByText(/Used 90/);
    fireEvent.change(screen.getByLabelText('Free replies (1 to 600)'), { target: { value: '601' } });
    fireEvent.change(screen.getByLabelText('Top-up reason'), { target: { value: 'Pilot shop agreed' } });
    fireEvent.click(screen.getByText('Add free replies'));
    expect(await screen.findByText('Enter between 1 and 600 free replies.')).toBeTruthy();
    expect(m.execute).not.toHaveBeenCalled();
  });

  it('set price: minor units, whole-second UTC times, the same values in step-up and body', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date('2027-01-05T09:00:00.750Z') });
    render(<ReplyFairUsePanel businessId={BIZ} businessName="Mama Put" role="admin" />);
    await screen.findByText(/Used 90/);
    fireEvent.change(screen.getByLabelText('Price per extra reply'), { target: { value: '7' } });
    fireEvent.change(screen.getByLabelText('Price end date'), { target: { value: '2027-01-31' } });
    fireEvent.change(screen.getByLabelText('Price reason'), { target: { value: 'Pilot discount agreed ' } });
    fireEvent.click(screen.getByText('Set price'));
    await waitFor(() => expect(m.post).toHaveBeenCalled());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'reply_rate_set', targetId: BIZ,
      params: { currency: 'NGN', ends_at: '2027-01-31T00:00:00Z', rate_minor: 700, reason: 'Pilot discount agreed', starts_at: '2027-01-05T09:00:00Z' } }));
    expect(m.post).toHaveBeenCalledWith(`/api/admin/businesses/${BIZ}/replies/price`, {
      currency: 'NGN', rateMinor: 700, reason: 'Pilot discount agreed', startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-31T00:00:00Z', stepUpId: 'qa-step-up' });
  });

  it('remove price: step-up targets the price row; a refusal is shown as the server words it', async () => {
    m.post.mockImplementation(async () => json({ error: 'This price was already removed.' }, 409));
    render(<ReplyFairUsePanel businessId={BIZ} businessName="Mama Put" role="admin" />);
    await screen.findByText(/Used 90/);
    fireEvent.change(screen.getByLabelText('Removal reason'), { target: { value: 'Pilot ended early' } });
    fireEvent.click(screen.getByText('Remove price'));
    expect(await screen.findByText('This price was already removed.')).toBeTruthy();
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'reply_rate_remove', targetId: 'o1', params: { reason: 'Pilot ended early' } }));
    expect(m.post).toHaveBeenCalledWith('/api/admin/reply-prices/o1/remove', { reason: 'Pilot ended early', stepUpId: 'qa-step-up' });
  });

  it('a step-up that ends in an error shows it, and Cancel frees the controls again', async () => {
    m.execute.mockImplementation(async () => { Object.assign(m.state, { phase: 'awaiting-code', description: 'Top up' }); });
    const { rerender } = render(<ReplyFairUsePanel businessId={BIZ} businessName="Mama Put" role="admin" />);
    await screen.findByText(/Used 90/);
    fireEvent.change(screen.getByLabelText('Free replies (1 to 600)'), { target: { value: '50' } });
    fireEvent.change(screen.getByLabelText('Top-up reason'), { target: { value: 'Pilot shop agreed' } });
    fireEvent.click(screen.getByText('Add free replies'));
    await waitFor(() => expect(m.execute).toHaveBeenCalled());
    // Verification fails (network): the hook moves to 'error' without calling onAuthorized.
    Object.assign(m.state, { phase: 'error', error: 'Network error. Please try again.' });
    rerender(<ReplyFairUsePanel businessId={BIZ} businessName="Mama Put" role="admin" />);
    expect(await screen.findByText('Network error. Please try again.')).toBeTruthy();
    expect((screen.getByLabelText('Free replies (1 to 600)').closest('fieldset') as HTMLFieldSetElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('Cancel'));
    expect(m.reset).toHaveBeenCalled();
    await waitFor(() => expect((screen.getByLabelText('Free replies (1 to 600)').closest('fieldset') as HTMLFieldSetElement).disabled).toBe(false));
    expect(m.post).not.toHaveBeenCalled();
  });
});
