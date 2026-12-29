import { DirectoryBusinessEditor, SettingSummary } from '@/components/SettingFields';
import { useEffect, useState, useRef } from 'react';
import { supabase, adminDb } from '@/lib/supabase';
import { useAdminSession } from '@/components/AdminLayout';
import { adminApiPut, adminApiFetch, adminApiDelete } from '@/lib/adminApi';
import { AceDraftsCard } from '@/components/AceDraftsCard';
import { fmtDateTime } from '@/lib/formatters';
import { Settings, Plus, Pencil, Trash2, Save, X, AlertCircle } from 'lucide-react';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { FeeBankCard } from '@/components/FeeBankCard';
import { StarterDormancyEditor, hasStarterDormancyErrors, isStarterDormancyKey } from '@/components/StarterDormancyEditor';
import {
  isCountryAmountKey,
  validateCountryAmounts,
  COUNTRY_AMOUNT_COUNTRIES,
  COUNTRY_CURRENCY_SYMBOLS,
  COUNTRY_NAMES,
  COUNTRY_AMOUNT_HELP,
  MINIMUM_PAYOUT_UNITS_HELP,
} from '@shared/country-amounts';
import {
  isTopupPackagesKey,
  validateTopupPackages,
  TOPUP_ALLOWED_CURRENCIES,
  TOPUP_CURRENCY_SYMBOLS,
  TOPUP_CURRENCY_NAMES,
  TOPUP_MINOR_PER_MAJOR,
  TOPUP_LABEL_MAX_LEN,
  TOPUP_DESCRIPTION_MAX_LEN,
  TOPUP_MAX_PACKAGES_PER_CURRENCY,
  KNOWN_PACKAGE_KEYS,
  type TopupCurrency,
  type TopupPackage,
} from '@shared/topup-packages';

interface PlatformSetting {
  key: string;
  value: unknown;
  description: string | null;
  updated_by: string | null;
  updated_at: string | null;
  created_at: string;
}

interface GroupDef {
  label: string;
  keys: string[];
}

const GROUPS: GroupDef[] = [
  {
    label: 'Pricing & Fees',
    keys: ['pricing_tiers', 'conversation_limits', 'broadcast_limits', 'trial_days', 'annual_discount_percentage', 'default_platform_fee_percent'],
  },
  {
    label: 'Fee Policy',
    keys: ['fee_policy_enabled', 'category_fee_rates', 'messaging_financial_gate', 'messaging_reservation_ttl_seconds'],
  },
  {
    label: 'Messaging',
    keys: ['messaging_topup_packages', 'reply_fair_use'],
  },
  {
    label: 'Payments & Payouts',
    keys: ['transfer_expiry_hours', 'payout_cooling_period_days', 'minimum_payout', 'minimum_bank_transfer', 'fraud_velocity_threshold', 'invoice_expiry_days'],
  },
  {
    label: 'Bot & Automation',
    keys: ['starter_dormancy', 'bot_rate_limit_per_minute', 'customer_daily_reply_limit', 'customer_daily_reply_limit_max', 'customer_repeat_message_limit', 'ocr_confidence_threshold', 'abuse_cooldown_soft_minutes', 'abuse_cooldown_hard_minutes', 'contract_signing_hours'],
  },
  {
    label: 'Business Limits',
    keys: ['max_businesses_per_user', 'booking_defaults'],
  },
  {
    label: 'Directory',
    keys: ['directory_featured', 'directory_hidden'],
  },
  {
    label: 'App Versions',
    keys: ['privacy_version'],
  },
  {
    label: 'System',
    keys: ['maintenance_mode'],
  },
];

function getGroupLabel(key: string): string {
  for (const g of GROUPS) {
    if (g.keys.includes(key)) return g.label;
  }
  return 'Other';
}

function formatValue(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val;
  return JSON.stringify(val, null, 2);
}

/**
 * Structured editor for country-amount settings (minimum_bank_transfer, minimum_payout).
 * Shows one row per allowed country with currency symbol and number input.
 */
function CountryAmountEditor({
  settingKey,
  value,
  changed,
  onChange,
}: {
  settingKey: string;
  value: Record<string, number>;
  changed: boolean;
  onChange: (val: string) => void;
}) {
  const countries = COUNTRY_AMOUNT_COUNTRIES[settingKey] || [];
  const borderClass = changed ? 'border-brand bg-brand/5' : 'border-gray-200 bg-gray-50';
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({});

  function handleChange(cc: string, raw: string) {
    // Allow empty while typing, but mark as required
    const updated = { ...value };
    if (raw === '') {
      delete updated[cc];
    } else {
      const num = Number(raw);
      updated[cc] = num;
    }

    // Validate — every allowed country must have a value
    const errors: Record<string, string> = {};
    for (const country of countries) {
      if (!(country in updated)) {
        errors[country] = 'Required';
      }
    }
    for (const [country, val] of Object.entries(updated)) {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        errors[country] = 'Must be a number';
      } else if (val < 0) {
        errors[country] = 'Must be 0 or greater';
      } else if (!Number.isInteger(val)) {
        errors[country] = 'Must be a whole number';
      }
    }
    setLocalErrors(errors);

    onChange(JSON.stringify(updated, null, 2));
  }

  return (
    <div className={`rounded-lg border p-3 space-y-2 ${borderClass}`}>
      {countries.map(cc => {
        const symbol = COUNTRY_CURRENCY_SYMBOLS[cc] || cc;
        const name = COUNTRY_NAMES[cc] || cc;
        const currentVal = value[cc];
        const error = localErrors[cc];
        return (
          <div key={cc}>
            <div className="flex items-center gap-2">
              <label className="w-36 text-xs font-medium text-gray-500 shrink-0">
                {name} ({symbol})
              </label>
              <input
                type="number"
                min="0"
                step="1"
                value={currentVal !== undefined ? currentVal : ''}
                onChange={e => handleChange(cc, e.target.value)}
                onKeyDown={e => {
                  // Block decimal point, comma, letter e
                  if (e.key === '.' || e.key === ',' || e.key === 'e' || e.key === 'E') {
                    e.preventDefault();
                  }
                }}
                placeholder="0"
                className={`flex-1 rounded border px-2 py-1.5 text-sm outline-none focus:border-brand ${
                  error ? 'border-red-300 bg-red-50' : 'border-gray-200'
                }`}
              />
            </div>
            {error && <p className="ml-36 pl-2 text-[10px] text-red-500 mt-0.5">{error}</p>}
          </div>
        );
      })}
      {settingKey === 'minimum_payout' && (
        <p data-testid="minimum-payout-units-help" className="text-[10px] text-gray-500">{MINIMUM_PAYOUT_UNITS_HELP}</p>
      )}
      {Object.keys(localErrors).length > 0 && (
        <p className="text-[10px] text-red-500 font-medium">Fix errors above before saving.</p>
      )}
    </div>
  );
}

/** Check if a country-amount value has validation errors (for disabling Save) */
function hasCountryAmountErrors(key: string, jsonStr: string): boolean {
  try {
    const parsed = JSON.parse(jsonStr);
    const errors = validateCountryAmounts(key, parsed);
    return errors !== null;
  } catch {
    return true;
  }
}

/** Check if a topup-packages value has validation errors (for disabling Save) */
function hasTopupPackagesErrors(jsonStr: string): boolean {
  try {
    const parsed = JSON.parse(jsonStr);
    const errors = validateTopupPackages(parsed);
    return errors !== null;
  } catch {
    return true;
  }
}

/**
 * Per-currency, per-package editor for messaging_topup_packages.
 *
 * UI contract:
 * - Amounts are displayed and entered in MAJOR currency units (e.g. ₦1,000).
 * - On change, converts to minor units (× 100) before calling onChange.
 * - integer-only inputs; no decimals allowed.
 * - Each currency section shows its packages; add / remove rows; label required.
 */
interface TopupPackageRow {
  /** major-unit amount as typed by the admin (string to allow empty while typing) */
  amountMajor: string;
  label: string;
  description: string;
  /** Unknown fields from the stored package, preserved so the serializer can include
   *  them back → validator rejects them → Save is blocked with a clear error. */
  _unknownFields?: Record<string, unknown>;
}

type TopupEditorState = Record<TopupCurrency, TopupPackageRow[]> & {
  /** Unknown currency keys from the stored value, preserved so the serializer can
   *  include them back → validator rejects them → Save is blocked with a clear error. */
  _unknownCurrencies?: Record<string, unknown[]>;
};

function parseTopupPackages(jsonStr: string): TopupEditorState {
  const state: TopupEditorState = {} as TopupEditorState;
  for (const c of TOPUP_ALLOWED_CURRENCIES) {
    state[c] = [];
  }
  try {
    const parsed = JSON.parse(jsonStr);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return state;
    const unknownCurrencies: Record<string, unknown[]> = {};
    for (const [key, pkgs] of Object.entries(parsed as Record<string, unknown>)) {
      if (!(TOPUP_ALLOWED_CURRENCIES as readonly string[]).includes(key)) {
        // Unknown currency — preserve original data so the serializer can include it
        // back, allowing the validator to catch and block Save.
        unknownCurrencies[key] = Array.isArray(pkgs) ? pkgs : [pkgs];
        continue;
      }
      const c = key as TopupCurrency;
      if (Array.isArray(pkgs)) {
        state[c] = pkgs.map((p: unknown) => {
          // Guard against non-object elements (null, primitive, nested array).
          // Return a sentinel row so the serializer re-injects _unknownFields →
          // validator rejects them → Save blocked with the data-loss banner.
          if (p === null || typeof p !== 'object' || Array.isArray(p)) {
            return {
              amountMajor: '',
              label: '',
              description: '',
              _unknownFields: { _invalidPackageType: true },
            } as TopupPackageRow;
          }
          const pkg = p as Record<string, unknown>;
          const minorPerMajor = TOPUP_MINOR_PER_MAJOR[c];
          const am = pkg['amount_minor'];
          const majorVal = typeof am === 'number' && minorPerMajor > 0
            ? (am / minorPerMajor).toString()
            : '';
          // Detect unknown fields on the package object
          const unknownFields: Record<string, unknown> = {};
          for (const k of Object.keys(pkg)) {
            if (!KNOWN_PACKAGE_KEYS.has(k)) {
              unknownFields[k] = pkg[k];
            }
          }
          const row: TopupPackageRow = {
            amountMajor: majorVal,
            label: typeof pkg['label'] === 'string' ? pkg['label'] : '',
            description: typeof pkg['description'] === 'string' ? pkg['description'] : '',
          };
          if (Object.keys(unknownFields).length > 0) row._unknownFields = unknownFields;
          return row;
        });
      }
    }
    if (Object.keys(unknownCurrencies).length > 0) {
      state._unknownCurrencies = unknownCurrencies;
    }
  } catch {
    // ignore — return empty state
  }
  return state;
}

function serializeTopupPackages(state: TopupEditorState): string {
  const result: Record<string, unknown[]> = {};
  for (const c of TOPUP_ALLOWED_CURRENCIES) {
    const rows = state[c];
    if (rows.length === 0) continue;
    result[c] = rows.map(row => {
      const minorPerMajor = TOPUP_MINOR_PER_MAJOR[c];
      // Accept only digit-only strings to prevent parseFloat accepting '1e3',
      // '1000abc', ' 1000', '1,000' etc. as valid numbers.
      const majorNum = /^\d+$/.test(row.amountMajor) ? Number(row.amountMajor) : 0;
      const amount_minor = majorNum > 0 ? majorNum * minorPerMajor : 0;
      const pkg: Record<string, unknown> = { amount_minor, label: row.label };
      if (row.description.trim()) pkg['description'] = row.description.trim();
      // Re-inject unknown fields so the validator can reject them → Save blocked.
      if (row._unknownFields) Object.assign(pkg, row._unknownFields);
      return pkg;
    });
  }
  // Re-inject unknown currencies so the validator can reject them → Save blocked.
  if (state._unknownCurrencies) {
    for (const [k, v] of Object.entries(state._unknownCurrencies)) {
      result[k] = v;
    }
  }
  return JSON.stringify(result, null, 2);
}

function getTopupRowErrors(currency: TopupCurrency, rows: TopupPackageRow[]): Record<number, Record<string, string>> {
  const rowErrors: Record<number, Record<string, string>> = {};
  const seenAmounts = new Set<number>();

  rows.forEach((row, i) => {
    const errs: Record<string, string> = {};
    const minorPerMajor = TOPUP_MINOR_PER_MAJOR[currency];

    if (row.amountMajor === '' || row.amountMajor === undefined) {
      errs.amount = 'Amount is required';
    } else if (!/^\d+$/.test(row.amountMajor)) {
      // Reject scientific notation ('1e3'), trailing alpha ('1000abc'), commas,
      // spaces, minus signs, and decimals — all bypass the onKeyDown blocker via paste.
      errs.amount = 'Must be a valid whole number (digits only)';
    } else {
      const major = Number(row.amountMajor);
      const minor = major * minorPerMajor;
      if (major <= 0) {
        errs.amount = 'Must be greater than 0';
      } else if (!Number.isSafeInteger(minor)) {
        errs.amount = 'Amount is too large';
      } else if (seenAmounts.has(minor)) {
        errs.amount = 'Duplicate amount in this currency';
      } else {
        seenAmounts.add(minor);
      }
    }

    if (!row.label.trim()) {
      errs.label = 'Label is required';
    } else if (row.label.length > TOPUP_LABEL_MAX_LEN) {
      errs.label = `Label must not exceed ${TOPUP_LABEL_MAX_LEN} characters`;
    }

    if (row.description.trim() && row.description.length > TOPUP_DESCRIPTION_MAX_LEN) {
      errs.description = `Description must not exceed ${TOPUP_DESCRIPTION_MAX_LEN} characters`;
    }

    if (Object.keys(errs).length > 0) rowErrors[i] = errs;
  });

  return rowErrors;
}

function TopupPackagesEditor({
  value,
  changed,
  onChange,
}: {
  value: string;
  changed: boolean;
  onChange: (val: string) => void;
}) {
  const [localState, setLocalState] = useState<TopupEditorState>(() => parseTopupPackages(value));

  // Reparse when the value changes externally (e.g. after save + reload)
  const prevValue = useRef(value);
  if (prevValue.current !== value) {
    prevValue.current = value;
    const reparsed = parseTopupPackages(value);
    // Only reset if it actually differs from what we'd serialize
    if (serializeTopupPackages(reparsed) !== serializeTopupPackages(localState)) {
      setLocalState(reparsed);
    }
  }

  function update(newState: TopupEditorState) {
    setLocalState(newState);
    onChange(serializeTopupPackages(newState));
  }

  function addRow(currency: TopupCurrency) {
    const newState = { ...localState, [currency]: [...localState[currency], { amountMajor: '', label: '', description: '' }] };
    update(newState);
  }

  function removeRow(currency: TopupCurrency, idx: number) {
    const rows = localState[currency].filter((_, i) => i !== idx);
    update({ ...localState, [currency]: rows });
  }

  function updateRow(currency: TopupCurrency, idx: number, field: keyof TopupPackageRow, val: string) {
    const rows = localState[currency].map((r, i) => i === idx ? { ...r, [field]: val } : r);
    update({ ...localState, [currency]: rows });
  }

  const borderClass = changed ? 'border-brand bg-brand/5' : 'border-gray-200 bg-white';

  // Detect data-loss conditions so the UI can warn the admin before Save is blocked.
  const unknownCurrencyList = localState._unknownCurrencies
    ? Object.keys(localState._unknownCurrencies)
    : [];
  const hasUnknownPkgFields = TOPUP_ALLOWED_CURRENCIES.some(c =>
    localState[c].some(r => r._unknownFields && Object.keys(r._unknownFields).length > 0),
  );

  return (
    <div className={`rounded-lg border p-4 space-y-5 ${borderClass}`} data-testid="topup-packages-editor">
      {(unknownCurrencyList.length > 0 || hasUnknownPkgFields) && (
        <div className="flex gap-2 rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800" data-testid="data-loss-warning">
          <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0 text-amber-500" />
          <div className="space-y-0.5">
            <p className="font-medium">Stored data contains unsupported values — Save is blocked.</p>
            {unknownCurrencyList.length > 0 && (
              <p>Unknown currencies: <strong>{unknownCurrencyList.join(', ')}</strong>. Edit the raw JSON to remove them first.</p>
            )}
            {hasUnknownPkgFields && (
              <p>Some packages have unrecognised fields. Edit the raw JSON to remove them first.</p>
            )}
          </div>
        </div>
      )}
      {TOPUP_ALLOWED_CURRENCIES.map(currency => {
        const rows = localState[currency];
        const rowErrors = getTopupRowErrors(currency, rows);
        const symbol = TOPUP_CURRENCY_SYMBOLS[currency];
        const name = TOPUP_CURRENCY_NAMES[currency];

        return (
          <div key={currency} className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-gray-700">
                {name} ({symbol})
              </span>
              <button
                type="button"
                onClick={() => addRow(currency)}
                className="flex items-center gap-1 rounded-md bg-gray-100 px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-200"
                data-testid={`add-row-${currency}`}
              >
                <Plus className="h-3 w-3" />
                Add package
              </button>
            </div>

            {rows.length === 0 && (
              <p className="text-[11px] text-gray-400 italic">No packages — click "Add package" to create one.</p>
            )}

            {rows.length > TOPUP_MAX_PACKAGES_PER_CURRENCY && (
              <p className="text-[11px] text-red-500">
                Maximum {TOPUP_MAX_PACKAGES_PER_CURRENCY} packages per currency (currently {rows.length}).
              </p>
            )}

            {rows.map((row, idx) => {
              const errs = rowErrors[idx] || {};
              return (
                <div
                  key={idx}
                  className={`rounded border p-2 space-y-1.5 ${Object.keys(errs).length > 0 ? 'border-red-200 bg-red-50/30' : 'border-gray-100 bg-gray-50'}`}
                  data-testid={`package-row-${currency}-${idx}`}
                >
                  <div className="flex items-start gap-2">
                    {/* Amount (major units) */}
                    <div className="w-28 shrink-0">
                      <label className="block text-[10px] font-medium text-gray-500 mb-0.5">
                        Amount ({symbol})
                      </label>
                      <input
                        type="number"
                        min="1"
                        step="1"
                        value={row.amountMajor}
                        onChange={e => updateRow(currency, idx, 'amountMajor', e.target.value)}
                        onKeyDown={e => {
                          if (e.key === '.' || e.key === ',' || e.key === 'e' || e.key === 'E') {
                            e.preventDefault();
                          }
                        }}
                        placeholder="e.g. 1000"
                        className={`w-full rounded border px-2 py-1 text-sm outline-none focus:border-brand ${
                          errs.amount ? 'border-red-300 bg-red-50' : 'border-gray-200'
                        }`}
                        data-testid={`amount-input-${currency}-${idx}`}
                      />
                      {errs.amount && <p className="text-[10px] text-red-500 mt-0.5">{errs.amount}</p>}
                    </div>

                    {/* Label */}
                    <div className="flex-1 min-w-0">
                      <label className="block text-[10px] font-medium text-gray-500 mb-0.5">
                        Label
                      </label>
                      <input
                        type="text"
                        value={row.label}
                        onChange={e => updateRow(currency, idx, 'label', e.target.value)}
                        placeholder={`e.g. ${symbol}1,000 credit`}
                        className={`w-full rounded border px-2 py-1 text-sm outline-none focus:border-brand ${
                          errs.label ? 'border-red-300 bg-red-50' : 'border-gray-200'
                        }`}
                        data-testid={`label-input-${currency}-${idx}`}
                      />
                      {errs.label && <p className="text-[10px] text-red-500 mt-0.5">{errs.label}</p>}
                    </div>

                    {/* Description (optional) */}
                    <div className="flex-1 min-w-0">
                      <label className="block text-[10px] font-medium text-gray-500 mb-0.5">
                        Description <span className="text-gray-400">(optional)</span>
                      </label>
                      <input
                        type="text"
                        value={row.description}
                        onChange={e => updateRow(currency, idx, 'description', e.target.value)}
                        placeholder="Optional note"
                        className="w-full rounded border border-gray-200 px-2 py-1 text-sm outline-none focus:border-brand"
                        data-testid={`description-input-${currency}-${idx}`}
                      />
                    </div>

                    {/* Remove */}
                    <button
                      type="button"
                      onClick={() => removeRow(currency, idx)}
                      className="mt-5 rounded p-1 text-gray-300 hover:bg-red-50 hover:text-red-500 shrink-0"
                      title="Remove package"
                      data-testid={`remove-row-${currency}-${idx}`}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        );
      })}

      <p className="text-[10px] text-gray-400">
        Amounts are entered in major currency units (e.g. ₦1,000) and stored as minor units (kobo/cents × 100).
        Integer amounts only.
      </p>
    </div>
  );
}

// ── reply_fair_use editor ───────────────────────────────────────────────────
// Structured editor for the reply_fair_use commercial setting. The commercial
// release gate is open (M683 + M686 are merged on main), so the save path runs
// today via saveCommercialViaStepUp → POST /api/admin/platform-settings/commercial.
// private.reply_fair_use_problem — extended by M686 with per-country overrides
// (by_country) and null-as-"no limit" (r25 S11) — is the server-side contract
// this mirrors; the DB validator remains the final gate. A raw-JSON escape hatch
// sits alongside the structured editor for any valid object it does not cover.
const REPLY_FAIR_USE_MAX = 1_000_000;
const REPLY_FAIR_USE_TIERS: Array<{ key: 'free' | 'growth' | 'business'; label: string }> = [
  { key: 'free', label: 'Free (Starter)' },
  { key: 'growth', label: 'Pro' },
  { key: 'business', label: 'Premium' },
];
const REPLY_FAIR_USE_SCALARS: Array<{ key: string; label: string; help: string }> = [
  { key: 'trial_free_replies', label: 'Trial free replies', help: 'Counted replies for a Free-tier shop during its feature trial — one total for the whole trial, not per month.' },
  { key: 'reply_grace_per_month', label: 'Grace replies / month', help: 'Extra replies allowed per month when a shop\u2019s credit runs out mid-conversation (or for staff chat), after the normal charge fails.' },
  { key: 'payment_step_exempt_daily_cap', label: 'Payment-step exempt daily cap', help: 'Payment-step replies per customer, per day, that never count.' },
];
const REPLY_RATE_CATEGORIES = ['marketing', 'utility', 'authentication', 'service'] as const;
// Per-country overrides (M686 by_country) may set any subset of these limit fields. The
// payment-step exempt daily cap is NOT per-country (enforcement reads it only from the global
// settings), so it is absent here on purpose.
const REPLY_COUNTRY_SCALARS: Array<{ key: 'trial_free_replies' | 'reply_grace_per_month'; label: string }> = [
  { key: 'trial_free_replies', label: 'Trial free replies' },
  { key: 'reply_grace_per_month', label: 'Grace replies / month' },
];

function isReplyFairUseKey(key: string): boolean {
  return key === 'reply_fair_use';
}

// Strict UTC ISO-8601 timestamp with a real calendar date, e.g. 2027-02-01T00:00:00Z.
// Stricter than the server's ::timestamptz on purpose: counting_starts_at / soft_until
// decide a UTC-month boundary, so a zone-less or offset time (which the two sides can read
// differently) or a rolled-over date like 2026-02-30 must be rejected here, not silently
// accepted and then refused by the database with an opaque error.
export function replyFairUseTimestampOk(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/.exec(v);
  if (!m) return false;
  const [, y, mo, d, h, mi, s] = m;
  const dt = new Date(v);
  if (Number.isNaN(dt.getTime())) return false;
  return dt.getUTCFullYear() === +y && dt.getUTCMonth() + 1 === +mo && dt.getUTCDate() === +d
    && dt.getUTCHours() === +h && dt.getUTCMinutes() === +mi && dt.getUTCSeconds() === +s;
}

// Mirror of private.reply_fair_use_limits_problem (M686): the limit-bearing keys shared by the
// top level (required=true: monthly tiers and the three scalars must all be present) and each
// by_country entry (required=false: any subset). A monthly-tier value and a scalar value may each
// be a whole number 0..MAX or null ("no limit", r25 S11).
function replyFairUseLimitsProblem(p: Record<string, unknown>, required: boolean): string | null {
  const whole = (v: unknown, name: string, orNull: boolean): string | null => {
    if (v === null) return null; // null = "no limit"
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v !== Math.floor(v) || v > REPLY_FAIR_USE_MAX) {
      return `${name} must be a whole number from 0 to ${REPLY_FAIR_USE_MAX}${orNull ? ' or null' : ''}`;
    }
    return null;
  };
  if (required || 'monthly_free_replies_by_tier' in p) {
    const tiers = p.monthly_free_replies_by_tier;
    if (typeof tiers !== 'object' || tiers === null || Array.isArray(tiers)
        || JSON.stringify(Object.keys(tiers as object).sort()) !== JSON.stringify(['business', 'free', 'growth'])) {
      return 'monthly_free_replies_by_tier must have exactly free, growth and business';
    }
    for (const t of REPLY_FAIR_USE_TIERS) {
      const e = whole((tiers as Record<string, unknown>)[t.key], t.key, true);
      if (e) return e;
    }
  }
  for (const sk of ['trial_free_replies', 'reply_grace_per_month', 'payment_step_exempt_daily_cap']) {
    if (required && !(sk in p)) return `${sk} must be a whole number from 0 to ${REPLY_FAIR_USE_MAX}`;
    if (sk in p) {
      const e = whole(p[sk], sk, false);
      if (e) return e;
    }
  }
  return null;
}

// Mirror of private.reply_fair_use_problem (M598 + M686). Returns the first problem, or null.
export function replyFairUseProblem(obj: unknown): string | null {
  if (obj === null || obj === undefined) return 'missing';
  if (typeof obj !== 'object' || Array.isArray(obj)) return 'reply_fair_use must be an object';
  const p = obj as Record<string, unknown>;
  const allowed = new Set(['monthly_free_replies_by_tier', 'trial_free_replies', 'reply_grace_per_month',
    'payment_step_exempt_daily_cap', 'soft_until', 'counting_starts_at', 'meta_cost_usd_rates', 'by_country']);
  for (const k of Object.keys(p)) if (!allowed.has(k)) return `unknown key "${k}"`;

  const limits = replyFairUseLimitsProblem(p, true);
  if (limits) return limits;

  if (!replyFairUseTimestampOk(p.soft_until)) return 'soft_until must be UTC ISO like 2027-02-01T00:00:00Z, or empty';
  if (!replyFairUseTimestampOk(p.counting_starts_at)) return 'counting_starts_at must be UTC ISO like 2027-02-01T00:00:00Z, or empty';

  if ('meta_cost_usd_rates' in p) {
    const rates = p.meta_cost_usd_rates;
    if (typeof rates !== 'object' || rates === null || Array.isArray(rates)) return 'meta_cost_usd_rates must be an object';
    for (const [cc, cats] of Object.entries(rates as Record<string, unknown>)) {
      if (!/^[A-Z]{2}$/.test(cc)) return `meta_cost_usd_rates: invalid country "${cc}"`;
      if (typeof cats !== 'object' || cats === null || Array.isArray(cats)) return `meta_cost_usd_rates[${cc}] must be an object`;
      for (const [cat, val] of Object.entries(cats as Record<string, unknown>)) {
        if (!(REPLY_RATE_CATEGORIES as readonly string[]).includes(cat)) return `meta_cost_usd_rates[${cc}]: unknown category "${cat}"`;
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return `meta_cost_usd_rates[${cc}][${cat}] must be a number of 0 or more`;
      }
    }
  }

  // Per-country overrides (M686): each country (^[A-Z]{2}$) sets any subset of the limit keys.
  if ('by_country' in p) {
    const bc = p.by_country;
    if (typeof bc !== 'object' || bc === null || Array.isArray(bc)) return 'by_country must be an object';
    for (const [cc, entry] of Object.entries(bc as Record<string, unknown>)) {
      if (!/^[A-Z]{2}$/.test(cc)) return `by_country: invalid country "${cc}"`;
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return `by_country[${cc}] must be an object`;
      for (const k of Object.keys(entry as object)) {
        if (!['monthly_free_replies_by_tier', 'trial_free_replies', 'reply_grace_per_month'].includes(k)) {
          return `by_country[${cc}]: unknown key "${k}"`;
        }
      }
      const prob = replyFairUseLimitsProblem(entry as Record<string, unknown>, false);
      if (prob) return `by_country[${cc}]: ${prob}`;
    }
  }
  return null;
}

export function hasReplyFairUseErrors(jsonStr: string): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(jsonStr); } catch { return true; }
  return replyFairUseProblem(parsed) !== null;
}

interface ReplyRateRow { country: string; marketing: string; utility: string; authentication: string; service: string }
// A limit cell: '' = unfilled, null = explicit "no limit" (r25 S11), otherwise a numeric string.
type LimitVal = string | null;
interface ReplyTierVals { free: LimitVal; growth: LimitVal; business: LimitVal }
// A per-country override (M686 by_country[cc]). Any subset of the limit keys may be set; an unset
// field ('' and not "No limit") is omitted, so that country falls back to the global setting.
interface ReplyCountryRow { country: string; tiers: ReplyTierVals; trial_free_replies: LimitVal; reply_grace_per_month: LimitVal }
interface ReplyFairUseDraft {
  tiers: ReplyTierVals;
  trial_free_replies: LimitVal;
  reply_grace_per_month: LimitVal;
  payment_step_exempt_daily_cap: LimitVal;
  soft_until: string;
  counting_starts_at: string;
  rates: ReplyRateRow[];
  byCountry?: ReplyCountryRow[];
}

// Draft-level problems that the serialized object cannot represent on its own:
// a rate row with values but no country (serialize would drop it silently) and two
// rows for the same country (serialize would collapse them, last wins). Returns a
// friendly message for the editor banner, or null. Used both to show the error and,
// via a sentinel key in serialize, to block Save.
function rateRowsProblem(rows: ReplyRateRow[]): string | null {
  const seen = new Set<string>();
  for (const r of rows) {
    const cc = r.country.trim().toUpperCase();
    const hasRate = (['marketing', 'utility', 'authentication', 'service'] as const).some(c => r[c].trim() !== '');
    if (cc === '') { if (hasRate) return 'A cost-rate row has values but no country code.'; continue; }
    if (!/^[A-Z]{2}$/.test(cc)) return `Country "${r.country.trim()}" must be a 2-letter code.`;
    if (seen.has(cc)) return `Country ${cc} appears more than once.`;
    seen.add(cc);
  }
  return null;
}

// A per-country override row carries any value when any limit field is set ('' means "leave to the
// global setting", so a wholly-empty row with no country is ignored). Like orphan rate rows, a row
// with values but no/invalid/duplicate country code blocks Save via a serialize sentinel.
function countryRowHasValue(r: ReplyCountryRow): boolean {
  return (['free', 'growth', 'business'] as const).some(k => r.tiers[k] !== '')
    || r.trial_free_replies !== '' || r.reply_grace_per_month !== '';
}
function countryRowsProblem(rows: ReplyCountryRow[]): string | null {
  const seen = new Set<string>();
  for (const r of rows) {
    const cc = r.country.trim().toUpperCase();
    if (cc === '') { if (countryRowHasValue(r)) return 'A per-country override has values but no country code.'; continue; }
    if (!/^[A-Z]{2}$/.test(cc)) return `Country "${r.country.trim()}" must be a 2-letter code.`;
    if (seen.has(cc)) return `Country ${cc} appears more than once.`;
    seen.add(cc);
  }
  return null;
}

function numStr(v: unknown): string { return typeof v === 'number' ? String(v) : ''; }
// A stored limit value → draft cell: null stays null ("no limit"), a number becomes its string, an
// existing string is kept verbatim (used when restoring carried in-progress rows), anything else
// (a missing key) becomes '' (unfilled). This is what lets null round-trip unchanged.
function limitCell(v: unknown): LimitVal {
  if (v === null) return null;
  if (typeof v === 'string') return v;
  return typeof v === 'number' ? String(v) : '';
}
function parseTierVals(t: unknown): ReplyTierVals {
  const o = (t && typeof t === 'object' && !Array.isArray(t)) ? t as Record<string, unknown> : {};
  return { free: limitCell(o.free), growth: limitCell(o.growth), business: limitCell(o.business) };
}

export function parseReplyFairUse(value: string): ReplyFairUseDraft {
  let o: Record<string, unknown> = {};
  try { const p = JSON.parse(value); if (p && typeof p === 'object' && !Array.isArray(p)) o = p as Record<string, unknown>; } catch { /* start blank */ }
  const ratesObj = (o.meta_cost_usd_rates && typeof o.meta_cost_usd_rates === 'object' && !Array.isArray(o.meta_cost_usd_rates))
    ? o.meta_cost_usd_rates as Record<string, Record<string, unknown>> : {};
  // In-progress rows that serialize could not represent were carried in __rfu_rows__ /
  // __rfu_countries__; restore them verbatim so a remount keeps the row the admin was editing.
  const savedRows = Array.isArray(o.__rfu_rows__) ? o.__rfu_rows__ as Array<Record<string, unknown>> : null;
  const cell = (v: unknown): string => typeof v === 'string' ? v : numStr(v);
  const rates: ReplyRateRow[] = savedRows
    ? savedRows.map(r => ({
        country: typeof (r || {}).country === 'string' ? (r as Record<string, unknown>).country as string : '',
        marketing: cell((r || {}).marketing),
        utility: cell((r || {}).utility),
        authentication: cell((r || {}).authentication),
        service: cell((r || {}).service),
      }))
    : Object.entries(ratesObj).map(([country, cats]) => ({
        country,
        marketing: numStr((cats || {}).marketing),
        utility: numStr((cats || {}).utility),
        authentication: numStr((cats || {}).authentication),
        service: numStr((cats || {}).service),
      }));

  const bcObj = (o.by_country && typeof o.by_country === 'object' && !Array.isArray(o.by_country))
    ? o.by_country as Record<string, Record<string, unknown>> : {};
  const savedCountries = Array.isArray(o.__rfu_countries__) ? o.__rfu_countries__ as Array<Record<string, unknown>> : null;
  const byCountry: ReplyCountryRow[] = savedCountries
    ? savedCountries.map(r => ({
        country: typeof (r || {}).country === 'string' ? (r as Record<string, unknown>).country as string : '',
        tiers: parseTierVals((r || {}).tiers),
        trial_free_replies: limitCell((r || {}).trial_free_replies),
        reply_grace_per_month: limitCell((r || {}).reply_grace_per_month),
      }))
    : Object.entries(bcObj).map(([country, entry]) => ({
        country,
        tiers: parseTierVals((entry || {}).monthly_free_replies_by_tier),
        trial_free_replies: limitCell((entry || {}).trial_free_replies),
        reply_grace_per_month: limitCell((entry || {}).reply_grace_per_month),
      }));

  return {
    tiers: parseTierVals(o.monthly_free_replies_by_tier),
    trial_free_replies: limitCell(o.trial_free_replies),
    reply_grace_per_month: limitCell(o.reply_grace_per_month),
    payment_step_exempt_daily_cap: limitCell(o.payment_step_exempt_daily_cap),
    soft_until: typeof o.soft_until === 'string' ? o.soft_until : '',
    counting_starts_at: typeof o.counting_starts_at === 'string' ? o.counting_starts_at : '',
    rates,
    byCountry,
  };
}

export function serializeReplyFairUse(d: ReplyFairUseDraft): string {
  // Rate cells are decimals >= 0; an empty cell is dropped. (Used only for meta_cost_usd_rates.)
  const num = (s: string): number | null => { const t = s.trim(); if (t === '') return null; const n = Number(t); return Number.isNaN(n) ? null : n; };
  // A limit cell → JSON: null = "no limit" (emit JSON null), '' = unfilled (omit the key so the
  // mirror/DB validator flags a missing required value — never a silent 0), else the number.
  const lim = (v: LimitVal): number | null | undefined => {
    if (v === null) return null;
    const t = v.trim();
    if (t === '') return undefined;
    const n = Number(t);
    return Number.isNaN(n) ? undefined : n;
  };
  const tierObj = (t: ReplyTierVals): Record<string, number | null> => {
    const o: Record<string, number | null> = {};
    for (const k of ['free', 'growth', 'business'] as const) { const x = lim(t[k]); if (x !== undefined) o[k] = x; }
    return o;
  };
  const obj: Record<string, unknown> = {
    monthly_free_replies_by_tier: tierObj(d.tiers),
    soft_until: d.soft_until.trim() === '' ? null : d.soft_until.trim(),
    counting_starts_at: d.counting_starts_at.trim() === '' ? null : d.counting_starts_at.trim(),
  };
  // Scalars: omit an unfilled one (the mirror then flags the missing required key), emit null / number.
  for (const sk of ['trial_free_replies', 'reply_grace_per_month', 'payment_step_exempt_daily_cap'] as const) {
    const x = lim(d[sk]); if (x !== undefined) obj[sk] = x;
  }
  // A row with a country or any rate value is "real"; a wholly blank row is ignored.
  const rateRows = d.rates.filter(r => r.country.trim() !== '' || REPLY_RATE_CATEGORIES.some(c => r[c].trim() !== ''));
  if (rateRowsProblem(rateRows)) {
    // Orphan or duplicate rows can't be represented faithfully; emit an unknown key so
    // the mirror validator (and the parent Save guard) reject the save. The editor banner
    // shows the friendly rateRowsProblem message. This sentinel never reaches the DB.
    // Carry the raw rows too, so a remount (parseReplyFairUse(value)) restores the
    // in-progress rows instead of dropping them; parse ignores these keys for a clean save.
    obj.__rfu_rows_invalid__ = true;
    obj.__rfu_rows__ = rateRows;
  } else if (rateRows.length > 0) {
    const m: Record<string, Record<string, number>> = {};
    for (const r of rateRows) {
      const cc = r.country.trim().toUpperCase();
      const cats: Record<string, number> = {};
      for (const cat of REPLY_RATE_CATEGORIES) {
        const n = num(r[cat]);
        if (n !== null) cats[cat] = n;
      }
      m[cc] = cats;
    }
    obj.meta_cost_usd_rates = m;
  }

  // Per-country overrides (M686). A real row has a country code or any override value; a blank row
  // is ignored. An orphan/invalid/duplicate row is carried verbatim under a sentinel so a remount
  // keeps it and the mirror blocks Save (the sentinel never reaches the DB) — same as rate rows.
  const countryRows = (d.byCountry ?? []).filter(r => r.country.trim() !== '' || countryRowHasValue(r));
  if (countryRowsProblem(countryRows)) {
    obj.__rfu_country_invalid__ = true;
    obj.__rfu_countries__ = countryRows;
  } else if (countryRows.length > 0) {
    const bc: Record<string, Record<string, unknown>> = {};
    for (const r of countryRows) {
      const cc = r.country.trim().toUpperCase();
      const entry: Record<string, unknown> = {};
      const t = tierObj(r.tiers);
      if (Object.keys(t).length > 0) entry.monthly_free_replies_by_tier = t;
      const tr = lim(r.trial_free_replies); if (tr !== undefined) entry.trial_free_replies = tr;
      const gr = lim(r.reply_grace_per_month); if (gr !== undefined) entry.reply_grace_per_month = gr;
      bc[cc] = entry;
    }
    obj.by_country = bc;
  }
  return JSON.stringify(obj);
}

// Build an ISO timestamp for midnight UTC on the 1st of next month, so the admin
// can set counting_starts_at to a safe UTC-month boundary in one click.
function nextUtcMonthStartIso(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0)).toISOString();
}

function ReplyFairUseEditor({
  value,
  changed,
  onChange,
}: {
  value: string;
  changed: boolean;
  onChange: (val: string) => void;
}) {
  const [draft, setDraft] = useState<ReplyFairUseDraft>(() => parseReplyFairUse(value));
  // Raw-JSON escape hatch alongside the structured editor, for any valid M686 object the
  // structured UI does not cover. The parent Save guard runs hasReplyFairUseErrors on the raw
  // string either way, and the DB validator remains the final gate.
  const [jsonMode, setJsonMode] = useState(false);

  // Reparse only on a genuinely external value change (a parent reset), never when
  // value came back from our own onChange. serializeReplyFairUse is lossy for an
  // in-progress or invalid rate/country row (it drops the row into a sentinel), so reparsing
  // our own emit would wipe the row the user is typing; lastEmitted guards against that.
  const lastEmitted = useRef(value);
  const prevValue = useRef(value);
  if (prevValue.current !== value) {
    prevValue.current = value;
    if (value !== lastEmitted.current) {
      lastEmitted.current = value;
      const reparsed = parseReplyFairUse(value);
      if (serializeReplyFairUse(reparsed) !== serializeReplyFairUse(draft)) setDraft(reparsed);
    }
  }

  function update(next: ReplyFairUseDraft) {
    const serialized = serializeReplyFairUse(next);
    lastEmitted.current = serialized;
    setDraft(next);
    onChange(serialized);
  }

  const borderClass = changed ? 'border-brand bg-brand/5' : 'border-gray-200 bg-white';
  // Friendly rate-row / country-row problems first; otherwise the field-level mirror of the SQL contract.
  const problem = rateRowsProblem(draft.rates)
    ?? countryRowsProblem(draft.byCountry ?? [])
    ?? replyFairUseProblem((() => { try { return JSON.parse(serializeReplyFairUse(draft)); } catch { return null; } })());
  const noCountingGuard = draft.counting_starts_at.trim() === '' && draft.soft_until.trim() === '';
  const rateRowError = (idx: number): boolean => {
    const r = draft.rates[idx];
    const cc = r.country.trim().toUpperCase();
    const hasRate = REPLY_RATE_CATEGORIES.some(c => r[c].trim() !== '');
    if (cc === '') return hasRate;
    if (!/^[A-Z]{2}$/.test(cc)) return true;
    return draft.rates.slice(0, idx).some(o => o.country.trim().toUpperCase() === cc);
  };
  const countryRows = draft.byCountry ?? [];
  const countryRowError = (idx: number): boolean => {
    const r = countryRows[idx];
    const cc = r.country.trim().toUpperCase();
    if (cc === '') return countryRowHasValue(r);
    if (!/^[A-Z]{2}$/.test(cc)) return true;
    return countryRows.slice(0, idx).some(o => o.country.trim().toUpperCase() === cc);
  };

  // A reply-limit field: a whole-number input plus a "No limit" (null) toggle. Blank = unfilled
  // (blocks a required field); "No limit" = null (r25 S11). Disabling the input while No limit is on
  // keeps the two states distinct.
  const limitField = (val: LimitVal, onSet: (v: LimitVal) => void, testid: string) => {
    const noLimit = val === null;
    return (
      <div className="flex items-center gap-1.5">
        <input
          type="number" min="0" step="1" value={val ?? ''} disabled={noLimit}
          placeholder={noLimit ? 'No limit' : ''}
          onChange={e => onSet(e.target.value)}
          onKeyDown={e => { if (e.key === '.' || e.key === ',' || e.key === 'e' || e.key === 'E' || e.key === '-') e.preventDefault(); }}
          className={`w-full rounded border border-gray-200 px-2 py-1 text-sm outline-none focus:border-brand ${noLimit ? 'bg-gray-50 text-gray-400' : ''}`}
          data-testid={testid}
        />
        <label className="flex shrink-0 items-center gap-0.5 text-[10px] text-gray-500 whitespace-nowrap" title="No limit (null): unlimited free replies for this field">
          <input type="checkbox" checked={noLimit} onChange={e => onSet(e.target.checked ? null : '')} data-testid={`${testid}-nolimit`} />
          No&nbsp;limit
        </label>
      </div>
    );
  };

  if (jsonMode) {
    const jsonProblem = (() => { try { return replyFairUseProblem(JSON.parse(value)); } catch { return 'Invalid JSON'; } })();
    const lines = value.split('\n').length;
    return (
      <div className={`rounded-lg border p-4 space-y-3 ${borderClass}`} data-testid="reply-fair-use-editor">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-gray-700">Raw JSON</span>
          <button type="button" data-testid="rfu-mode-toggle"
            onClick={() => { setDraft(parseReplyFairUse(value)); lastEmitted.current = value; prevValue.current = value; setJsonMode(false); }}
            className="rounded-md bg-gray-100 px-2 py-1 text-[11px] font-medium text-gray-600 hover:bg-gray-200">
            Structured editor
          </button>
        </div>
        {jsonProblem && (
          <div className="flex gap-2 rounded border border-red-200 bg-red-50 p-2 text-xs text-red-700" data-testid="reply-fair-use-error">
            <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0 text-red-500" />
            <p>{jsonProblem}</p>
          </div>
        )}
        <textarea
          value={value}
          onChange={e => { lastEmitted.current = e.target.value; onChange(e.target.value); }}
          rows={Math.min(Math.max(6, lines), 20)}
          data-testid="rfu-json-editor"
          className="w-full rounded-lg border border-gray-200 px-3 py-2 font-mono text-xs outline-none focus:border-brand"
        />
        <p className="text-[10px] text-gray-400">Must satisfy private.reply_fair_use_problem (M686). The database validator is the final gate.</p>
      </div>
    );
  }

  return (
    <div className={`rounded-lg border p-4 space-y-5 ${borderClass}`} data-testid="reply-fair-use-editor">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-gray-700">Fair-use reply limits</span>
        <button type="button" data-testid="rfu-mode-toggle"
          onClick={() => setJsonMode(true)}
          className="rounded-md bg-gray-100 px-2 py-1 text-[11px] font-medium text-gray-600 hover:bg-gray-200">
          Edit raw JSON
        </button>
      </div>
      {problem && (
        <div className="flex gap-2 rounded border border-red-200 bg-red-50 p-2 text-xs text-red-700" data-testid="reply-fair-use-error">
          <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0 text-red-500" />
          <p>{problem}</p>
        </div>
      )}

      <div className="space-y-2">
        <span className="text-xs font-semibold text-gray-700">Monthly free replies by plan</span>
        <div className="grid grid-cols-3 gap-2">
          {REPLY_FAIR_USE_TIERS.map(t => (
            <div key={t.key}>
              <label className="block text-[10px] font-medium text-gray-500 mb-0.5">{t.label}</label>
              {limitField(draft.tiers[t.key], v => update({ ...draft, tiers: { ...draft.tiers, [t.key]: v } }), `rfu-tier-${t.key}`)}
            </div>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2">
        {REPLY_FAIR_USE_SCALARS.map(s => (
          <div key={s.key}>
            <label className="block text-[10px] font-medium text-gray-500 mb-0.5" title={s.help}>{s.label}</label>
            {limitField(draft[s.key as 'trial_free_replies' | 'reply_grace_per_month' | 'payment_step_exempt_daily_cap'], v => update({ ...draft, [s.key]: v }), `rfu-${s.key}`)}
            <p className="mt-0.5 text-[10px] text-gray-400">{s.help}</p>
          </div>
        ))}
      </div>

      <div className="space-y-2">
        {([
          { key: 'counting_starts_at', label: 'Counting starts at', help: 'When counted replies begin. Set to the start of a UTC month so no shop begins over the limit.' },
          { key: 'soft_until', label: 'Soft until (warn-only)', help: 'Until this moment, over-limit replies warn but are not charged. Leave empty for no soft window.' },
        ] as const).map(f => (
          <div key={f.key}>
            <label className="block text-[10px] font-medium text-gray-500 mb-0.5">{f.label} <span className="text-gray-400">(optional)</span></label>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={draft[f.key]}
                onChange={e => update({ ...draft, [f.key]: e.target.value })}
                placeholder="YYYY-MM-DDT00:00:00Z (UTC)"
                className="flex-1 rounded border border-gray-200 px-2 py-1 text-sm outline-none focus:border-brand font-mono"
                data-testid={`rfu-${f.key}`}
              />
              <button type="button" onClick={() => update({ ...draft, [f.key]: nextUtcMonthStartIso() })}
                className="shrink-0 rounded-md bg-gray-100 px-2 py-1 text-[11px] font-medium text-gray-600 hover:bg-gray-200">
                Next UTC month
              </button>
              {draft[f.key] !== '' && (
                <button type="button" onClick={() => update({ ...draft, [f.key]: '' })}
                  className="shrink-0 rounded p-1 text-gray-300 hover:bg-red-50 hover:text-red-500" title="Clear">
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <p className="mt-0.5 text-[10px] text-gray-400">{f.help}</p>
          </div>
        ))}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-gray-700">Meta cost (USD) per message, by country <span className="font-normal text-gray-400">(optional)</span></span>
          <button type="button" onClick={() => update({ ...draft, rates: [...draft.rates, { country: '', marketing: '', utility: '', authentication: '', service: '' }] })}
            className="flex items-center gap-1 rounded-md bg-gray-100 px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-200" data-testid="rfu-add-rate">
            <Plus className="h-3 w-3" /> Add country
          </button>
        </div>
        {draft.rates.length === 0 && <p className="text-[11px] text-gray-400 italic">No per-country rates. Optional record of Meta&rsquo;s USD cost per message, by country.</p>}
        {draft.rates.map((row, idx) => (
          <div key={idx} className={`rounded border p-2 ${rateRowError(idx) ? 'border-red-300 bg-red-50' : 'border-gray-100 bg-gray-50'}`} data-testid={`rfu-rate-${idx}`}>
            <div className="flex items-start gap-2">
              <div className="w-16 shrink-0">
                <label className="block text-[10px] font-medium text-gray-500 mb-0.5">Country</label>
                <input type="text" maxLength={2} value={row.country}
                  onChange={e => { const rates = draft.rates.map((r, i) => i === idx ? { ...r, country: e.target.value.toUpperCase() } : r); update({ ...draft, rates }); }}
                  placeholder="NG" className="w-full rounded border border-gray-200 px-2 py-1 text-sm uppercase outline-none focus:border-brand" />
              </div>
              {REPLY_RATE_CATEGORIES.map(cat => (
                <div key={cat} className="flex-1 min-w-0">
                  <label className="block text-[10px] font-medium text-gray-500 mb-0.5 capitalize">{cat}</label>
                  <input type="number" min="0" step="0.0001" value={row[cat]}
                    onChange={e => { const rates = draft.rates.map((r, i) => i === idx ? { ...r, [cat]: e.target.value } : r); update({ ...draft, rates }); }}
                    className="w-full rounded border border-gray-200 px-2 py-1 text-sm outline-none focus:border-brand" />
                </div>
              ))}
              <button type="button" onClick={() => update({ ...draft, rates: draft.rates.filter((_, i) => i !== idx) })}
                className="mt-5 shrink-0 rounded p-1 text-gray-300 hover:bg-red-50 hover:text-red-500" title="Remove country">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-gray-700">Per-country limit overrides <span className="font-normal text-gray-400">(optional)</span></span>
          <button type="button" data-testid="rfu-add-country"
            onClick={() => update({ ...draft, byCountry: [...countryRows, { country: '', tiers: { free: '', growth: '', business: '' }, trial_free_replies: '', reply_grace_per_month: '' }] })}
            className="flex items-center gap-1 rounded-md bg-gray-100 px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-200">
            <Plus className="h-3 w-3" /> Add country
          </button>
        </div>
        {countryRows.length === 0 && <p className="text-[11px] text-gray-400 italic">No per-country overrides. Each country uses the global limits above until one is set (e.g. by_country.NG for the Nigeria pricing model). A blank field keeps the global value; &ldquo;No&nbsp;limit&rdquo; makes it unlimited.</p>}
        {countryRows.map((row, idx) => {
          const setRow = (patch: Partial<ReplyCountryRow>) => update({ ...draft, byCountry: countryRows.map((r, i) => i === idx ? { ...r, ...patch } : r) });
          return (
            <div key={idx} className={`rounded border p-2 space-y-2 ${countryRowError(idx) ? 'border-red-300 bg-red-50' : 'border-gray-100 bg-gray-50'}`} data-testid={`rfu-country-${idx}`}>
              <div className="flex items-center gap-2">
                <div className="w-16 shrink-0">
                  <label className="block text-[10px] font-medium text-gray-500 mb-0.5">Country</label>
                  <input type="text" maxLength={2} value={row.country} aria-label="Country code"
                    onChange={e => setRow({ country: e.target.value.toUpperCase() })}
                    placeholder="NG" className="w-full rounded border border-gray-200 px-2 py-1 text-sm uppercase outline-none focus:border-brand" />
                </div>
                <span className="text-[10px] text-gray-400 self-end pb-1.5">A blank field falls back to the global limit for this country.</span>
                <button type="button" onClick={() => update({ ...draft, byCountry: countryRows.filter((_, i) => i !== idx) })}
                  className="ml-auto mt-4 shrink-0 rounded p-1 text-gray-300 hover:bg-red-50 hover:text-red-500" title="Remove country override">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div>
                <label className="block text-[10px] font-medium text-gray-500 mb-0.5">Monthly free replies by plan (all three, or none)</label>
                <div className="grid grid-cols-3 gap-2">
                  {REPLY_FAIR_USE_TIERS.map(t => (
                    <div key={t.key}>
                      <label className="block text-[9px] text-gray-400 mb-0.5">{t.label}</label>
                      {limitField(row.tiers[t.key], v => setRow({ tiers: { ...row.tiers, [t.key]: v } }), `rfu-country-${idx}-tier-${t.key}`)}
                    </div>
                  ))}
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {REPLY_COUNTRY_SCALARS.map(s => (
                  <div key={s.key}>
                    <label className="block text-[9px] text-gray-400 mb-0.5">{s.label}</label>
                    {limitField(row[s.key], v => setRow({ [s.key]: v }), `rfu-country-${idx}-${s.key}`)}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>

      {noCountingGuard && (
        <div className="flex gap-2 rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800" data-testid="reply-fair-use-counting-warning">
          <AlertCircle className="h-3.5 w-3.5 mt-0.5 shrink-0 text-amber-500" />
          <p>No counting start or soft-until set — shops are counted from now, so some may begin over the limit mid-month. Set the counting start to the next UTC month, or a soft-until past month end.</p>
        </div>
      )}

      <p className="text-[10px] text-gray-400">
        Reply counts are whole numbers (0–{REPLY_FAIR_USE_MAX.toLocaleString()}) or &ldquo;No&nbsp;limit&rdquo; (unlimited).
        Replies are already counted wherever messaging is live; the first save must set a counting start at a UTC-month
        boundary (or a soft-until past month end) so no shop begins over the limit.
      </p>
    </div>
  );
}

const TIER_LIMIT_FIELDS = ['maxBookings', 'maxBroadcasts', 'maxRecipients'];
const UNLIMITED_LIMIT = 999999999;

function storedTierLimit(stored: unknown, tier: string, field: string): unknown {
  const tierVal = stored && typeof stored === 'object' ? (stored as Record<string, unknown>)[tier] : undefined;
  return tierVal && typeof tierVal === 'object' ? (tierVal as Record<string, unknown>)[field] : undefined;
}

/** Unlimited or a positive whole number. 0 is accepted only where it is already the stored policy (e.g. Starter broadcasts). */
function isValidTierLimit(value: unknown, storedVal: unknown): boolean {
  if (value === UNLIMITED_LIMIT) return true;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return true;
  return value === 0 && storedVal === 0;
}

export function hasTierLimitErrors(key: string, raw: string, stored: unknown): boolean {
  if (!['pricing_tiers', 'broadcast_limits'].includes(key)) return false;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return true; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
  return Object.entries(parsed as Record<string, unknown>).some(([tier, tierVal]) =>
    !!tierVal && typeof tierVal === 'object' && TIER_LIMIT_FIELDS.some(field =>
      field in tierVal && !isValidTierLimit((tierVal as Record<string, unknown>)[field], storedTierLimit(stored, tier, field))));
}

function storedFlatNumber(stored: unknown, field: string): number | undefined {
  const value = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as Record<string, unknown>)[field] : undefined;
  return typeof value === 'number' ? value : undefined;
}

/** A flat field stored as a number must stay a number; conversation limits also follow the plan-limit rule. */
function isValidFlatNumber(key: string, value: unknown, storedVal: unknown): boolean {
  if (key === 'conversation_limits') return isValidTierLimit(value, storedVal);
  return typeof value === 'number' && Number.isFinite(value);
}

export function hasFlatNumberErrors(key: string, raw: string, stored: unknown): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return false; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  return Object.entries(parsed as Record<string, unknown>).some(([field, value]) => {
    const storedVal = storedFlatNumber(stored, field);
    return storedVal !== undefined && !isValidFlatNumber(key, value, storedVal);
  });
}

/** Render a friendly editor based on the setting's value type */
export function renderSettingEditor(
  setting: PlatformSetting,
  currentVal: string,
  changed: boolean,
  onChange: (val: string) => void,
) {
  const borderClass = changed ? 'border-brand bg-brand/5' : 'border-gray-200 bg-gray-50';

  if (setting.key === 'site_announcement') return <a href="/site-announcement" className="text-brand underline">Edit announcement and preview</a>;
  if (['directory_featured', 'directory_hidden'].includes(setting.key)) {
    try { const ids = JSON.parse(currentVal); if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) return <DirectoryBusinessEditor value={ids} onChange={ids => onChange(JSON.stringify(ids))} />; } catch { /* Retain advanced fallback for invalid data. */ }
  }

  // Topup packages editor (messaging_topup_packages)
  if (isTopupPackagesKey(setting.key)) {
    return (
      <TopupPackagesEditor
        value={currentVal}
        changed={changed}
        onChange={onChange}
      />
    );
  }

  // reply_fair_use editor (structured, replaces raw-JSON fallback)
  if (isReplyFairUseKey(setting.key)) {
    return (
      <ReplyFairUseEditor
        value={currentVal}
        changed={changed}
        onChange={onChange}
      />
    );
  }

  // Quiet-shop pause editor (starter_dormancy): on/off and months per country
  if (isStarterDormancyKey(setting.key)) {
    return <StarterDormancyEditor value={currentVal} changed={changed} onChange={onChange} />;
  }

  // Country-amount editor (minimum_bank_transfer, minimum_payout)
  if (isCountryAmountKey(setting.key)) {
    const parsed = (() => { try { return JSON.parse(currentVal); } catch { return {}; } })();
    return (
      <CountryAmountEditor
        settingKey={setting.key}
        value={typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}}
        changed={changed}
        onChange={onChange}
      />
    );
  }

  // Boolean toggle (maintenance_mode, etc.)
  if (setting.value === true || setting.value === false) {
    const isOn = currentVal === 'true';
    return (
      <button
        onClick={() => onChange(isOn ? 'false' : 'true')}
        className={`relative h-7 w-14 rounded-full transition ${isOn ? 'bg-brand' : 'bg-gray-300'}`}
      >
        <div className="absolute top-0.5 h-6 w-6 rounded-full bg-white shadow-md transition-all" style={{ left: isOn ? '30px' : '2px' }} />
        <span className="sr-only">{isOn ? 'Enabled' : 'Disabled'}</span>
      </button>
    );
  }

  // Simple string or number
  if (typeof setting.value !== 'object' || setting.value === null) {
    return (
      <input
        type={typeof setting.value === 'number' ? 'number' : 'text'}
        value={currentVal}
        onChange={e => onChange(e.target.value)}
        className={`w-full rounded-lg border px-3 py-2 text-sm outline-none transition ${borderClass} focus:border-brand`}
      />
    );
  }

  // Flat key-value object (e.g., contact_emails: { dpo: "email", support: "email" })
  const parsed = (() => { try { return JSON.parse(currentVal); } catch { return null; } })();
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed as Record<string, unknown>);
    // A cleared number field is held as null (never 0) until a valid number is typed.
    const isNumberField = (k: string, v: unknown) => typeof v === 'number' || (v === null && storedFlatNumber(setting.value, k) !== undefined);
    const isFlat = entries.every(([k, v]) => typeof v === 'string' || typeof v === 'boolean' || isNumberField(k, v));

    if (isFlat) {
      return (
        <div className={`rounded-lg border p-3 space-y-2 ${borderClass}`}>
          {entries.map(([k, v]) => {
            const numeric = isNumberField(k, v);
            const storedVal = storedFlatNumber(setting.value, k);
            const invalid = numeric && storedVal !== undefined && !isValidFlatNumber(setting.key, v, storedVal);
            return (
            <div key={k}>
            <div className="flex items-center gap-2">
              <label className="w-32 text-xs font-medium text-gray-500 capitalize shrink-0">{k.replace(/_/g, ' ')}</label>
              <input
                aria-label={k.replace(/_/g, ' ')}
                type={typeof v === 'boolean' ? 'checkbox' : numeric ? 'number' : 'text'}
                checked={typeof v === 'boolean' ? v : undefined}
                value={numeric ? (v as number | null) ?? '' : String(v)}
                onChange={e => {
                  const newVal = typeof v === 'boolean' ? e.target.checked : numeric ? (e.target.value === '' ? null : Number(e.target.value)) : e.target.value;
                  const updated = { ...parsed, [k]: newVal };
                  onChange(JSON.stringify(updated, null, 2));
                }}
                className="flex-1 rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:border-brand"
              />
            </div>
            {invalid && <p role="alert" className="text-xs text-red-600">{setting.key === 'conversation_limits' ? 'Enter a whole number above 0.' : 'Enter a number.'}</p>}
            </div>
            );
          })}
        </div>
      );
    }
  }

  // Tier-based settings (broadcast_limits, pricing_tiers)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const tierKeys = Object.keys(parsed as Record<string, unknown>);
    const isTierBased = tierKeys.every(k => ['free', 'growth', 'business'].includes(k));

    if (isTierBased) {
      const tierLabels: Record<string, string> = { free: 'Starter (Free)', growth: 'Pro (Growth)', business: 'Premium (Business)' };
      const tierColors: Record<string, string> = { free: 'border-gray-200 bg-gray-50', growth: 'border-blue-200 bg-blue-50', business: 'border-purple-200 bg-purple-50' };

      return (
        <div className="space-y-3">
          {tierKeys.map(tier => {
            const tierVal = (parsed as Record<string, Record<string, unknown>>)[tier];
            if (typeof tierVal !== 'object' || tierVal === null) return null;
            return (
              <div key={tier} className={`rounded-lg border p-3 ${tierColors[tier] || borderClass}`}>
                <p className="text-xs font-semibold text-gray-700 mb-2">{tierLabels[tier] || tier}</p>
                <div className="grid grid-cols-2 gap-2">
                  {Object.entries(tierVal).map(([field, val]) => {
                    const friendlyLabels: Record<string, string> = {
                      feePercentage: 'Fee %',
                      feeFlat: 'Flat Fee',
                      maxBookings: 'Max Bookings/mo',
                      whitelabel: 'White Label',
                      maxBroadcasts: 'Max Broadcasts/mo',
                      maxRecipients: 'Max Recipients/mo',
                    };
                    const label = friendlyLabels[field] || field.replace(/_/g, ' ');
                    const displayVal = val === 999999999 ? 'Unlimited' : String(val);

                    if (typeof val === 'boolean') {
                      return (
                        <div key={field} className="flex items-center justify-between col-span-2 sm:col-span-1">
                          <label className="text-xs text-gray-600">{label}</label>
                          <button
                            onClick={() => {
                              const updated = { ...parsed as Record<string, unknown>, [tier]: { ...tierVal, [field]: !val } };
                              onChange(JSON.stringify(updated, null, 2));
                            }}
                            className={`relative h-5 w-10 rounded-full transition ${val ? 'bg-brand' : 'bg-gray-300'}`}
                          >
                            <div className="absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all" style={{ left: val ? '22px' : '2px' }} />
                          </button>
                        </div>
                      );
                    }

                    if ((typeof val === 'number' || val === null) && TIER_LIMIT_FIELDS.includes(field)) {
                      const storedVal = storedTierLimit(setting.value, tier, field);
                      // Unticking Unlimited restores the stored finite limit, never 0; with none, the admin must type one.
                      const restore = typeof storedVal === 'number' && storedVal > 0 && storedVal !== UNLIMITED_LIMIT ? storedVal : null;
                      const setLimit = (limit: number | null) => onChange(JSON.stringify({ ...parsed, [tier]: { ...tierVal, [field]: limit } }, null, 2));
                      return <div key={field}><label className="text-xs">{label}</label>
                        <label className="block text-xs"><input type="checkbox" aria-label={`${tier} ${label} unlimited`} checked={val === UNLIMITED_LIMIT} onChange={e => setLimit(e.target.checked ? UNLIMITED_LIMIT : restore)} /> Unlimited</label>
                        {val !== UNLIMITED_LIMIT && <input type="number" min="0" step="1" aria-label={`${tier} ${label}`} value={val ?? ''} onChange={e => setLimit(e.target.value === '' ? null : Number(e.target.value))} />}
                        {!isValidTierLimit(val, storedVal) && <p role="alert" className="text-xs text-red-600">Enter a whole number above 0, or tick Unlimited.</p>}
                      </div>;
                    }
                    return (
                      <div key={field}>
                        <label className="text-[10px] font-medium text-gray-500 block mb-0.5">{label}</label>
                        <input
                          type={typeof val === 'number' ? 'number' : 'text'}
                          value={displayVal === 'Unlimited' ? 999999999 : val as string | number}
                          onChange={e => {
                            const newVal = typeof val === 'number' ? Number(e.target.value) : e.target.value;
                            const updated = { ...parsed as Record<string, unknown>, [tier]: { ...tierVal, [field]: newVal } };
                            onChange(JSON.stringify(updated, null, 2));
                          }}
                          className="w-full rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:border-brand"
                          placeholder={displayVal === 'Unlimited' ? 'Unlimited (999999999)' : ''}
                        />
                        {displayVal === 'Unlimited' && <p className="text-[9px] text-gray-400 mt-0.5">999999999 = Unlimited</p>}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      );
    }
  }

  // Array of strings (supported_countries, directory_featured, directory_hidden)
  if (parsed && Array.isArray(parsed) && parsed.every((v: unknown) => typeof v === 'string' || typeof v === 'number')) {
    return (
      <div className={`rounded-lg border p-3 ${borderClass}`}>
        <div className="flex flex-wrap gap-1.5">
          {(parsed as string[]).map((item, i) => (
            <span key={i} className="inline-flex items-center gap-1 rounded-full bg-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700">
              {String(item)}
              <button
                onClick={() => {
                  const updated = [...parsed as string[]];
                  updated.splice(i, 1);
                  onChange(JSON.stringify(updated));
                }}
                className="ml-0.5 text-gray-400 hover:text-red-500"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
        <div className="mt-2 flex gap-2">
          <input
            type="text"
            placeholder="Add item..."
            className="flex-1 rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:border-brand"
            onKeyDown={e => {
              if (e.key === 'Enter' && (e.target as HTMLInputElement).value.trim()) {
                const updated = [...parsed as string[], (e.target as HTMLInputElement).value.trim()];
                onChange(JSON.stringify(updated));
                (e.target as HTMLInputElement).value = '';
              }
            }}
          />
        </div>
        <p className="mt-1 text-[9px] text-gray-400">Press Enter to add</p>
      </div>
    );
  }

  // Mixed object with arrays (booking_defaults: {maxPartySize, reminderHours[], maxAdvanceDays})
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed as Record<string, unknown>);
    const hasMixedTypes = entries.some(([, v]) => Array.isArray(v));

    if (hasMixedTypes) {
      return (
        <div className={`rounded-lg border p-3 space-y-2 ${borderClass}`}>
          {entries.map(([k, v]) => {
            const label = k.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').trim();
            if (Array.isArray(v)) {
              return (
                <div key={k}>
                  <label className="text-[10px] font-medium text-gray-500 capitalize block mb-1">{label}</label>
                  <div className="flex flex-wrap gap-1">
                    {(v as (string | number)[]).map((item, i) => (
                      <span key={i} className="inline-flex items-center gap-1 rounded bg-gray-200 px-2 py-0.5 text-xs">
                        {String(item)}
                        <button onClick={() => {
                          const updated = [...v as (string | number)[]];
                          updated.splice(i, 1);
                          onChange(JSON.stringify({ ...parsed, [k]: updated }, null, 2));
                        }} className="text-gray-400 hover:text-red-500"><X className="h-2.5 w-2.5" /></button>
                      </span>
                    ))}
                    <input
                      type={(setting.key === 'booking_defaults' && k === 'reminderHours') || (v.length > 0 && v.every(item => typeof item === 'number')) ? 'number' : 'text'}
                      aria-label={`Add ${label}`}
                      placeholder="Add..."
                      className="w-16 rounded border border-gray-200 px-1.5 py-0.5 text-xs outline-none focus:border-brand"
                      onKeyDown={e => {
                        if (e.key === 'Enter' && (e.target as HTMLInputElement).value) {
                          const updated = [...v as (string | number)[], (setting.key === 'booking_defaults' && k === 'reminderHours') || (v.length > 0 && v.every(item => typeof item === 'number')) ? Number((e.target as HTMLInputElement).value) : (e.target as HTMLInputElement).value];
                          onChange(JSON.stringify({ ...parsed, [k]: updated }, null, 2));
                          (e.target as HTMLInputElement).value = '';
                        }
                      }}
                    />
                  </div>
                </div>
              );
            }
            return (
              <div key={k} className="flex items-center gap-2">
                <label className="w-36 text-xs font-medium text-gray-500 capitalize shrink-0">{label}</label>
                <input
                  type={typeof v === 'number' ? 'number' : 'text'}
                  value={String(v)}
                  onChange={e => {
                    const newVal = typeof v === 'number' ? Number(e.target.value) : e.target.value;
                    onChange(JSON.stringify({ ...parsed, [k]: newVal }, null, 2));
                  }}
                  className="flex-1 rounded border border-gray-200 px-2 py-1.5 text-sm outline-none focus:border-brand"
                />
              </div>
            );
          })}
        </div>
      );
    }
  }

  // Fallback: JSON textarea with line count
  const lines = currentVal.split('\n').length;
  return (
    <textarea
      value={currentVal}
      onChange={e => onChange(e.target.value)}
      rows={Math.min(Math.max(3, lines), 12)}
      className={`w-full rounded-lg border px-3 py-2 font-mono text-xs outline-none transition ${borderClass} focus:border-brand`}
    />
  );
}

export default function PlatformSettings() {
  const session = useAdminSession();
  const isFullAdmin = session?.role === 'admin';
  const [settings, setSettings] = useState<PlatformSetting[]>([]);
  const [loading, setLoading] = useState(true);

  if (!isFullAdmin) {
    return (
      <div className="flex min-h-[50vh] flex-col items-center justify-center text-center">
        <p className="text-lg font-semibold text-gray-900">Access Restricted</p>
        <p className="mt-1 text-sm text-gray-500">Only full admins can manage platform settings.</p>
      </div>
    );
  }

  // Edit state — track all changes inline
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);

  // Add state
  const [showAdd, setShowAdd] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [adding, setAdding] = useState(false);
  const stepUp = useStepUp();
  const stepUpCallbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);

  // Delete state
  const [deleting, setDeleting] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState(GROUPS[0].label);

  async function loadData() {
    setLoading(true);
    try {
      const { data } = await adminDb
        .from('platform_settings')
        .select('*')
        .order('key', { ascending: true });

      setSettings(data || []);
    } catch (error) {
      console.warn('Failed to load platform settings:', error);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { loadData(); }, []);

  // Group settings
  const grouped: Record<string, PlatformSetting[]> = {};
  const groupOrder = [...GROUPS.map(g => g.label), 'Other'];

  for (const s of settings) {
    // The fee bank account has its own protected card (FeeBankCard); keep it out of the general editor.
    if (s.key.trim().toLowerCase().startsWith('platform_bank_')) continue;
    const label = getGroupLabel(s.key);
    if (!grouped[label]) grouped[label] = [];
    grouped[label].push(s);
  }

  // Compute unconfigured keys per group (defined in GROUPS but absent from DB)
  const existingKeys = new Set(settings.map(s => s.key));
  const unconfiguredByGroup: Record<string, string[]> = {};
  for (const g of GROUPS) {
    const missing = g.keys.filter(k => !existingKeys.has(k));
    if (missing.length > 0) {
      unconfiguredByGroup[g.label] = missing;
      // Ensure the group appears in tabs even if all its keys are absent
      if (!grouped[g.label]) grouped[g.label] = [];
    }
  }

  // Human-readable descriptions for known unconfigured keys
  const KEY_DESCRIPTIONS: Record<string, string> = {
    minimum_bank_transfer: COUNTRY_AMOUNT_HELP.minimum_bank_transfer,
    minimum_payout: COUNTRY_AMOUNT_HELP.minimum_payout,
    fraud_velocity_threshold: 'Maximum number of payment attempts per time window before flagging.',
    invoice_expiry_days: 'Number of days before an unpaid invoice expires.',
    messaging_topup_packages: 'Per-currency arrays of messaging credit top-up packages available to businesses. Each package has an amount (in major currency units) and a display label.',
    reply_fair_use: 'Fair-use reply allowances and billing: monthly free replies per plan, trial and grace replies, the payment-step exempt daily cap, when counting starts, a soft (warn-only) window, and optional per-country Meta cost rates.',
    starter_dormancy: 'Quiet-shop pause: per country, whether a Starter shop that stays quiet for a number of months has its WhatsApp bot paused, and after how many months. Off until a country is switched on.',
  };

  // State for configuring unconfigured keys
  const [configuringKey, setConfiguringKey] = useState<string | null>(null);
  const [configValue, setConfigValue] = useState('');
  const [configDescription, setConfigDescription] = useState('');

  // Get current value for a setting (edited or original)
  function getCurrentValue(setting: PlatformSetting): string {
    if (edits[setting.key] !== undefined) return edits[setting.key];
    return formatValue(setting.value);
  }

  function hasChanges(key: string): boolean {
    return edits[key] !== undefined;
  }

  // Commercial config keys — routed through save_commercial_config() RPC
  // Note: messaging_pricing, trial_credit_minor_by_currency, and
  // 16 individually writable commercial keys → save_commercial_config() RPC
  const COMMERCIAL_KEYS = new Set([
    'pricing_tiers', 'trial_days', 'broadcast_limits', 'conversation_limits',
    'default_platform_fee_percent', 'annual_discount_percentage', 'quarterly_discount_percentage',
    'payout_cooling_period_days', 'minimum_payout',
    'transfer_expiry_hours', 'minimum_bank_transfer',
    'messaging_financial_gate', 'messaging_reservation_ttl_seconds',
    'fee_policy_enabled', 'category_fee_rates',
    'messaging_topup_packages',
    'reply_fair_use',
    'starter_dormancy',
  ]);

  // 3 bundle-only messaging keys → managed atomically via save_messaging_config()
  // through the Countries/Messaging configuration page. Read-only here.
  const MESSAGING_BUNDLE_KEYS = new Set([
    'messaging_pricing',
    'trial_credit_minor_by_currency',
    'subscription_included_minor_by_tier_currency',
  ]);

  // Combined 19-key protected set (for display classification / badges)
  const ALL_PROTECTED_KEYS = new Set([...COMMERCIAL_KEYS, ...MESSAGING_BUNDLE_KEYS]);

  // C6: Save commercial config via step-up-protected server route
  async function saveCommercialViaStepUp(key: string, value: unknown, description?: string | null): Promise<void> {
    return new Promise((resolve, reject) => {
      const onAuthorized = async (stepUpId: string) => {
        const { data: sessionData } = await supabase.auth.getSession();
        const token = sessionData?.session?.access_token;
        if (!token) { reject(new Error('Session expired')); return; }
        const apiUrl = import.meta.env.VITE_API_URL || '';
        const res = await fetch(`${apiUrl}/api/admin/platform-settings/commercial`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ key, value, description: description ?? null, stepUpId }),
        });
        const data = await res.json();
        if (!res.ok) {
          if (data.code === 'step_up_required') { reject(new Error('Step-up authorization failed')); return; }
          if (data.code === 'version_conflict') { reject(new Error(data.error)); return; }
          reject(new Error(data.error || 'Failed to save'));
          return;
        }
        resolve();
      };
      stepUpCallbackRef.current = onAuthorized;
      stepUp.execute({
        actionType: 'commercial_config',
        targetId: key,
        params: { key, value, description: description ?? null, expected_version_id: null },
        description: `Update commercial setting: ${key}`,
        onAuthorized,
      }).catch(reject);
    });
  }

  // Save a single setting
  async function handleSave(key: string) {
    setSavingKey(key);
    try {
      const raw = edits[key];
      if (raw === undefined) return;
      const storedValue = settings.find(s => s.key === key)?.value;
      if (hasTierLimitErrors(key, raw, storedValue)) {
        alert('Enter a whole number above 0, or tick Unlimited, for every limit before saving.');
        return;
      }
      if (hasFlatNumberErrors(key, raw, storedValue)) {
        alert('Fill in every number field before saving. Conversation limits need a whole number above 0.');
        return;
      }

      let parsedValue: unknown;
      try {
        parsedValue = JSON.parse(raw);
      } catch {
        parsedValue = raw;
      }

      if (MESSAGING_BUNDLE_KEYS.has(key)) {
        alert('This key is managed through the Countries/Messaging configuration page. It cannot be edited individually here.');
        return;
      } else if (COMMERCIAL_KEYS.has(key)) {
        // C6: Commercial keys via step-up-protected server route
        await saveCommercialViaStepUp(key, parsedValue);
      } else {
        // Non-commercial keys: server-authorized API route
        const res = await adminApiPut('/api/admin/platform-settings', { key, value: parsedValue });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || 'Failed to update setting');
        }
      }

      // Clear edit and reload
      setEdits(prev => { const next = { ...prev }; delete next[key]; return next; });
      await loadData();
    } catch (error) {
      console.error('Save setting error:', error);
      alert('Failed to save setting');
    } finally {
      setSavingKey(null);
    }
  }

  // Add new setting
  async function handleAdd() {
    if (!newKey.trim()) {
      alert('Key is required');
      return;
    }

    setAdding(true);
    try {
      let parsedValue: unknown;
      try {
        parsedValue = JSON.parse(newValue);
      } catch {
        parsedValue = newValue;
      }

      const trimmedKey = newKey.trim();
      if (MESSAGING_BUNDLE_KEYS.has(trimmedKey)) {
        alert('This key is managed through the Countries/Messaging configuration page.');
        return;
      } else if (COMMERCIAL_KEYS.has(trimmedKey)) {
        // C6: Commercial keys via step-up-protected server route
        await saveCommercialViaStepUp(trimmedKey, parsedValue, newDescription.trim() || null);
      } else {
        // Non-commercial keys: server-authorized API route
        const res = await adminApiFetch('/api/admin/platform-settings', {
          key: trimmedKey,
          value: parsedValue,
          description: newDescription.trim() || null,
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || 'Failed to add setting');
        }
      }

      setShowAdd(false);
      setNewKey('');
      setNewValue('');
      setNewDescription('');
      await loadData();
    } catch (error) {
      console.error('Add setting error:', error);
      alert('Failed to add setting');
    } finally {
      setAdding(false);
    }
  }

  // Configure an unconfigured key (create it for the first time)
  async function handleConfigure(key: string) {
    // Topup packages uses a structured editor that can produce valid empty JSON ({}).
    // Skip the "value is required" check for that key; the button is already
    // disabled when there are validation errors.
    if (!isTopupPackagesKey(key) && !configValue.trim()) {
      alert('Value is required');
      return;
    }
    setSavingKey(key);
    try {
      let parsedValue: unknown;
      const rawForParse = isTopupPackagesKey(key) ? (configValue || '{}') : configValue;
      try {
        parsedValue = JSON.parse(rawForParse);
      } catch {
        parsedValue = rawForParse;
      }

      if (MESSAGING_BUNDLE_KEYS.has(key)) {
        alert('This key is managed through the Countries/Messaging configuration page.');
        return;
      } else if (COMMERCIAL_KEYS.has(key)) {
        // C6: Commercial keys via step-up-protected server route
        await saveCommercialViaStepUp(key, parsedValue);
      } else {
        // Non-commercial keys: server-authorized API route
        const res = await adminApiFetch('/api/admin/platform-settings', {
          key,
          value: parsedValue,
          description: configDescription.trim() || null,
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || 'Failed to configure setting');
        }
      }

      setConfiguringKey(null);
      setConfigValue('');
      setConfigDescription('');
      await loadData();
    } catch (error) {
      console.error('Configure setting error:', error);
      alert('Failed to configure setting');
    } finally {
      setSavingKey(null);
    }
  }

  // Delete setting
  async function handleDelete(key: string) {
    if (COMMERCIAL_KEYS.has(key) || MESSAGING_BUNDLE_KEYS.has(key)) {
      alert('Protected config keys cannot be deleted. They are managed through the config versioning system.');
      return;
    }
    if (!confirm(`Are you sure you want to delete the setting "${key}"? This action cannot be undone.`)) return;

    setDeleting(key);
    try {
      const res = await adminApiDelete('/api/admin/platform-settings', { key });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || 'Failed to delete setting');
      }

      // Server route handles audit.

      await loadData();
    } catch (error) {
      console.error('Delete setting error:', error);
      alert('Failed to delete setting');
    } finally {
      setDeleting(null);
    }
  }

  if (loading) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
      </div>
    );
  }

  return (
    <div>
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Platform Settings</h1>
          <p className="mt-1 text-sm text-gray-500">Configure how the platform works — emails, greetings, pricing, and more</p>
        </div>
        <button
          onClick={() => setShowAdd(true)}
          className="rounded-xl bg-brand px-4 py-2.5 text-sm font-bold text-white transition hover:bg-brand-600 disabled:opacity-50"
        >
          <span className="flex items-center gap-2">
            <Plus className="h-4 w-4" />
            Add Setting
          </span>
        </button>
      </div>

      <FeeBankCard
        current={(settings.find(s => s.key === 'platform_bank_ng')?.value as { bank_code?: string; account_number?: string; account_name?: string } | undefined) ?? null}
        onSaved={loadData}
      />

      <AceDraftsCard current={settings.find(s => s.key === 'ace_drafts')?.value ?? null} exists={settings.some(s => s.key === 'ace_drafts')} onSaved={loadData} />

      {/* Add Setting Form */}
      {showAdd && (
        <div className="mt-6 rounded-xl border border-brand/30 bg-brand/5 p-6">
          <h3 className="text-sm font-semibold text-gray-900">New Setting</h3>
          <div className="mt-4 grid gap-4 sm:grid-cols-3">
            <div>
              <label className="block text-sm font-medium text-gray-700">Key</label>
              <input
                type="text"
                value={newKey}
                onChange={e => setNewKey(e.target.value)}
                placeholder="e.g. max_upload_size"
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700">Value</label>
              <input
                type="text"
                value={newValue}
                onChange={e => setNewValue(e.target.value)}
                placeholder='e.g. 10 or {"key": "val"}'
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700">Description</label>
              <input
                type="text"
                value={newDescription}
                onChange={e => setNewDescription(e.target.value)}
                placeholder="Human-readable description"
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
              />
            </div>
          </div>
          <div className="mt-4 flex gap-3">
            <button
              onClick={handleAdd}
              disabled={adding || !newKey.trim()}
              className="rounded-xl bg-brand px-4 py-2.5 text-sm font-bold text-white transition hover:bg-brand-600 disabled:opacity-50"
            >
              {adding ? 'Adding...' : 'Add Setting'}
            </button>
            <button
              onClick={() => { setShowAdd(false); setNewKey(''); setNewValue(''); setNewDescription(''); }}
              className="rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Tab Navigation */}
      <div className="mt-6 flex flex-wrap gap-1 border-b border-gray-200 pb-0">
        {groupOrder.map(groupLabel => {
          const items = grouped[groupLabel];
          const unconfiguredCount = unconfiguredByGroup[groupLabel]?.length || 0;
          const configuredCount = items?.length || 0;
          if (configuredCount === 0 && unconfiguredCount === 0) return null;
          const isActive = activeTab === groupLabel;
          return (
            <button
              key={groupLabel}
              onClick={() => setActiveTab(groupLabel)}
              className={`px-3 py-2 text-sm font-medium rounded-t-lg transition ${
                isActive
                  ? 'bg-white border border-gray-200 border-b-white text-brand -mb-px'
                  : 'text-gray-500 hover:text-gray-700 hover:bg-gray-50'
              }`}
            >
              {groupLabel}
              <span className={`ml-1.5 text-xs ${isActive ? 'text-brand' : 'text-gray-400'}`}>{configuredCount}</span>
              {unconfiguredCount > 0 && (
                <span className="ml-1 text-xs text-amber-500" title={`${unconfiguredCount} unconfigured`}>+{unconfiguredCount}</span>
              )}
            </button>
          );
        })}
      </div>

      {/* Active Tab Content */}
      <div className="mt-0 space-y-0">
        {(() => {
          const items = grouped[activeTab] || [];
          const unconfiguredKeys = unconfiguredByGroup[activeTab] || [];
          if (items.length === 0 && unconfiguredKeys.length === 0) return <p className="py-8 text-center text-sm text-gray-400">No settings in this group</p>;

          return (
            <div className="rounded-b-xl border border-t-0 border-gray-200 bg-white">

              <div className="divide-y divide-gray-50">
                {items.map(setting => {
                  const val = getCurrentValue(setting);
                  const changed = hasChanges(setting.key);
                  const isSaving = savingKey === setting.key;

                  return (
                    <div key={setting.key} className="px-5 py-4">
                      <div className="flex items-baseline justify-between gap-3 mb-1.5">
                        <div>
                          <span className="text-sm font-semibold text-gray-900">
                            {setting.key.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())}
                          </span>
                          <details className="mt-1 text-xs text-gray-400"><summary>Technical key</summary><code>{setting.key}</code></details>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {(MESSAGING_BUNDLE_KEYS.has(setting.key) || setting.key === 'site_announcement') ? (
                            <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-600">
                              {setting.key === 'site_announcement' ? 'Managed in Site Announcement' : 'Managed in Countries config'}
                            </span>
                          ) : (
                            <>
                              {changed && (
                                <>
                                  <button
                                    onClick={() => handleSave(setting.key)}
                                    disabled={isSaving || hasTierLimitErrors(setting.key, val, setting.value) || hasFlatNumberErrors(setting.key, val, setting.value) || (isCountryAmountKey(setting.key) && hasCountryAmountErrors(setting.key, val)) || (isTopupPackagesKey(setting.key) && hasTopupPackagesErrors(val)) || (isReplyFairUseKey(setting.key) && hasReplyFairUseErrors(val)) || (isStarterDormancyKey(setting.key) && hasStarterDormancyErrors(val))}
                                    className="rounded-lg bg-brand px-3 py-1 text-xs font-semibold text-white hover:bg-brand-600 disabled:opacity-50"
                                  >
                                    {isSaving ? 'Saving...' : 'Save'}
                                  </button>
                                  <button
                                    onClick={() => setEdits(prev => { const next = { ...prev }; delete next[setting.key]; return next; })}
                                    className="rounded-lg border border-gray-200 px-2 py-1 text-xs text-gray-500 hover:bg-gray-50"
                                  >
                                    Undo
                                  </button>
                                </>
                              )}
                              <button
                                onClick={() => handleDelete(setting.key)}
                                disabled={deleting === setting.key}
                                className="rounded-lg p-1.5 text-gray-300 transition hover:bg-red-50 hover:text-red-500"
                                title="Delete"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                      {setting.description && (
                        <p className="mb-2 text-xs text-gray-500">{setting.description}</p>
                      )}
                      {MESSAGING_BUNDLE_KEYS.has(setting.key) ? (
                        /* Bundle-only keys: read-only value display, no editable controls */
                        <div className="rounded-lg border border-gray-100 bg-gray-50 px-3 py-2 text-sm text-gray-600 font-mono whitespace-pre-wrap break-all" data-testid={`readonly-value-${setting.key}`}>
                          <SettingSummary value={setting.value} />
                          <a href="/countries" className="block mt-2 text-brand underline">Edit in Countries</a>
                        </div>
                      ) : (
                        /* All other keys: interactive editor */
                        renderSettingEditor(setting, val, changed, (newVal) => setEdits(prev => ({ ...prev, [setting.key]: newVal })))
                      )}
                      {setting.updated_at && (
                        <p className="mt-1 text-xs text-gray-400">Updated {fmtDateTime(setting.updated_at)}</p>
                      )}
                    </div>
                  );
                })}

                {/* Unconfigured keys — visible placeholders for absent settings */}
                {unconfiguredKeys.map(key => {
                  const friendlyName = key.replace(/_/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase());
                  const isBundleOnly = MESSAGING_BUNDLE_KEYS.has(key);
                  const isConfiguring = !isBundleOnly && configuringKey === key;
                  const isSaving = savingKey === key;

                  return (
                    <div key={key} className="px-5 py-4 bg-amber-50/50" data-testid={`unconfigured-${key}`}>
                      <div className="flex items-baseline justify-between gap-3 mb-1.5">
                        <div className="flex items-center gap-2">
                          <AlertCircle className="h-4 w-4 text-amber-500 shrink-0" />
                          <span className="text-sm font-semibold text-gray-600">
                            {friendlyName}
                          </span>
                          <span className="ml-1 font-mono text-xs text-gray-400">{key}</span>
                          {isBundleOnly ? (
                            <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-600">
                              Managed in Countries config
                            </span>
                          ) : (
                            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-700">Not configured</span>
                          )}
                        </div>
                        {!isBundleOnly && !isConfiguring && (
                          <button
                            onClick={() => {
                              setConfiguringKey(key);
                              setConfigValue('');
                              setConfigDescription(KEY_DESCRIPTIONS[key] || '');
                            }}
                            className="rounded-lg bg-amber-500 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-600"
                          >
                            Configure
                          </button>
                        )}
                      </div>
                      {isBundleOnly && (
                        <p className="ml-6 text-xs text-gray-500">
                          This setting is managed atomically through the Countries/Messaging configuration page via <code className="text-[10px]">save_messaging_config()</code>.
                        </p>
                      )}
                      {!isBundleOnly && KEY_DESCRIPTIONS[key] && !isConfiguring && (
                        <p className="ml-6 text-xs text-gray-500">{KEY_DESCRIPTIONS[key]}</p>
                      )}
                      {isConfiguring && (
                        <div className="mt-2 ml-6 rounded-lg border border-amber-200 bg-white p-4 space-y-3">
                          {isTopupPackagesKey(key) ? (
                            <div>
                              <label className="block text-xs font-medium text-gray-700 mb-1">
                                {KEY_DESCRIPTIONS[key] || 'Top-up packages per currency'}
                              </label>
                              <TopupPackagesEditor
                                value={configValue || '{}'}
                                changed={false}
                                onChange={v => setConfigValue(v)}
                              />
                            </div>
                          ) : isCountryAmountKey(key) ? (
                            <>
                              <div>
                                <label className="block text-xs font-medium text-gray-700 mb-1">
                                  {COUNTRY_AMOUNT_HELP[key] || 'Amount per country'}
                                </label>
                                <CountryAmountEditor
                                  settingKey={key}
                                  value={(() => { try { const p = JSON.parse(configValue); return typeof p === 'object' && p !== null && !Array.isArray(p) ? p : {}; } catch { return {}; } })()}
                                  changed={false}
                                  onChange={v => setConfigValue(v)}
                                />
                              </div>
                            </>
                          ) : isStarterDormancyKey(key) ? (
                            <div>
                              <StarterDormancyEditor
                                value={configValue || '{}'}
                                changed={false}
                                onChange={v => setConfigValue(v)}
                              />
                            </div>
                          ) : isReplyFairUseKey(key) ? (
                            <div>
                              <label className="block text-xs font-medium text-gray-700 mb-1">
                                {KEY_DESCRIPTIONS[key] || 'Fair-use reply settings'}
                              </label>
                              <ReplyFairUseEditor
                                value={configValue || '{}'}
                                changed={false}
                                onChange={v => setConfigValue(v)}
                              />
                            </div>
                          ) : (
                            <div>
                              <label className="block text-xs font-medium text-gray-700 mb-1">Value</label>
                              <input
                                type="text"
                                value={configValue}
                                onChange={e => setConfigValue(e.target.value)}
                                placeholder="Enter value (JSON or plain text)"
                                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
                              />
                            </div>
                          )}
                          {!isCountryAmountKey(key) && !isTopupPackagesKey(key) && !isReplyFairUseKey(key) && !isStarterDormancyKey(key) && (
                            <div>
                              <label className="block text-xs font-medium text-gray-700 mb-1">Description</label>
                              <input
                                type="text"
                                value={configDescription}
                                onChange={e => setConfigDescription(e.target.value)}
                                placeholder="Human-readable description"
                                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
                              />
                            </div>
                          )}
                          {COMMERCIAL_KEYS.has(key) && (
                            <p className="text-[10px] text-gray-400">This is a commercial config key. It will be saved via the versioned save_commercial_config RPC.</p>
                          )}
                          <div className="flex gap-2">
                            <button
                              onClick={() => handleConfigure(key)}
                              disabled={
                                isSaving ||
                                (!isTopupPackagesKey(key) && !isReplyFairUseKey(key) && !configValue.trim()) ||
                                (isCountryAmountKey(key) && hasCountryAmountErrors(key, configValue)) ||
                                (isTopupPackagesKey(key) && hasTopupPackagesErrors(configValue || '{}')) ||
                                (isReplyFairUseKey(key) && hasReplyFairUseErrors(configValue || '{}')) ||
                                (isStarterDormancyKey(key) && hasStarterDormancyErrors(configValue || '{}'))
                              }
                              className="rounded-lg bg-brand px-4 py-2 text-xs font-semibold text-white hover:bg-brand-600 disabled:opacity-50"
                            >
                              {isSaving ? 'Saving...' : 'Create Setting'}
                            </button>
                            <button
                              onClick={() => { setConfiguringKey(null); setConfigValue(''); setConfigDescription(''); }}
                              className="rounded-lg border border-gray-300 px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })()}
      </div>

      <div className="mt-6">
        {settings.length === 0 && (
          <div className="rounded-xl border border-gray-200 bg-white py-16 text-center text-sm text-gray-500">
            No platform settings found. Click "Add Setting" to create one.
          </div>
        )}
      </div>
      <StepUpDialog
        open={stepUp.state.phase === 'awaiting-code' || stepUp.state.phase === 'verifying'}
        description={stepUp.state.description} method={stepUp.state.method}
        error={stepUp.state.error}
        loading={stepUp.state.phase === 'verifying'}
        onSubmit={(code) => { if (stepUpCallbackRef.current) stepUp.submitCode(code, stepUpCallbackRef.current); }}
        onCancel={() => { stepUp.reset(); stepUpCallbackRef.current = null; }}
      />
    </div>
  );
}

/** Smart value display — renders based on type */
function SettingValueDisplay({ value }: { value: unknown }) {
  if (value === null || value === undefined) {
    return <span className="text-sm italic text-gray-400">null</span>;
  }

  if (typeof value === 'boolean') {
    return (
      <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${value ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
        {value ? 'Enabled' : 'Disabled'}
      </span>
    );
  }

  if (typeof value === 'number') {
    return <span className="text-sm font-semibold text-gray-900">{value.toLocaleString()}</span>;
  }

  if (typeof value === 'string') {
    if (value.includes('@') || value.startsWith('http')) {
      return <span className="text-sm text-brand">{value}</span>;
    }
    return <span className="text-sm text-gray-700">{value}</span>;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-xs italic text-gray-400">Empty list</span>;
    // Simple array of strings/numbers
    if (value.every(v => typeof v === 'string' || typeof v === 'number')) {
      return (
        <div className="flex flex-wrap gap-1.5">
          {value.map((v, i) => (
            <span key={i} className="rounded-md bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700">{String(v)}</span>
          ))}
        </div>
      );
    }
    // Array of objects — show as mini table
    return (
      <div className="space-y-1">
        {value.map((item, i) => (
          <div key={i} className="rounded-lg bg-gray-50 px-3 py-1.5 text-xs">
            {typeof item === 'object' && item !== null
              ? Object.entries(item as Record<string, unknown>).map(([k, v]) => (
                  <span key={k} className="mr-3">
                    <span className="text-gray-500">{k}:</span>{' '}
                    <span className="font-medium text-gray-800">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>
                  </span>
                ))
              : String(item)
            }
          </div>
        ))}
      </div>
    );
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return <span className="text-xs italic text-gray-400">Empty object</span>;

    // Check if values are simple (flat key-value)
    const isFlat = entries.every(([, v]) => typeof v !== 'object' || v === null);
    if (isFlat) {
      return (
        <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          {entries.map(([k, v]) => (
            <div key={k} className="contents">
              <span className="text-xs font-medium text-gray-500">{k}</span>
              <span className="text-xs text-gray-800">{v === null ? '—' : String(v)}</span>
            </div>
          ))}
        </div>
      );
    }

    // Nested object — show each key as a sub-section
    return (
      <div className="space-y-2">
        {entries.map(([k, v]) => (
          <div key={k} className="rounded-lg border border-gray-100 bg-gray-50 px-3 py-2">
            <span className="text-xs font-semibold text-gray-600">{k}</span>
            <div className="mt-1">
              {typeof v === 'object' && v !== null ? (
                <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                  {Object.entries(v as Record<string, unknown>).map(([sk, sv]) => (
                    <div key={sk} className="contents">
                      <span className="text-xs text-gray-400">{sk}</span>
                      <span className="text-xs text-gray-700">{sv === null ? '—' : typeof sv === 'object' ? JSON.stringify(sv) : String(sv)}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <span className="text-xs text-gray-700">{String(v)}</span>
              )}
            </div>
          </div>
        ))}
      </div>
    );
  }

  // Fallback
  return <pre className="whitespace-pre-wrap text-xs text-gray-600">{JSON.stringify(value, null, 2)}</pre>;
}
