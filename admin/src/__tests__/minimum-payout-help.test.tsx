/**
 * AT-10a (refund fix PR 1), W18: the minimum payout editor in Platform Settings
 * tells the admin the amounts are whole units, not cents.
 *
 * Approved words (W18): "Whole units, not cents. 25 means $25."
 * Rendered test: the real PlatformSettings page with its database client faked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const W18 = 'Whole units, not cents. 25 means $25.';

const { mockSettings, mockAdminDb, mockSupabase } = vi.hoisted(() => {
  const mockSettings: Array<Record<string, unknown>> = [];
  function chain() {
    const c: Record<string, any> = {};
    c.select = vi.fn().mockReturnValue(c);
    c.order = vi.fn().mockImplementation(() => ({ data: [...mockSettings], error: null }));
    c.insert = vi.fn().mockReturnValue({ error: null });
    c.update = vi.fn().mockReturnValue(c);
    c.delete = vi.fn().mockReturnValue(c);
    c.eq = vi.fn().mockReturnValue({ error: null });
    return c;
  }
  const mockAdminDb = { from: vi.fn(() => chain()), rpc: vi.fn().mockResolvedValue({ error: null }) };
  const mockSupabase = {
    auth: { getSession: vi.fn().mockResolvedValue({ data: { session: { user: { id: 'test-user-id' }, access_token: 't' } } }) },
  };
  return { mockSettings, mockAdminDb, mockSupabase };
});

vi.mock('@/lib/supabase', () => ({ supabase: mockSupabase, adminDb: mockAdminDb }));
vi.mock('@/components/AdminLayout', () => ({
  useAdminSession: vi.fn().mockReturnValue({ userId: 'test-user-id', email: 'admin@test.com', role: 'admin' }),
}));
vi.mock('@/lib/auditLog', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/formatters', () => ({ fmtDateTime: vi.fn((d: string) => d) }));

import PlatformSettings from '../pages/PlatformSettings';
import { MINIMUM_PAYOUT_UNITS_HELP } from '@shared/country-amounts';

const row = (key: string, value: unknown) => ({
  key, value, description: null, updated_by: null, updated_at: null, created_at: '2026-01-01T00:00:00Z',
});

async function openPaymentsTab() {
  const user = userEvent.setup();
  render(<PlatformSettings />);
  await waitFor(() => expect(screen.getByRole('button', { name: /Payments & Payouts/i })).toBeInTheDocument());
  await user.click(screen.getByRole('button', { name: /Payments & Payouts/i }));
}

describe('W18: minimum payout help text', () => {
  beforeEach(() => {
    mockSettings.length = 0;
    vi.clearAllMocks();
    mockSupabase.auth.getSession.mockResolvedValue({ data: { session: { user: { id: 'test-user-id' }, access_token: 't' } } });
  });

  it('the shared string is exactly the approved W18 words', () => {
    expect(MINIMUM_PAYOUT_UNITS_HELP).toBe(W18);
  });

  it('is shown in the minimum payout editor, once, with exactly the approved words', async () => {
    mockSettings.push(row('minimum_payout', { NG: 5000, US: 25, GB: 20, CA: 25, GH: 50 }));
    await openPaymentsTab();
    const help = screen.getAllByTestId('minimum-payout-units-help');
    expect(help).toHaveLength(1);
    expect(help[0]).toHaveTextContent(W18);
    expect(help[0].textContent).toBe(W18);
  });

  it('is not shown in the minimum bank transfer editor', async () => {
    mockSettings.push(row('minimum_bank_transfer', { NG: 1000, GH: 10 }));
    await openPaymentsTab();
    expect(screen.getByText(/Nigeria/)).toBeInTheDocument();
    expect(screen.queryByTestId('minimum-payout-units-help')).not.toBeInTheDocument();
    expect(screen.queryByText(W18)).not.toBeInTheDocument();
  });
});
