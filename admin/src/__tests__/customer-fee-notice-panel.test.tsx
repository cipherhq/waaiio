/**
 * The admin screen that tells a country's shops before it opens the payment fee (F57, S31).
 * Rendered with the admin API and the step-up mocked; the route has its own PostgreSQL tests.
 *
 * Proves: "Check" asks for the preview only and sends nothing; "Send" is bound to the checked
 * country and date and sends with the code; it is disabled while the public words are off and
 * hidden from staff who cannot send; a security check that cannot start is said on the panel.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';

const { fetchMock, executeMock, stepUpState } = vi.hoisted(() => ({ fetchMock: vi.fn(), executeMock: vi.fn(), stepUpState: { phase: 'idle' as string } }));

vi.mock('@/lib/adminApi', () => ({ adminApiFetch: fetchMock, adminApiGet: vi.fn() }));
vi.mock('@/hooks/useStepUp', () => ({
  useStepUp: () => ({
    state: { phase: stepUpState.phase, description: '', method: 'totp', error: '' },
    reset: vi.fn(),
    submitCode: vi.fn(),
    execute: executeMock,
  }),
}));

import { CustomerFeeNoticePanel } from '../components/CustomerFeeNoticePanel';
import type { CountryRow } from '@/lib/countries';

const COUNTRIES = [{ code: 'ZZ', name: 'Zedland' }, { code: 'YY', name: 'Wyeland' }] as unknown as CountryRow[];

const preview = (publicFrom: string | null) => ({
  country: 'ZZ', opensOn: '2027-03-01', publicFrom,
  shops: [
    { businessId: 'a', name: 'Alpha', state: 'to_send' },
    { businessId: 'b', name: 'Beta', state: 'told' },
    { businessId: 'c', name: 'Gamma', state: 'retry', failedReason: 'email: bounced' },
    { businessId: 'd', name: 'Delta', state: 'started_no_result' },
  ],
});
const reply = (body: unknown, ok = true) => ({ ok, json: async () => body });

async function checkZz() {
  const user = userEvent.setup();
  await user.selectOptions(screen.getByLabelText('Country to tell'), 'ZZ');
  await user.type(screen.getByLabelText('Opens on'), '2027-03-01');
  await user.click(screen.getByRole('button', { name: 'Check' }));
  return user;
}

describe('CustomerFeeNoticePanel', () => {
  beforeEach(() => { vi.clearAllMocks(); stepUpState.phase = 'idle'; });
  afterEach(() => cleanup());

  it('"Check" asks for the preview only, and lists who needs a look', async () => {
    fetchMock.mockResolvedValueOnce(reply(preview('2027-01-01')));
    render(<CustomerFeeNoticePanel countries={COUNTRIES} canMutate />);
    await checkZz();
    await waitFor(() => expect(screen.getByTestId('customer-fee-notice-preview')).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]).toEqual(['/api/admin/customer-fee/notice', { mode: 'preview', country: 'ZZ', opensOn: '2027-03-01' }]);
    expect(screen.getByTestId('customer-fee-notice-preview')).toHaveTextContent('4 active shops: 1 to be told, 1 told, 1 to retry, 1 started with no result.');
    expect(screen.getByText('Gamma: Failed, will be retried (email: bounced)')).toBeInTheDocument();
    expect(screen.getByText('Delta: Started, no result: check by hand')).toBeInTheDocument();
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('"Send" is bound to the checked country and date, and sends with the code', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(preview('2027-01-01')))
      .mockResolvedValueOnce(reply({ sent: 2, alreadyTold: 1, remaining: 0, failed: [], startedNoResult: [{ name: 'Delta' }] }));
    executeMock.mockImplementation(async (opts: { onAuthorized: (id: string) => Promise<void> }) => { await opts.onAuthorized('su-1'); });
    render(<CustomerFeeNoticePanel countries={COUNTRIES} canMutate />);
    const user = await checkZz();
    await user.click(await screen.findByRole('button', { name: 'Send to 2 shops' }));

    expect(executeMock.mock.calls[0][0]).toMatchObject({
      actionType: 'admin_broadcast', targetId: null,
      params: { kind: 'customer_fee_notice', country: 'ZZ', opens_on: '2027-03-01' },
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][1]).toEqual({ mode: 'send', country: 'ZZ', opensOn: '2027-03-01', stepUpId: 'su-1' });
    expect(await screen.findByRole('status')).toHaveTextContent('Sent 2. Already told 1. Failed 0. Started with no result 1.');
  });

  it('Send cannot be pressed twice: it says "Sending…" until the run answers', async () => {
    let answer!: (v: unknown) => void;
    fetchMock
      .mockResolvedValueOnce(reply(preview('2027-01-01')))
      .mockImplementationOnce(() => new Promise(r => { answer = r; }));
    executeMock.mockImplementation(async (opts: { onAuthorized: (id: string) => Promise<void> }) => { await opts.onAuthorized('su-1'); });
    render(<CustomerFeeNoticePanel countries={COUNTRIES} canMutate />);
    const user = await checkZz();
    await user.click(await screen.findByRole('button', { name: 'Send to 2 shops' }));
    const button = await screen.findByRole('button', { name: 'Sending…' });
    expect(button).toBeDisabled();
    await user.click(button);
    expect(executeMock).toHaveBeenCalledTimes(1);
    answer(reply({ sent: 2, alreadyTold: 1, remaining: 0, failed: [], startedNoResult: [] }));
    expect(await screen.findByRole('button', { name: 'Send to 2 shops' })).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('Send is disabled while the security check is under way', async () => {
    fetchMock.mockResolvedValueOnce(reply(preview('2027-01-01')));
    const view = render(<CustomerFeeNoticePanel countries={COUNTRIES} canMutate />);
    await checkZz();
    expect(await screen.findByRole('button', { name: 'Send to 2 shops' })).toBeEnabled();
    for (const phase of ['preparing', 'awaiting-code', 'verifying', 'executing']) {
      stepUpState.phase = phase;
      view.rerender(<CustomerFeeNoticePanel countries={COUNTRIES} canMutate />);
      expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Check' })).toBeDisabled();
    }
    // A check that ended in an error frees it again.
    stepUpState.phase = 'error';
    view.rerender(<CustomerFeeNoticePanel countries={COUNTRIES} canMutate />);
    expect(screen.getByRole('button', { name: 'Send to 2 shops' })).toBeEnabled();
  });

  it('"Open without 30 days\' notice" sends the choice and the reason, bound to the code', async () => {
    const REASON = 'Owner decision 2026-12-28: open at release';
    fetchMock
      .mockResolvedValueOnce(reply(preview('2027-01-01')))
      .mockResolvedValueOnce(reply({ sent: 2, alreadyTold: 1, remaining: 0, failed: [], startedNoResult: [] }));
    executeMock.mockImplementation(async (opts: { onAuthorized: (id: string) => Promise<void> }) => { await opts.onAuthorized('su-2'); });
    render(<CustomerFeeNoticePanel countries={COUNTRIES} canMutate />);
    const user = userEvent.setup();
    await user.click(screen.getByLabelText('Open without 30 days’ notice'));
    await user.type(screen.getByLabelText("Reason for opening without 30 days' notice"), REASON);
    await checkZz();
    expect(fetchMock.mock.calls[0][1]).toEqual({ mode: 'preview', country: 'ZZ', opensOn: '2027-03-01', withoutNotice: true });
    await user.click(await screen.findByRole('button', { name: 'Send to 2 shops' }));
    expect(executeMock.mock.calls[0][0].params).toEqual({
      kind: 'customer_fee_notice', country: 'ZZ', opens_on: '2027-03-01', without_notice: true, without_notice_reason: REASON,
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][1]).toEqual({
      mode: 'send', country: 'ZZ', opensOn: '2027-03-01', stepUpId: 'su-2', withoutNotice: true, withoutNoticeReason: REASON,
    });
  });

  it('without 30 days\' notice and no reason, nothing starts', async () => {
    fetchMock.mockResolvedValueOnce(reply(preview('2027-01-01')));
    render(<CustomerFeeNoticePanel countries={COUNTRIES} canMutate />);
    const user = userEvent.setup();
    await user.click(screen.getByLabelText('Open without 30 days’ notice'));
    await checkZz();
    await user.click(await screen.findByRole('button', { name: 'Send to 2 shops' }));
    expect(executeMock).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent("Say why the shops are not given 30 days' notice.");
  });

  it('cannot send while the public pages do not mention the fee', async () => {
    fetchMock.mockResolvedValueOnce(reply(preview(null)));
    render(<CustomerFeeNoticePanel countries={COUNTRIES} canMutate />);
    await checkZz();
    expect(await screen.findByText('The public pages do not mention the payment fee yet, so shops cannot be told yet.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send to 2 shops' })).toBeDisabled();
  });

  it('staff who cannot send can check but see no Send button', async () => {
    fetchMock.mockResolvedValueOnce(reply(preview('2027-01-01')));
    render(<CustomerFeeNoticePanel countries={COUNTRIES} canMutate={false} />);
    await checkZz();
    await waitFor(() => expect(screen.getByTestId('customer-fee-notice-preview')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Send to/ })).toBeNull();
  });

  it('says so when the security check cannot start, and sends nothing', async () => {
    fetchMock.mockResolvedValueOnce(reply(preview('2027-01-01')));
    executeMock.mockRejectedValue(new Error('Failed to prepare step-up'));
    render(<CustomerFeeNoticePanel countries={COUNTRIES} canMutate />);
    const user = await checkZz();
    await user.click(await screen.findByRole('button', { name: 'Send to 2 shops' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to prepare step-up');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
