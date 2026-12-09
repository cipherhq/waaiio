/** @vitest-environment jsdom */
/**
 * Settings → Payments → Accepted Payment Methods (Owner 2026-12-09):
 * - the section shows for every shop that takes payments (it was hidden by an
 *   operator-precedence bug for payment/ordering/ticketing shops);
 * - Bank Transfer (Paystack Pay with Transfer) is always on and cannot be unticked;
 * - saving another change keeps bank_transfer in the stored list.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PaymentsTab } from '@/app/dashboard/settings/tabs/PaymentsTab';
import type { SettingsTabProps } from '@/app/dashboard/settings/tabs/types';

const saved = vi.hoisted(() => ({ updates: [] as Array<{ table: string; values: Record<string, unknown> }> }));

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => ({
      select: () => ({ eq: () => ({ order: async () => ({ data: [], error: null }) }) }),
      update: (values: Record<string, unknown>) => {
        saved.updates.push({ table, values });
        return { eq: async () => ({ data: null, error: null }) };
      },
    }),
  }),
}));

const fixture = (capabilities: SettingsTabProps['capabilities'], paymentChannels: string[] | null): SettingsTabProps => ({
  business: {
    id: 'test-business', name: 'Test merchant', country_code: 'NG', subscription_tier: 'free', metadata: {},
    payment_channels: paymentChannels,
  } as unknown as SettingsTabProps['business'],
  capabilities, country: 'NG', curr: 'NGN', saving: false, saved: false,
  setSaving: vi.fn(), setSaved: vi.fn(), openSections: ['payment_methods'], toggleSection: vi.fn(),
});

beforeEach(() => {
  saved.updates = [];
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ credentials: [], zones: [] }) }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const checkbox = (label: string) => screen.getByText(label).closest('label')!.querySelector('input[type="checkbox"]') as HTMLInputElement;

describe('Accepted Payment Methods', () => {
  it.each([['payment'], ['ordering'], ['ticketing'], ['crowdfunding']] as const)('shows for a %s shop', capability => {
    render(<PaymentsTab {...fixture([capability] as SettingsTabProps['capabilities'], null)} />);
    expect(screen.getByRole('button', { name: 'Accepted Payment Methods' })).toBeTruthy();
  });

  it('stays hidden for a shop that takes no payments', () => {
    render(<PaymentsTab {...fixture([], null)} />);
    expect(screen.queryByRole('button', { name: 'Accepted Payment Methods' })).toBeNull();
  });

  it('Bank Transfer is ticked, locked and marked "Always on", even if an old saved list left it out', () => {
    render(<PaymentsTab {...fixture(['payment'], ['card'])} />);
    const transfer = checkbox('Bank Transfer');
    expect(transfer.checked).toBe(true);
    expect(transfer.disabled).toBe(true);
    expect(screen.getByText('Always on')).toBeTruthy();
    fireEvent.click(transfer);
    expect(transfer.checked).toBe(true);
    expect(saved.updates).toEqual([]);
  });

  it('unticking another method saves a list that still includes bank_transfer', async () => {
    render(<PaymentsTab {...fixture(['ordering'], null)} />);
    fireEvent.click(checkbox('USSD'));
    await waitFor(() => expect(saved.updates).toHaveLength(1));
    expect(saved.updates[0].table).toBe('businesses');
    const list = saved.updates[0].values.payment_channels as string[];
    expect(list).toContain('bank_transfer');
    expect(list).not.toContain('ussd');
  });

  it('Card can still be unticked, leaving transfer', async () => {
    render(<PaymentsTab {...fixture(['payment'], ['card', 'bank_transfer'])} />);
    const card = checkbox('Card (Visa, Mastercard, Verve)');
    expect(card.disabled).toBe(false);
    fireEvent.click(card);
    await waitFor(() => expect(saved.updates).toHaveLength(1));
    expect(saved.updates[0].values.payment_channels).toEqual(['bank_transfer']);
  });
});
