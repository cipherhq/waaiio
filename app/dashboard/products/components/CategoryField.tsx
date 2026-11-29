'use client';

import { useState } from 'react';
import { WhatsAppTitleHint } from '@/components/dashboard/WhatsAppTitleHint';

interface Props {
  value: string | null | undefined;
  categories: (string | null)[];
  onChange: (category: string) => void;
}

const ADD_NEW = '__add_new_category__';

/** "Signature  Oils " and "signature oils" are the same category. */
const sameName = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Product category: pick one the business already uses, or "+ Add new category"
 * to type one. A typed name that matches an existing one (ignoring case and
 * spaces) uses the existing spelling, so "oils" does not become a second
 * "Oils" category in the bot menu.
 */
export default function CategoryField({ value, categories, onChange }: Props) {
  const current = value || '';
  const existing = Array.from(new Set(categories.filter((c): c is string => !!c && !!c.trim())))
    .sort((a, b) => a.localeCompare(b));
  // A business with no categories yet, or one picking "+ Add new", types the name.
  const [adding, setAdding] = useState(existing.length === 0);
  // The category before "+ Add new" was picked, put back if the merchant changes their mind.
  const [beforeAdding, setBeforeAdding] = useState('');
  // Keep a saved category that is not in the list (e.g. its only product) selectable.
  const options = current && !existing.includes(current) ? [...existing, current] : existing;

  const inputClass = 'w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100';

  function finishTyping() {
    const typed = current.trim();
    const match = typed ? existing.find(c => sameName(c) === sameName(typed)) : undefined;
    if (match) {
      onChange(match);
      setAdding(false);
    } else if (typed !== current) {
      onChange(typed);
    }
  }

  return (
    <div>
      <label htmlFor="product-category" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">Category</label>
      {adding ? (
        <>
          <input
            id="product-category"
            type="text"
            value={current}
            autoFocus={existing.length > 0}
            onChange={e => onChange(e.target.value)}
            onBlur={finishTyping}
            placeholder="New category name, e.g. Food, Drinks, Accessories"
            aria-describedby="product-category-hint"
            className={inputClass}
          />
          <WhatsAppTitleHint id="product-category-hint" value={current} />
          {existing.length > 0 && (
            <button
              type="button"
              onClick={() => { onChange(beforeAdding); setAdding(false); }}
              className="mt-1 text-xs font-medium text-brand hover:underline"
            >
              Choose an existing category instead
            </button>
          )}
        </>
      ) : (
        <select
          id="product-category"
          value={current}
          onChange={e => {
            if (e.target.value === ADD_NEW) {
              setBeforeAdding(current);
              onChange('');
              setAdding(true);
            } else {
              onChange(e.target.value);
            }
          }}
          className={inputClass}
        >
          <option value="">No category</option>
          {options.map(c => <option key={c} value={c}>{c}</option>)}
          <option value={ADD_NEW}>+ Add new category</option>
        </select>
      )}
    </div>
  );
}
