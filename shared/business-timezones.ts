/**
 * The time zone a new business is created with (Owner decision 2026-12-17).
 * Bookings, reminders and slot times read businesses.timezone, whose column
 * default is Africa/Lagos, so it must be set from the business's country.
 *
 * One-zone countries are set automatically. The US and Canada span several
 * zones, so the person onboarding picks one from the list below (Admin Onboard
 * Customer and self-serve Get Started). Every choice fits
 * timezoneFitsCountry (lib/bot/flows/shared/table-same-day.ts).
 * Other countries keep the column default, as before.
 */

export interface TimezoneChoice { value: string; label: string }

const FIXED_COUNTRY_TIMEZONE: Readonly<Record<string, string>> = {
  NG: 'Africa/Lagos',
  GH: 'Africa/Accra',
  GB: 'Europe/London',
};

const COUNTRY_TIMEZONE_CHOICES: Readonly<Record<string, readonly TimezoneChoice[]>> = {
  US: [
    { value: 'America/New_York', label: 'Eastern (New York)' },
    { value: 'America/Chicago', label: 'Central (Chicago)' },
    { value: 'America/Denver', label: 'Mountain (Denver)' },
    { value: 'America/Phoenix', label: 'Arizona (Phoenix)' },
    { value: 'America/Los_Angeles', label: 'Pacific (Los Angeles)' },
    { value: 'America/Anchorage', label: 'Alaska (Anchorage)' },
    { value: 'Pacific/Honolulu', label: 'Hawaii (Honolulu)' },
  ],
  CA: [
    { value: 'America/St_Johns', label: 'Newfoundland (St. John’s)' },
    { value: 'America/Halifax', label: 'Atlantic (Halifax)' },
    { value: 'America/Toronto', label: 'Eastern (Toronto)' },
    { value: 'America/Winnipeg', label: 'Central (Winnipeg)' },
    { value: 'America/Regina', label: 'Saskatchewan (Regina)' },
    { value: 'America/Edmonton', label: 'Mountain (Edmonton)' },
    { value: 'America/Vancouver', label: 'Pacific (Vancouver)' },
  ],
};

export const TIMEZONE_REQUIRED = 'Choose the business time zone';
export const TIMEZONE_INVALID = 'The time zone does not match the business country';

/** The zones to pick from for `country`; empty when the zone is set automatically. */
export function timezoneChoicesFor(country: string | null | undefined): readonly TimezoneChoice[] {
  return COUNTRY_TIMEZONE_CHOICES[String(country || '').toUpperCase()] || [];
}

/**
 * The timezone to store for a new business, or undefined to keep the column default.
 * Throws (TIMEZONE_REQUIRED / TIMEZONE_INVALID) when the country needs a choice
 * and `requested` is missing or not one of its zones.
 */
export function resolveBusinessTimezone(country: string | null | undefined, requested: string | null | undefined): string | undefined {
  const code = String(country || '').toUpperCase();
  const fixed = FIXED_COUNTRY_TIMEZONE[code];
  if (fixed) return fixed;
  const choices = COUNTRY_TIMEZONE_CHOICES[code];
  if (!choices) return undefined;
  const value = String(requested || '').trim();
  if (!value) throw new Error(TIMEZONE_REQUIRED);
  if (!choices.some(choice => choice.value === value)) throw new Error(TIMEZONE_INVALID);
  return value;
}
