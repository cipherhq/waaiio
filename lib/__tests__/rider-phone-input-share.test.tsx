/**
 * @vitest-environment jsdom
 *
 * Riders page (Owner 2026-12-10, "fix the country number input with the country flags. allow copy link for rider
 * and share button"): the flag box starts on the shop's country and sends E.164 only once the number is complete;
 * Copy link and Share use the server-built invite link; the add route refuses a number too short for its country.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@/lib/countries', () => {
  const rows = [
    { code: 'NG', flag: '🇳🇬', dialing_code: '+234', phone_digits: 10, phone_placeholder: '8012345678' },
    { code: 'US', flag: '🇺🇸', dialing_code: '+1', phone_digits: 10, phone_placeholder: '2025550123' },
  ];
  return { loadCountries: async () => rows, getCountry: (c: string) => rows.find(r => r.code === c) ?? null };
});

import { RidersSection } from '@/components/dashboard/delivery/RidersSection';
import { riderPhoneValid, normaliseRiderPhone, canonicalRiderPhone } from '@/lib/rider-dispatch/server';
import { RIDER_COPY as C } from '@/lib/rider-dispatch/copy';

const LINK = 'https://waaiio.com/m/b1/rider/abcdefghij';
const LIST = { enabled: true, planOk: true, settings: { dispatch_enabled: false, prep_minutes: null, lead_minutes: 10 }, riders: [] };
let posts: Record<string, unknown>[];

beforeEach(() => {
  posts = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET') === 'POST') {
      posts.push(JSON.parse(String(init!.body)));
      return { ok: true, status: 200, json: async () => ({ ok: true, staffId: 's9', inviteLink: LINK }) } as Response;
    }
    return { ok: true, status: 200, json: async () => LIST } as Response;
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const phoneBox = () => screen.getByLabelText(C.phoneLabel) as HTMLInputElement;
const countryBox = () => screen.getByLabelText('Country code') as HTMLSelectElement;

async function addRider(digits: string) {
  fireEvent.change(screen.getByLabelText(C.nameLabel), { target: { value: 'Dayo' } });
  fireEvent.change(phoneBox(), { target: { value: digits } });
  fireEvent.click(screen.getByRole('button', { name: C.addButton }));
}

describe('rider number: the country-flag box', () => {
  it("starts on the shop's country with flags and sends the full number in E.164", async () => {
    render(<RidersSection businessId="b1" countryCode="US" />);
    await screen.findByRole('option', { name: '🇺🇸 +1' });
    expect(countryBox().value).toBe('US');
    expect(screen.getByRole('option', { name: '🇳🇬 +234' })).toBeTruthy();
    await addRider('2025550123');
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ businessId: 'b1', name: 'Dayo', phone: '+12025550123' });
  });

  it('a number shorter than its country needs is refused on the page and never sent', async () => {
    render(<RidersSection businessId="b1" countryCode="US" />);
    await screen.findByRole('option', { name: '🇺🇸 +1' });
    await addRider('202555012');
    expect(await screen.findByText(C.invalidPhone)).toBeTruthy();
    expect(posts).toHaveLength(0);
  });

  it('a number typed with its country code or leading 0 is kept whole, never cut to a different number', async () => {
    render(<RidersSection businessId="b1" countryCode="NG" />);
    await screen.findByRole('option', { name: '🇳🇬 +234' });
    // The browser cuts a paste at maxLength before onChange runs, so the box must have none in this mode.
    expect(phoneBox().maxLength).toBe(-1);
    await addRider('+234 803 123 4567');
    await waitFor(() => expect(posts[0]?.phone).toBe('+2348031234567'));
    fireEvent.change(phoneBox(), { target: { value: '08031234567' } });
    fireEvent.change(screen.getByLabelText(C.nameLabel), { target: { value: 'Dayo' } });
    fireEvent.click(screen.getByRole('button', { name: C.addButton }));
    await waitFor(() => expect(posts[1]?.phone).toBe('+2348031234567'));
    // Too long for any reading: refused on the page, not shortened into another number.
    await addRider('919876543210');
    expect(await screen.findByText(C.invalidPhone)).toBeTruthy();
    expect(posts).toHaveLength(2);
    expect(phoneBox().value).toBe('919876543210');
  });

  it('defaults to Nigeria when the shop has no country, and the flag can be changed', async () => {
    render(<RidersSection businessId="b1" countryCode={null} />);
    await screen.findByRole('option', { name: '🇳🇬 +234' });
    expect(countryBox().value).toBe('NG');
    fireEvent.change(countryBox(), { target: { value: 'US' } });
    await addRider('2025550123');
    await waitFor(() => expect(posts[0]?.phone).toBe('+12025550123'));
  });
});

describe('invite link: Copy link and Share', () => {
  async function added() {
    render(<RidersSection businessId="b1" countryCode="NG" />);
    await screen.findByRole('option', { name: '🇳🇬 +234' });
    await addRider('8012345678');
    await screen.findByText(/^Rider added\./);
  }

  it('S-W3 says the invite is being sent now and keeps the link on screen', async () => {
    await added();
    expect(screen.getByText("Rider added. We're sending Dayo an invite on WhatsApp now. If it doesn't arrive, use Copy link or Share below. They'll get your delivery jobs only after they accept and go on duty. Waaiio doesn't check riders' ID, and job messages stay on the rider's phone after delivery, so add only riders you trust.")).toBeTruthy();
    expect(screen.getByText(LINK)).toBeTruthy();
  });

  it('Copy link copies the server-built link and briefly says Copied', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await added();
    fireEvent.click(screen.getByRole('button', { name: C.copyLink }));
    expect(await screen.findByRole('button', { name: C.copied })).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith(LINK);
    await waitFor(() => expect(screen.getByRole('button', { name: C.copyLink })).toBeTruthy(), { timeout: 3000 });
  });

  it('Share uses the share sheet where the browser has one', async () => {
    const share = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, share });
    const open = vi.fn();
    vi.stubGlobal('open', open);
    await added();
    fireEvent.click(screen.getByRole('button', { name: C.share }));
    await waitFor(() => expect(share).toHaveBeenCalledWith({ url: LINK }));
    expect(open).not.toHaveBeenCalled();
  });

  it('Share opens WhatsApp with the link where there is no share sheet', async () => {
    vi.stubGlobal('navigator', { ...navigator, share: undefined });
    const open = vi.fn();
    vi.stubGlobal('open', open);
    await added();
    fireEvent.click(screen.getByRole('button', { name: C.share }));
    await waitFor(() => expect(open).toHaveBeenCalledWith(`https://wa.me/?text=${encodeURIComponent(LINK)}`, '_blank', 'noopener,noreferrer'));
  });
});

describe('Re-invite wording (S-W4e)', () => {
  it('says the invite is being sent again', async () => {
    const rider = { id: 's1', name: 'Ade', phone: '+2348011111111', status: 'invited', since: null, invitedAt: '2026-12-08T09:00:00Z', inviteExpired: true, inviteFailed: false, onDutySince: null, jobRef: null };
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => ({
      ok: true, status: 200,
      json: async () => ((init?.method ?? 'GET') === 'PATCH' ? { ok: true, reinvitesLeft: 1 } : { ...LIST, riders: [rider] }),
    }) as Response));
    render(<RidersSection businessId="b1" countryCode="NG" />);
    fireEvent.click(await screen.findByRole('button', { name: C.reinvite }));
    expect(await screen.findByText(/^Sending the invite again to Ade\. /)).toBeTruthy();
  });
});

describe('saved number is canonical E.164 (canonicalRiderPhone)', () => {
  it('drops a typed trunk 0 (UK), keeps a clean number, refuses an invalid one', () => {
    expect(canonicalRiderPhone(normaliseRiderPhone('+44 07911 123456')!)).toBe('447911123456');
    expect(canonicalRiderPhone(normaliseRiderPhone('+44 7911 123456')!)).toBe('447911123456');
    expect(canonicalRiderPhone(normaliseRiderPhone('+234 803 123 4567')!)).toBe('2348031234567');
    expect(canonicalRiderPhone(normaliseRiderPhone('+234 0803 123 456')!)).toBeNull();
  });
});

describe('add route number check (riderPhoneValid)', () => {
  it('refuses +1 with 9 digits and a leading-0 Nigerian number, accepts full US and Nigerian numbers', () => {
    expect(riderPhoneValid(normaliseRiderPhone('+1 202 555 012')!)).toBe(false);
    expect(riderPhoneValid(normaliseRiderPhone('+1 202 555 0123')!)).toBe(true);
    expect(riderPhoneValid(normaliseRiderPhone('+234 801 234 5678')!)).toBe(true);
    expect(riderPhoneValid(normaliseRiderPhone('+234 801 234 567')!)).toBe(false);
    // A Nigerian number typed with its leading 0 in the +234 box: the right length, not a real number.
    expect(riderPhoneValid(normaliseRiderPhone('+234 0803 123 456')!)).toBe(false);
  });
});
