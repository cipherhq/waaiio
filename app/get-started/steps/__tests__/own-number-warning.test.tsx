// @vitest-environment jsdom
/** Sign-up, own number (S4 words B1 to B13, Owner-approved 2026-12-01): exact text with the switch off and open. */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';

vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => null }));
vi.mock('@/components/ui/AddressAutocomplete', () => ({ default: () => null }));
vi.mock('@/components/dashboard/MerchantNotificationRecipients', () => ({ MerchantNotificationRecipients: () => null }));
vi.mock('@/components/ui/StyledQRCode', () => ({ StyledQRCode: () => null }));
const { StepDetails } = await import('../StepDetails');
const { StepSuccess } = await import('../StepSuccess');

beforeEach(() => vi.stubGlobal('fetch', vi.fn(async () => new Response('{}'))));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const text = () => (document.body.textContent || '').replace(/\s+/g, ' ');
const info = () => screen.getByTestId('own-number-info');

// Every prop the details step needs: no-op setters, empty values.
function details(ownNumberOpen: boolean, setWaMethod = vi.fn()) {
  const props = new Proxy({ ownNumberOpen, setWaMethod, waMethod: 'shared', selectedCountry: 'NG', selectedPlan: 'free', discoveredWabas: [], nameCheckStatus: 'idle', botCodeStatus: 'idle', fbConnectionData: null } as Record<string, unknown>, {
    get: (t, k: string) => (k in t ? t[k] : /^(set|handle|on)/.test(k) ? () => {} : typeof k === 'string' && /^(fb|agreed|loading)/.test(k) ? false : ''),
    has: () => true,
  });
  render(<StepDetails {...(props as any)} />);
  return setWaMethod;
}
function success(ownNumberOpen: boolean) {
  render(<StepSuccess loading={false} ownNumberOpen={ownNumberOpen} successData={{ bot_code: 'CITADEL', business_id: '123e4567-e89b-12d3-a456-426614174000' }} waMethod="shared" waLink="https://www.waaiio.com/m/CITADEL" qrLink="https://www.waaiio.com/m/123e4567-e89b-12d3-a456-426614174000" category="shop" selectedCapabilities={['ordering']} error="" setStep={vi.fn()} setError={vi.fn()} fbConnectionData={null} />);
}

describe('sign-up details', () => {
  it('off', () => {
    details(false);
    expect(text()).toContain("WhatsApp ConnectionCustomers reach you on Waaiio's shared number.");
    expect(info().textContent).toBe("Your own numberComing soonYou can't connect one yet, so there's no need to buy a new SIM.");
  });
  it('open', () => {
    details(true);
    expect(text()).toContain("WhatsApp ConnectionYou start on Waaiio's shared number. You can connect your own number later, on any plan.");
    expect(info().textContent).toBe('Your own numberConnect it from your dashboard after sign-up. You need an email you confirm with a code from us, a new SIM, a Facebook business account and a card on your Meta account.');
  });
  it.each([false, true])('open=%s: the own number is not a choice, and the shared number is unchanged (B3)', (open) => {
    const setWaMethod = details(open);
    expect(info().closest('button')).toBeNull();
    fireEvent.click(info());
    expect(setWaMethod).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: "Use Waaiio's shared number Get started instantly — no setup needed" })).toBeTruthy();
    // B5, B6: the third choice and the "after signup" box are gone in both states.
    expect(text()).not.toMatch(/Waaiio-managed|Contact sales|after signup|brand-new number|own-number-warning/);
  });
});

describe('sign-up success', () => {
  const BOTH = ['This link stays the same even if your WhatsApp number changes. Set up your bot below so customers can order from you.', 'Add your services, products, or events so customers can use your bot.'];
  it('off: no buttons in the box', () => {
    success(false);
    for (const line of BOTH) expect(text()).toContain(line);
    expect(info().textContent).toBe("Your own numberComing soonYou can't connect one yet, so there's no need to buy a new SIM. Customers reach you on Waaiio's shared number.");
    expect(info().querySelectorAll('a, button')).toHaveLength(0);
    expect(screen.queryByText('Do this later')).toBeNull();
    expect(screen.getByRole('link', { name: 'Go to Dashboard' })).toBeTruthy();
  });
  it('open', () => {
    success(true);
    for (const line of BOTH) expect(text()).toContain(line);
    expect(info().textContent).toBe("Want your own number?You're on Waaiio's shared number now. You can connect your own on any plan: an email you confirm with a code from us, a new SIM, a Facebook business account and a card on your Meta account. Meta bills you for WhatsApp messages. Waaiio adds no WhatsApp message fee. Plan and transaction fees still apply.Connect my own numberDo this later");
    expect(screen.getByRole('link', { name: 'Connect my own number' }).getAttribute('href')).toBe('/dashboard/whatsapp/connect');
    expect(screen.getByRole('link', { name: 'Do this later' }).getAttribute('href')).toBe('/dashboard');
  });
  it.each([false, true])('open=%s: no untrue charge or every-plan promise', (open) => {
    success(open);
    expect(text()).not.toMatch(/usage charges|every plan|Connect WhatsApp and set up|once WhatsApp is connected/i);
  });
});

describe('sign-up wizard (source: the plan panel is normally skipped)', () => {
  const wizard = readFileSync('app/get-started/OnboardingWizard.tsx', 'utf8');
  it('the plan panel has both texts', () => {
    expect(wizard).toContain("ownNumberOpen ? 'Connect your own WhatsApp number on any plan' : 'Your own WhatsApp number: coming soon'");
  });
  it('an old draft never restores the own-number choice, and sign-up sends shared', () => {
    expect(wizard).not.toContain('setWaMethod(draft.waMethod)');
    expect(wizard).toContain("wa_method: 'shared'");
  });
  it('the never-shown own-number texts are gone (B14)', () => {
    expect(wizard).not.toMatch(/WA_OPTIONS|OWN_NUMBER_WARNINGS|COEXIST_WARNINGS|switch back|15 minutes/);
  });
  it('the connect page still carries its approved warning (off and open words, S4 part B)', () => {
    expect(readFileSync('app/dashboard/whatsapp/connect/page.tsx', 'utf8')).toContain('{words.newNumber}');
    const words = readFileSync('lib/own-number-setup-words.ts', 'utf8');
    expect(words).toContain('Use a brand-new number that has never had WhatsApp');
    expect(words).toContain('Use a new number that has never had WhatsApp, for example a new SIM.');
  });
});
