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

/** True when the lower-cased text appears in any of the given values. */
export function matchesText(text: string, values: Array<string | null | undefined>): boolean {
  const q = text.trim().toLowerCase();
  return !q || values.some(v => (v || '').toLowerCase().includes(q));
}
