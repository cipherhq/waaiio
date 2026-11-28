/**
 * #1175 F16, F17 on the rendered admin "Sign-in help" page: every action goes
 * through a fresh step-up bound to the operation; "Remove two-step" stays
 * disabled until the identity checks are done (no email: the admin's call and
 * recent-activity boxes too); the step-up id is sent with the action.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SigninRecovery from '../pages/SigninRecovery';

const m = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  execute: vi.fn(),
}));
vi.mock('@/lib/adminApi', () => ({ adminApiGet: m.get, adminApiFetch: m.post }));
vi.mock('@/hooks/useStepUp', () => ({
  useStepUp: () => ({ execute: m.execute, reset: vi.fn(), submitCode: vi.fn(), state: { phase: 'idle', description: '', method: 'totp', error: '' } }),
}));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));

const row = (over: Record<string, unknown>) => ({
  requestId: 'req-1', userId: 'merchant-1', email: 'owner@example.com', businessName: 'Ada Salon', phoneLast4: '2222',
  hasEmail: true, codeConfirmed: true, emailConfirmed: true, createdAt: '2026-11-28T10:00:00Z', ...over,
});
const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });

beforeEach(() => {
  vi.clearAllMocks();
  m.post.mockResolvedValue(ok({ removed: true }));
  m.execute.mockImplementation(async (opts: { onAuthorized: (id: string) => Promise<void> }) => { await opts.onAuthorized('step-1'); });
});
afterEach(() => cleanup());

describe('Sign-in help: lost authenticators', () => {
  it('removal is enabled when both checks are confirmed, and runs through a step-up bound to the merchant', async () => {
    m.get.mockResolvedValue(ok({ requests: [row({})] }));
    render(<SigninRecovery />);
    const button = await screen.findByRole('button', { name: 'Remove two-step' });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(m.post).toHaveBeenCalled());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({
      actionType: 'mfa_factor_remove', targetId: 'merchant-1', params: { requestId: 'req-1', calledNumber: false, activityConfirmed: false },
    }));
    expect(m.post).toHaveBeenCalledWith('/api/admin/signin-recovery', { action: 'remove_factor', requestId: 'req-1', calledNumber: false, activityConfirmed: false, stepUpId: 'step-1' });
    expect(await screen.findByText('Two-step sign-in removed. The merchant has been told.')).toBeTruthy();
  });

  it('removal stays disabled while the email link is waiting', async () => {
    m.get.mockResolvedValue(ok({ requests: [row({ emailConfirmed: false })] }));
    render(<SigninRecovery />);
    expect(((await screen.findByRole('button', { name: 'Remove two-step' })) as HTMLButtonElement).disabled).toBe(true);
  });

  it('no email (Q16): enabled only after both admin boxes are ticked, which are bound into the step-up', async () => {
    m.get.mockResolvedValue(ok({ requests: [row({ email: null, hasEmail: false, emailConfirmed: false })] }));
    render(<SigninRecovery />);
    const button = (await screen.findByRole('button', { name: 'Remove two-step' })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Called the registered number'));
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Confirmed recent account activity'));
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(m.post).toHaveBeenCalled());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ params: { requestId: 'req-1', calledNumber: true, activityConfirmed: true } }));
  });
});

describe('Sign-in help: a notice that could not be sent', () => {
  it('removal: says the merchant must be told by the admin', async () => {
    m.get.mockResolvedValue(ok({ requests: [row({})] }));
    m.post.mockResolvedValue(ok({ removed: true, notified: false }));
    render(<SigninRecovery />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove two-step' }));
    expect(await screen.findByText('Two-step sign-in removed. We could not send the notice, so please tell the merchant yourself.')).toBeTruthy();
  });

  it('pause cleared: says the owner must be told by the admin; the reason is capped at 500', async () => {
    m.get.mockResolvedValue(ok({ requests: [] }));
    m.post.mockResolvedValue(ok({ cleared: true, notified: false }));
    render(<SigninRecovery />);
    await screen.findByText('No requests waiting.');
    expect((screen.getByLabelText('Reason') as HTMLInputElement).maxLength).toBe(500);
    fireEvent.change(screen.getByLabelText('Account email'), { target: { value: 'owner@example.com' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'r' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear pause' }));
    expect(await screen.findByText('Sign-in pause cleared for owner@example.com. We could not send the notice, so please tell the owner yourself.')).toBeTruthy();
  });
});

describe('Sign-in help: clear a sign-in pause', () => {
  it('needs an email and a reason; runs through a step-up bound to the normalised email and reason', async () => {
    m.get.mockResolvedValue(ok({ requests: [] }));
    m.post.mockResolvedValue(ok({ cleared: true }));
    render(<SigninRecovery />);
    await screen.findByText('No requests waiting.');
    fireEvent.click(screen.getByRole('button', { name: 'Clear pause' }));
    expect(await screen.findByText('Enter the account email and a reason.')).toBeTruthy();
    expect(m.execute).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Account email'), { target: { value: ' Owner@Example.com ' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Owner called support' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear pause' }));
    await waitFor(() => expect(m.post).toHaveBeenCalled());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'signin_pause_clear', targetId: 'owner@example.com', params: { email: 'owner@example.com', reason: 'Owner called support' } }));
    expect(m.post).toHaveBeenCalledWith('/api/admin/signin-recovery', { action: 'clear_pause', email: 'owner@example.com', reason: 'Owner called support', stepUpId: 'step-1' });
  });

  it('shows the server’s refusal', async () => {
    m.get.mockResolvedValue(ok({ requests: [] }));
    m.post.mockResolvedValue(new Response(JSON.stringify({ error: 'You cannot clear your own sign-in pause.' }), { status: 403 }));
    render(<SigninRecovery />);
    await screen.findByText('No requests waiting.');
    fireEvent.change(screen.getByLabelText('Account email'), { target: { value: 'me@waaiio.com' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'r' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear pause' }));
    expect(await screen.findByText('You cannot clear your own sign-in pause.')).toBeTruthy();
  });
});
