import { Search } from 'lucide-react';

/** A list page's own text search box (admin redesign F10); it filters the rows loaded on the page. */
export function ListSearchInput({ value, onChange, placeholder }: { value: string; onChange: (text: string) => void; placeholder: string }) {
  return (
    <div className="relative">
      <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" aria-hidden="true" />
      <input
        type="search"
        aria-label={placeholder}
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        className="rounded-lg border border-gray-300 py-2 pl-10 pr-3 text-sm text-gray-700 focus:border-brand focus:outline-none sm:w-72 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
      />
    </div>
  );
}

/**
 * True when the text appears in any of the given values (ignoring case), or,
 * when the text is a phone number, when it matches one of `phones` in any of
 * its stored forms (+234…, 234…, 080…), as quick search does.
 */
export function matchesText(text: string, values: Array<string | null | undefined>, phones: Array<string | null | undefined> = []): boolean {
  const q = text.trim().toLowerCase();
  if (!q) return true;
  if (values.some(v => (v || '').toLowerCase().includes(q))) return true;
  return phones.some(phone => matchesPhone(q, phone));
}

/**
 * Phone match that ignores the form a number was typed or stored in: compares
 * digits only, on the last 9 digits (the part every form shares) for a full
 * number, or without a leading 0 / 00 for a partial one.
 */
export function matchesPhone(text: string, phone: string | null | undefined): boolean {
  if (!phone || !/^[+\d\s().-]+$/.test(text)) return false;
  let typed = text.replace(/\D/g, '');
  if (typed.length < 7) return false;
  const stored = phone.replace(/\D/g, '');
  if (typed.length >= 9) return stored.includes(typed.slice(-9));
  typed = typed.replace(/^0+/, '');
  return stored.includes(typed);
}
