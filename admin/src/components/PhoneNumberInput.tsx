/**
 * Phone number with a country flag picker for the Admin app.
 *
 * Mirrors the merchant app's PhoneInput (components/auth/PhoneInput.tsx, with
 * acceptFullNumber) — flag and dialling code in a picker, the national number
 * beside it — but takes its countries from the caller, because the merchant
 * component loads them through the Next.js Supabase client, which the Admin
 * Vite app does not have. Fully controlled, so a multi-step form keeps the
 * typed number when the step unmounts.
 */
export interface PhoneCountry {
  code: string;
  name: string;
  dialing_code: string;
  phone_digits?: number;
}

export interface PhoneValue {
  country: string;
  national: string;
}

/** Regional-indicator flag for a two-letter country code (NG → 🇳🇬). */
export function flagEmoji(code: string): string {
  if (!/^[A-Za-z]{2}$/.test(code)) return '';
  return String.fromCodePoint(...code.toUpperCase().split('').map(letter => 0x1f1e6 + letter.charCodeAt(0) - 65));
}

/**
 * Same reading as the merchant PhoneInput's acceptFullNumber mode: the number
 * may be typed as national digits (8031234567), with its leading 0
 * (08031234567) or with its country code (+234 803 123 4567). Returns E.164,
 * or null when it is not exactly the country's phone_digits long.
 */
export function phoneToE164(national: string, country: PhoneCountry | undefined): string | null {
  if (!country?.dialing_code) return null;
  const digits = String(national || '').replace(/\D/g, '');
  const dial = country.dialing_code.replace(/\D/g, '');
  const phoneDigits = Number(country.phone_digits) || 10;
  let local = digits;
  if (digits.length === dial.length + phoneDigits && digits.startsWith(dial)) local = digits.slice(dial.length);
  else if (digits.length === phoneDigits + 1 && digits.startsWith('0')) local = digits.slice(1);
  return local.length === phoneDigits ? `${country.dialing_code}${local}` : null;
}

interface PhoneNumberInputProps {
  id: string;
  /** Visible label text of the number box; the picker is named "<label> country". */
  label: string;
  countries: PhoneCountry[];
  value: PhoneValue;
  onChange: (value: PhoneValue) => void;
  required?: boolean;
  invalid?: boolean;
  describedBy?: string;
  placeholder?: string;
}

export default function PhoneNumberInput({ id, label, countries, value, onChange, required = false, invalid = false, describedBy, placeholder }: PhoneNumberInputProps) {
  return (
    <div className={`mt-1 flex rounded-lg border ${invalid ? 'border-red-500' : 'border-gray-300'} focus-within:border-brand focus-within:ring-1 focus-within:ring-brand`}>
      <select
        aria-label={`${label} country`}
        value={value.country}
        onChange={event => onChange({ country: event.target.value, national: value.national })}
        className="rounded-l-lg border-r border-gray-300 bg-gray-50 px-2 py-2 text-sm font-medium text-gray-700 outline-none"
      >
        {countries.map(country => (
          <option key={country.code} value={country.code}>{flagEmoji(country.code)} {country.dialing_code}</option>
        ))}
      </select>
      <input
        id={id}
        type="tel"
        inputMode="tel"
        autoComplete="tel-national"
        maxLength={20}
        placeholder={placeholder}
        value={value.national}
        onChange={event => onChange({ country: value.country, national: event.target.value })}
        required={required}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        className="w-full rounded-r-lg px-3 py-2 outline-none"
      />
    </div>
  );
}
