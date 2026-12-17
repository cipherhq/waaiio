// @vitest-environment jsdom
/** Owner decision 2026-12-17: Get Started asks US/Canada businesses for their time zone (required); UK/NG show no picker. */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => null }));
const { StepDetails } = await import('../StepDetails');

afterEach(cleanup);

// Every other field is filled and agreed, so only the time zone can hold the submit back.
function details(selectedCountry: string, timezone: string, setTimezone = vi.fn()) {
  const filled: Record<string, unknown> = {
    selectedCountry, timezone, setTimezone, waMethod: 'shared', selectedPlan: 'free', discoveredWabas: [], nameCheckStatus: 'idle', botCodeStatus: 'available',
    fbConnectionData: null, firstName: 'Ada', lastName: 'Obi', name: 'Bliss', city: 'Austin', businessPhone: '+15125550123', customBotCode: 'BLISS',
    agreedToTerms: true, agreedToDataProcessing: true, loading: false, localTiers: {},
  };
  const props = new Proxy(filled, {
    get: (t, k: string) => (k in t ? t[k] : /^(set|handle|on|launch)/.test(k) ? () => {} : /^(fb|ownNumber)/.test(k) ? false : ''),
    has: () => true,
  });
  render(<StepDetails {...(props as any)} />);
  return setTimezone;
}
const submit = () => screen.getByRole('button', { name: /Start Free Trial/ }) as HTMLButtonElement;

describe('Get Started time zone', () => {
  it('US: the picker is required and holds the submit back until a zone is chosen', () => {
    const setTimezone = details('US', '');
    const zone = screen.getByLabelText('Time zone *') as HTMLSelectElement;
    expect(zone.value).toBe('');
    expect(submit().disabled).toBe(true);
    fireEvent.change(zone, { target: { value: 'America/Chicago' } });
    expect(setTimezone).toHaveBeenCalledWith('America/Chicago');
  });

  it('US with a chosen zone can submit', () => {
    details('US', 'America/Chicago');
    expect(submit().disabled).toBe(false);
  });

  it('CA with a US-only zone counts as not chosen', () => {
    details('CA', 'America/Chicago');
    expect((screen.getByLabelText('Time zone *') as HTMLSelectElement).value).toBe('');
    expect(submit().disabled).toBe(true);
  });

  it.each(['GB', 'NG'])('%s: no picker, submit allowed', (country) => {
    details(country, '');
    expect(screen.queryByLabelText('Time zone *')).toBeNull();
    expect(submit().disabled).toBe(false);
  });
});
