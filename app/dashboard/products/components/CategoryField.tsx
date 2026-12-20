'use client';

import { useState } from 'react';
import { WhatsAppTitleHint } from '@/components/dashboard/WhatsAppTitleHint';

interface Props {
  value: string | null | undefined;
  categories: (string | null)[];
  onChange: (category: string) => void;
  id?: string;
  placeholder?: string;
  maxLength?: number;
}

const ADD_NEW = '__add_new_category__';

/** "Signature  Oils " and "signature oils" are the same category. */
const sameName = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

export function findMatchingCategory(value: string, categories: (string | null)[]) {
  const normalized = sameName(value);
  if (!normalized) return undefined;
  return categories.filter((c): c is string => !!c)
    .sort((a, b) => a.localeCompare(b))
    .find(c => sameName(c) === normalized);
}

/**
 * Catalog category: pick one the business already uses, or "+ Add new category"
 * to type one. A typed name that matches an existing one (ignoring case and
 * spaces) uses the existing spelling, so "oils" does not become a second
 * "Oils" category in the bot menu.
 */
export default function CategoryField({
  value, categories, onChange, id = 'product-category',
  placeholder = 'New category name, e.g. Food, Drinks, Accessories', maxLength,
}: Props) {
  const current = value || '';
  const existing = Array.from(new Set(categories.filter((c): c is string => !!c && !!c.trim())))
    .sort((a, b) => a.localeCompare(b));
  // A business with no categories yet, or one picking "+ Add new", types the name.
  const [adding, setAdding] = useState(existing.length === 0);
  // The category before "+ Add new" was picked, put back if the merchant changes their mind.
  const [beforeAdding, setBeforeAdding] = useState('');
  // Keep a saved category that is not in the list (e.g. its only product) selectable.
  const options = current && !existing.includes(current) ? [...existing, current] : existing;

  // Category names are merchant text, including names that resemble the add action.
  let addNewValue = ADD_NEW;
  while (options.includes(addNewValue)) addNewValue += '_';
  const overLimit = maxLength !== undefined && current.trim().length > maxLength;
  const hintId = `${id}-hint`;
  const limitId = `${id}-limit`;
  const cancelId = `${id}-cancel`;

  const inputClass = 'w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100';

  function finishTyping() {
    if (overLimit) return;
    const typed = current.trim();
    const match = findMatchingCategory(typed, existing);
    if (match) {
      onChange(match);
      setAdding(false);
    } else if (typed !== current) {
      onChange(typed);
    }
  }

  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">Category</label>
      {adding ? (
        <>
          <input
            id={id}
            type="text"
            value={current}
            autoFocus={existing.length > 0}
            onChange={e => onChange(e.target.value)}
            onBlur={e => { if (e.relatedTarget?.id !== cancelId) finishTyping(); }}
            placeholder={placeholder}
            maxLength={maxLength}
            aria-invalid={overLimit || undefined}
            aria-describedby={maxLength === undefined ? hintId : `${hintId} ${limitId}`}
            className={inputClass}
          />
          <WhatsAppTitleHint id={hintId} value={current} />
          {existing.length > 0 && (
            <button
              id={cancelId}
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={() => { onChange(beforeAdding); setAdding(false); }}
              className="mt-1 text-xs font-medium text-brand hover:underline"
            >
              Choose an existing category instead
            </button>
          )}
        </>
      ) : (
        <select
          id={id}
          value={current}
          onChange={e => {
            if (e.target.value === addNewValue) {
              setBeforeAdding(current);
              onChange('');
              setAdding(true);
            } else {
              onChange(e.target.value);
            }
          }}
          aria-invalid={overLimit || undefined}
          aria-describedby={maxLength === undefined ? undefined : limitId}
          className={inputClass}
        >
          <option value="">No category</option>
          {options.map(c => <option key={c} value={c}>{c}</option>)}
          <option value={addNewValue}>+ Add new category</option>
        </select>
      )}
      {maxLength !== undefined && (
        <p id={limitId} role={overLimit ? 'alert' : undefined} className={`mt-1 text-xs ${overLimit ? 'text-red-600 dark:text-red-400' : 'text-gray-500 dark:text-gray-400'}`}>
          {overLimit ? `Category must be ${maxLength} characters or fewer.` : `Optional, up to ${maxLength} characters.`}
        </p>
      )}
    </div>
  );
}
