/**
 * Quiet-shop pause editor (`starter_dormancy`, F19; M713 reads it, M718 lets it be saved).
 *
 * One row per country: on/off and how many quiet months before a Starter shop's WhatsApp bot
 * pauses. A blank months field uses the default (2 months, M713). Nothing is on until a row is
 * switched on and saved. Saving goes through the Platform Settings commercial save, which asks
 * for the same step-up code as every other commercial setting.
 *
 * Any global `enabled` / `months` already stored is kept as it is and shown read-only; this
 * screen edits only the per-country rows.
 */

import { useState } from 'react';
import { Plus, X } from 'lucide-react';
import {
  starterDormancyProblem,
  STARTER_DORMANCY_DEFAULT_MONTHS,
  STARTER_DORMANCY_MAX_MONTHS,
  STARTER_DORMANCY_MIN_MONTHS,
  type StarterDormancyConfig,
  type StarterDormancyCountry,
} from '@shared/starter-dormancy';

/** Marker key carried in the draft JSON while a row is incomplete, so Save stays disabled. */
const ROW_PROBLEM_KEY = '__row_problem__';

interface Row { country: string; enabled: boolean; months: string }

function parse(value: string): { global: StarterDormancyCountry; rows: Row[] } {
  let obj: Record<string, unknown> = {};
  try {
    const p = JSON.parse(value || '{}');
    if (p && typeof p === 'object' && !Array.isArray(p)) obj = p;
  } catch { /* an unreadable value starts empty */ }
  const global: StarterDormancyCountry = {};
  if (typeof obj.enabled === 'boolean') global.enabled = obj.enabled;
  if (typeof obj.months === 'number') global.months = obj.months;
  const bc = (obj.by_country && typeof obj.by_country === 'object' && !Array.isArray(obj.by_country))
    ? obj.by_country as Record<string, StarterDormancyCountry> : {};
  const rows = Object.entries(bc).map(([country, e]) => ({
    country,
    enabled: e?.enabled === true,
    months: typeof e?.months === 'number' ? String(e.months) : '',
  }));
  return { global, rows };
}

function rowsProblem(rows: Row[]): string | null {
  const seen = new Set<string>();
  for (const r of rows) {
    if (!/^[A-Z]{2}$/.test(r.country)) return 'Each country needs a two-letter code (e.g. NG).';
    if (seen.has(r.country)) return `${r.country} is listed twice.`;
    seen.add(r.country);
    if (r.months.trim() !== '') {
      const m = Number(r.months);
      if (!Number.isInteger(m) || m < STARTER_DORMANCY_MIN_MONTHS || m > STARTER_DORMANCY_MAX_MONTHS) {
        return `Months for ${r.country} must be a whole number from ${STARTER_DORMANCY_MIN_MONTHS} to ${STARTER_DORMANCY_MAX_MONTHS}.`;
      }
    }
  }
  return null;
}

export function serializeStarterDormancy(global: StarterDormancyCountry, rows: Row[]): string {
  const out: StarterDormancyConfig & { [ROW_PROBLEM_KEY]?: string } = { ...global };
  const problem = rowsProblem(rows);
  if (problem) {
    out[ROW_PROBLEM_KEY] = problem;
    return JSON.stringify(out, null, 2);
  }
  if (rows.length > 0) {
    out.by_country = {};
    for (const r of rows) {
      const entry: StarterDormancyCountry = { enabled: r.enabled };
      if (r.months.trim() !== '') entry.months = Number(r.months);
      out.by_country[r.country] = entry;
    }
  }
  return JSON.stringify(out, null, 2);
}

/** True when the draft cannot be saved (an incomplete row, or a value the validator refuses). */
export function hasStarterDormancyErrors(jsonStr: string): boolean {
  try {
    const p = JSON.parse(jsonStr);
    if (p && typeof p === 'object' && ROW_PROBLEM_KEY in p) return true;
    return starterDormancyProblem(p) !== null;
  } catch {
    return true;
  }
}

export function isStarterDormancyKey(key: string): boolean {
  return key === 'starter_dormancy';
}

export function StarterDormancyEditor({
  value,
  changed,
  onChange,
}: {
  value: string;
  changed: boolean;
  onChange: (val: string) => void;
}) {
  const [initial] = useState(() => parse(value));
  const [rows, setRows] = useState<Row[]>(initial.rows);
  const global = initial.global;
  const borderClass = changed ? 'border-brand bg-brand/5' : 'border-gray-200 bg-gray-50';
  const problem = rowsProblem(rows);

  function update(next: Row[]) {
    setRows(next);
    onChange(serializeStarterDormancy(global, next));
  }
  const setRow = (idx: number, patch: Partial<Row>) => update(rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));

  return (
    <div className={`rounded-lg border p-3 space-y-2 ${borderClass}`} data-testid="starter-dormancy-editor">
      <p className="text-xs text-gray-600">
        A Starter shop that takes no payment and buys no messaging credit for this many months has its WhatsApp
        bot paused. Its online shop stays open, and the bot comes back the day it takes a payment. Paying plans are
        never paused. Off until a country is switched on here.
      </p>
      {(global.enabled !== undefined || global.months !== undefined) && (
        <p className="text-[11px] text-gray-500" data-testid="starter-dormancy-global">
          All countries: {global.enabled === true ? 'on' : 'off'}
          {global.months !== undefined ? `, ${global.months} months` : ''}. A country row below overrides this.
        </p>
      )}

      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-gray-700">Countries</span>
        <button
          type="button"
          data-testid="starter-dormancy-add-country"
          onClick={() => update([...rows, { country: '', enabled: false, months: '' }])}
          className="flex items-center gap-1 rounded-md bg-gray-100 px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-200"
        >
          <Plus className="h-3 w-3" /> Add country
        </button>
      </div>
      {rows.length === 0 && (
        <p className="text-[11px] text-gray-400 italic">No countries yet. The pause is off everywhere.</p>
      )}
      {rows.map((row, idx) => (
        <div key={idx} className="flex items-end gap-3 rounded border border-gray-100 bg-white p-2" data-testid={`starter-dormancy-row-${idx}`}>
          <div className="w-16 shrink-0">
            <label htmlFor={`sd-country-${idx}`} className="block text-[10px] font-medium text-gray-500 mb-0.5">Country</label>
            <input
              id={`sd-country-${idx}`}
              type="text"
              maxLength={2}
              value={row.country}
              onChange={e => setRow(idx, { country: e.target.value.toUpperCase() })}
              placeholder="NG"
              className="w-full rounded border border-gray-200 px-2 py-1 text-sm uppercase outline-none focus:border-brand"
            />
          </div>
          <label className="flex items-center gap-1.5 pb-1.5 text-xs text-gray-700">
            <input
              type="checkbox"
              checked={row.enabled}
              onChange={e => setRow(idx, { enabled: e.target.checked })}
              aria-label={`Pause quiet shops in ${row.country || 'this country'}`}
            />
            {row.enabled ? 'On' : 'Off'}
          </label>
          <div className="w-28">
            <label htmlFor={`sd-months-${idx}`} className="block text-[10px] font-medium text-gray-500 mb-0.5">Quiet months</label>
            <input
              id={`sd-months-${idx}`}
              type="number"
              min={STARTER_DORMANCY_MIN_MONTHS}
              max={STARTER_DORMANCY_MAX_MONTHS}
              step={1}
              value={row.months}
              onChange={e => setRow(idx, { months: e.target.value })}
              placeholder={String(STARTER_DORMANCY_DEFAULT_MONTHS)}
              className="w-full rounded border border-gray-200 px-2 py-1 text-sm outline-none focus:border-brand"
            />
          </div>
          <button
            type="button"
            onClick={() => update(rows.filter((_, i) => i !== idx))}
            className="ml-auto shrink-0 rounded p-1 text-gray-300 hover:bg-red-50 hover:text-red-500"
            title="Remove country"
            aria-label={`Remove ${row.country || 'country'}`}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
      {problem && <p className="text-[11px] text-red-600" role="alert" data-testid="starter-dormancy-problem">{problem}</p>}
      <p className="text-[10px] text-gray-400">
        A blank months field uses the default of {STARTER_DORMANCY_DEFAULT_MONTHS} months. Saving asks for a step-up code.
      </p>
    </div>
  );
}
