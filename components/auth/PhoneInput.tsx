'use client';

import { useState, useEffect, useRef } from 'react';
import { type CountryCode } from '@/lib/constants';
import { getCountry, loadCountries, type CountryRow } from '@/lib/countries';
import { getCountries, getCountryCallingCode, parsePhoneNumberFromString, type CountryCode as PhoneCountryCode } from 'libphonenumber-js';

interface PhoneInputProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  countryCode?: CountryCode;
  onCountryChange?: (cc: CountryCode) => void;
  /** Optional id for the number box, so a caller's <label htmlFor> names it. */
  inputId?: string;
  /**
   * Opt-in: accept a number typed or pasted with its country code (2348031234567) or its leading 0
   * (08031234567) instead of cutting it to the first national digits. Anything still too long sends ''.
   */
  acceptFullNumber?: boolean;
  /** Notification recipients may be in any valid international phone country. */
  international?: boolean;
}

const internationalCountries = getCountries().map(code => ({
  code,
  dialing_code: `+${getCountryCallingCode(code)}`,
  flag: String.fromCodePoint(...[...code].map(letter => 0x1f1e6 + letter.charCodeAt(0) - 65)),
}));

type CountryOption = Pick<CountryRow, 'code' | 'dialing_code' | 'flag'>;

export function PhoneInput({ value, onChange, disabled, countryCode = 'NG', onCountryChange, inputId, acceptFullNumber, international = false }: PhoneInputProps) {
  const [cc, setCc] = useState<CountryCode>(international && !internationalCountries.some(option => option.code === countryCode) ? 'NG' : countryCode);
  const [countryOptions, setCountryOptions] = useState<CountryOption[]>(international ? internationalCountries : []);
  const country = getCountry(cc);
  const dialingCode = (international ? internationalCountries.find(option => option.code === cc)?.dialing_code : country?.dialing_code) ?? '+234';
  const phoneDigits = country?.phone_digits ?? 10;
  const phonePlaceholder = country?.phone_placeholder ?? (international ? 'Phone number' : '');

  useEffect(() => {
    if (!international) loadCountries().then(list => setCountryOptions(list));
  }, [international]);

  const [raw, setRaw] = useState(() => {
    if (!value) return '';
    if (value.startsWith('+') && value.startsWith(dialingCode)) {
      return value.slice(dialingCode.length);
    }
    return value.replace(/^\+/, '');
  });

  // A parent-selected customer/reset must update the visible input. Ignore our
  // own emissions so an incomplete manually typed number is not erased.
  const lastEmitted = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (value === lastEmitted.current) return;
    lastEmitted.current = undefined;
    if (international && value.startsWith('+')) {
      const parsed = parsePhoneNumberFromString(value);
      if (parsed?.country) {
        setCc(parsed.country);
        setRaw(parsed.nationalNumber);
        return;
      }
      // Non-geographic international numbers do not have a country flag.
      if (parsed?.isValid()) {
        setRaw(parsed.number);
        return;
      }
    }
    if (value.startsWith('+') && countryOptions.length === 0) return;
    const matches = countryOptions.filter(option => value.startsWith(option.dialing_code));
    const selected = matches.find(option => option.code === cc)
      || matches.find(option => option.code === countryCode)
      || matches.sort((a, b) => b.dialing_code.length - a.dialing_code.length)[0];
    if (value.startsWith('+') && selected) {
      setCc(selected.code as CountryCode);
      setRaw(value.slice(selected.dialing_code.length));
    } else {
      setRaw(value.replace(/^\+/, ''));
    }
  }, [value, countryOptions, countryCode, international]);

  function handleCountryChange(newCode: CountryCode) {
    setCc(newCode);
    setRaw('');
    lastEmitted.current = '';
    onChange('');
    onCountryChange?.(newCode);
  }

  function handleChange(e: React.ChangeEvent<HTMLInputElement>) {
    if (international) {
      const typed = e.target.value;
      const parsed = parsePhoneNumberFromString(typed.trim(), { defaultCountry: cc as PhoneCountryCode, extract: false });
      const full = parsed?.isValid() ? parsed.number : '';
      if (full && typed.trim().startsWith('+') && parsed?.country) {
        setCc(parsed.country);
        setRaw(parsed.nationalNumber);
        onCountryChange?.(parsed.country);
      } else {
        setRaw(typed);
      }
      lastEmitted.current = full;
      onChange(full);
      return;
    }
    if (acceptFullNumber) {
      const typed = e.target.value.replace(/\D/g, '').slice(0, 15);
      const dial = dialingCode.replace(/\D/g, '');
      let national = typed;
      if (typed.length === dial.length + phoneDigits && typed.startsWith(dial)) national = typed.slice(dial.length);
      else if (typed.length === phoneDigits + 1 && typed.startsWith('0')) national = typed.slice(1);
      setRaw(typed);
      const full = national.length === phoneDigits ? `${dialingCode}${national}` : '';
      lastEmitted.current = full;
      onChange(full);
      return;
    }
    const digits = e.target.value.replace(/\D/g, '').slice(0, phoneDigits);
    setRaw(digits);
    const next = digits.length === phoneDigits ? `${dialingCode}${digits}` : '';
    lastEmitted.current = next;
    onChange(next);
  }

  return (
    <div className="flex rounded-lg border border-gray-300 focus-within:border-brand focus-within:ring-1 focus-within:ring-brand">
      <select
        value={cc}
        onChange={(e) => handleCountryChange(e.target.value as CountryCode)}
        disabled={disabled}
        className="rounded-l-lg bg-gray-50 px-2 py-3 text-sm font-medium text-gray-600 border-r border-gray-300 outline-none"
        aria-label="Country code"
      >
        {countryOptions.map(opt => (
          <option key={opt.code} value={opt.code}>{opt.flag} {opt.dialing_code}</option>
        ))}
      </select>
      <input
        id={inputId}
        type="tel"
        inputMode="numeric"
        placeholder={phonePlaceholder}
        value={raw}
        onChange={handleChange}
        disabled={disabled}
        className="w-full rounded-r-lg px-3 py-3 text-sm outline-none disabled:bg-gray-100"
        // Full-number mode: no character limit, so a pasted "+234 803 123 4567" arrives whole; digits are capped in handleChange.
        maxLength={international ? 50 : acceptFullNumber ? undefined : phoneDigits}
        autoComplete="tel-national"
      />
    </div>
  );
}
