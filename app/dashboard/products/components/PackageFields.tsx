'use client';

import { parseFormWeight, weightInputText, type PackageSize } from '@/lib/products/package';

interface Props {
  packageSize: PackageSize | null | undefined;
  weightGrams: number | null | undefined;
  /** What the shop typed in the weight box; undefined until they type, so an untouched saved weight is kept as is. */
  weightInput: string | undefined;
  onChange: (next: { package_size: PackageSize | null; weight_input: string }) => void;
}

/**
 * M614: package size and weight per item, shown to delivery riders before they accept (Owner 2026-12-10, W1-W7b).
 * Every shop sees these (Q9); both are optional.
 */
export default function PackageFields({ packageSize, weightGrams, weightInput, onChange }: Props) {
  const typed = weightInput ?? weightInputText(weightGrams);
  const size = packageSize ?? null;
  const parsed = parseFormWeight(typed);
  const error = parsed.ok ? null : parsed.error;
  const field = 'w-full rounded-lg border border-gray-200 px-3 py-2.5 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100';

  return (
    <div className="space-y-3">
      <div>
        <label htmlFor="product-package-size" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
          Package size (for delivery riders)
        </label>
        <select
          id="product-package-size"
          value={size ?? ''}
          onChange={e => onChange({ package_size: (e.target.value || null) as PackageSize | null, weight_input: typed })}
          aria-describedby="product-package-size-help"
          className={field}
        >
          <option value="">Not set</option>
          <option value="small">Small — fits in a bag</option>
          <option value="medium">Medium — needs a delivery box</option>
          <option value="large">Large — needs a car or van</option>
        </select>
        <p id="product-package-size-help" className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
          Riders see this before they accept a delivery. Leave it as Not set if you don&apos;t use riders.
        </p>
      </div>
      <div>
        <label htmlFor="product-weight" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
          Weight per item (kg), optional
        </label>
        <input
          id="product-weight"
          type="text"
          inputMode="decimal"
          autoComplete="off"
          value={typed}
          onChange={e => onChange({ package_size: size, weight_input: e.target.value })}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'product-weight-help product-weight-error' : 'product-weight-help'}
          className={field}
        />
        <p id="product-weight-help" className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
          Include the packaging. Riders see the total for the order.
        </p>
        {error && (
          <p id="product-weight-error" role="alert" className="mt-1 text-xs text-red-600 dark:text-red-400">{error}</p>
        )}
      </div>
    </div>
  );
}
