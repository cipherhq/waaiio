import { useEffect, useRef, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { loadCountries, invalidateCache, type CountryRow } from '@/lib/countries';
import { logAudit } from '@/lib/auditLog';
import { useAdminSession } from '@/components/AdminLayout';
import { isFullAdmin } from '@/lib/adminAuth';
import { SummaryCard } from '@/components/SummaryCard';
import { Pagination } from '@/components/Pagination';
import { SortableTh } from '@/components/SortableTh';
import { useTableSort } from '@/lib/tableSort';
import {
  Globe, Plus, Pencil, Trash2, Save, X, CreditCard, CheckCircle, XCircle,
  Settings, RefreshCw, AlertTriangle,
} from 'lucide-react';
import { useStepUp } from '@/hooks/useStepUp';
import { CustomerFeeCountriesPanel } from '@/components/CustomerFeeCountriesPanel';
import { CustomerFeeNoticePanel } from '@/components/CustomerFeeNoticePanel';
import { StepUpDialog } from '@/components/StepUpDialog';

const GATEWAYS = ['paystack', 'stripe', 'flutterwave'] as const;
const VERIFICATION_LEVELS = ['unverified', 'basic', 'standard', 'full'] as const;
const PRICING_TIERS = ['free', 'growth', 'business'] as const;

interface FormState {
  code: string;
  name: string;
  flag: string;
  dialing_code: string;
  currency_code: string;
  currency_symbol: string;
  currency_locale: string;
  payment_gateway: string;
  phone_digits: number;
  phone_pattern: string;
  phone_placeholder: string;
  is_active: boolean;
  sort_order: number;
  cities: Record<string, { name: string; neighborhoods: string[] }>;
  pricing: Record<string, { price: number; feeFlat: number }>;
  verification_tiers: Record<string, { label: string; limit: number; requirements: string }>;
  doc_types: { key: string; label: string; desc: string }[];
}

function emptyForm(): FormState {
  return {
    code: '', name: '', flag: '', dialing_code: '+',
    currency_code: '', currency_symbol: '', currency_locale: 'en-US',
    payment_gateway: 'stripe', phone_digits: 10, phone_pattern: '', phone_placeholder: '',
    is_active: true, sort_order: 0,
    cities: {},
    pricing: { free: { price: 0, feeFlat: 0 }, growth: { price: 0, feeFlat: 0 }, business: { price: 0, feeFlat: 0 } },
    verification_tiers: {
      unverified: { label: 'Unverified', limit: 0, requirements: 'Just signed up' },
      basic: { label: 'Basic', limit: 0, requirements: '' },
      standard: { label: 'Standard', limit: 0, requirements: '' },
      full: { label: 'Full', limit: 999999999, requirements: '' },
    },
    doc_types: [],
  };
}

function rowToForm(r: CountryRow): FormState {
  return {
    code: r.code,
    name: r.name,
    flag: r.flag,
    dialing_code: r.dialing_code,
    currency_code: r.currency_code,
    currency_symbol: r.currency_symbol,
    currency_locale: r.currency_locale,
    payment_gateway: r.payment_gateway,
    phone_digits: r.phone_digits,
    phone_pattern: r.phone_pattern,
    phone_placeholder: r.phone_placeholder,
    is_active: r.is_active,
    sort_order: r.sort_order,
    cities: r.cities || {},
    pricing: r.pricing && Object.keys(r.pricing).length > 0 ? r.pricing : emptyForm().pricing,
    verification_tiers: r.verification_tiers && Object.keys(r.verification_tiers).length > 0
      ? r.verification_tiers as FormState['verification_tiers']
      : emptyForm().verification_tiers,
    doc_types: r.doc_types || [],
  };
}

export default function Countries() {
  const adminSession = useAdminSession();
  const canMutate = isFullAdmin(adminSession);
  const [countries, setCountries] = useState<CountryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const perPage = 20;

  // Modal
  const [showModal, setShowModal] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [form, setForm] = useState<FormState>(emptyForm());
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const countryStepUp = useStepUp();
  const countryStepUpCallback = useRef<((stepUpId: string) => Promise<void>) | null>(null);

  // City editor temp state
  const [newCityKey, setNewCityKey] = useState('');
  const [newCityName, setNewCityName] = useState('');
  const [newNeighborhood, setNewNeighborhood] = useState<Record<string, string>>({});

  // Doc type editor temp state
  const [newDocKey, setNewDocKey] = useState('');
  const [newDocLabel, setNewDocLabel] = useState('');
  const [newDocDesc, setNewDocDesc] = useState('');

  async function load() {
    setLoading(true);
    const list = await loadCountries();
    setCountries(list);
    setLoading(false);
  }

  useEffect(() => { load(); }, []);

  // Stats
  const total = countries.length;
  const active = countries.filter(c => c.is_active).length;
  const stripeCount = countries.filter(c => c.payment_gateway === 'stripe').length;
  const paystackCount = countries.filter(c => c.payment_gateway === 'paystack').length;

  // Pagination
  const totalPages = Math.ceil(total / perPage);
  const { sorted, sortProps } = useTableSort(countries, {
    country: row => row.code,
    currency: row => `${row.currency_symbol} ${row.currency_code}`,
    gateway: row => row.payment_gateway,
    cities: row => Object.keys(row.cities || {}).length,
    status: row => row.is_active,
  }, { onSortChange: () => setPage(1) });
  const paginated = sorted.slice((page - 1) * perPage, page * perPage);

  function openAdd() {
    setForm(emptyForm());
    setEditMode(false);
    setShowModal(true);
  }

  function openEdit(row: CountryRow) {
    setForm(rowToForm(row));
    setEditMode(true);
    setShowModal(true);
  }

  async function handleSave() {
    if (!canMutate) return;
    const countryCode = form.code.toUpperCase().trim();
    const action = editMode ? 'update_country' : 'create_country';
    // Snapshot the exact payload BEFORE MFA: no client state may change it later.
    const fields = editMode ? {
      name: form.name.trim(), flag: form.flag.trim(),
      dialing_code: form.dialing_code.trim(), currency_symbol: form.currency_symbol.trim(),
      currency_locale: form.currency_locale.trim(), phone_digits: form.phone_digits,
      phone_pattern: form.phone_pattern.trim(), phone_placeholder: form.phone_placeholder.trim(),
      is_active: form.is_active, sort_order: form.sort_order, cities: form.cities,
      verification_tiers: form.verification_tiers, doc_types: form.doc_types,
    } : {
      code: countryCode, name: form.name.trim(), flag: form.flag.trim(),
      dialing_code: form.dialing_code.trim(), currency_code: form.currency_code.toUpperCase().trim(),
      currency_symbol: form.currency_symbol.trim(), currency_locale: form.currency_locale.trim(),
      payment_gateway: form.payment_gateway, phone_digits: form.phone_digits,
      phone_pattern: form.phone_pattern.trim(), phone_placeholder: form.phone_placeholder.trim(),
      is_active: form.is_active, sort_order: form.sort_order, cities: form.cities,
      pricing: form.pricing, verification_tiers: form.verification_tiers, doc_types: form.doc_types,
    };
    const params = { action, country_code: countryCode, fields };
    const onAuthorized = async (stepUpId: string) => {
      setSaving(true);
      try {
        const res = await adminApiFetch('/api/admin/provider-config', { ...params, stepUpId });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Country change failed');
        await logAudit({ action: editMode ? 'country.update' : 'country.create',
          entity_type: 'country', entity_id: countryCode, details: { name: fields.name } });
        invalidateCache();
        setShowModal(false);
        await load();
      } catch (err) {
        alert(`Save failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
        throw err;
      } finally {
        setSaving(false);
      }
    };
    countryStepUpCallback.current = onAuthorized;
    try {
      await countryStepUp.execute({
        actionType: 'provider_config', targetId: action, params,
        description: `${editMode ? 'Update' : 'Create'} country ${countryCode}`,
        onAuthorized,
      });
    } catch (err) {
      alert(`MFA preparation failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
    }
  }

  async function handleDelete(code: string) {
    if (!canMutate || !confirm(`Delete country ${code}? This cannot be undone.`)) return;
    const params = { action: 'delete_country', country_code: code };
    const onAuthorized = async (stepUpId: string) => {
      setDeleting(code);
      try {
        const res = await adminApiFetch('/api/admin/provider-config', { ...params, stepUpId });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Country deletion failed');
        await logAudit({ action: 'country.delete', entity_type: 'country', entity_id: code });
        invalidateCache();
        await load();
      } catch (err) {
        alert(`Delete failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
        throw err;
      } finally {
        setDeleting(null);
      }
    };
    countryStepUpCallback.current = onAuthorized;
    try {
      await countryStepUp.execute({
        actionType: 'provider_config', targetId: 'delete_country', params,
        description: `Delete country ${code}`, onAuthorized,
      });
    } catch (err) {
      alert(`MFA preparation failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
    }
  }

  function addCity() {
    if (!newCityKey.trim() || !newCityName.trim()) return;
    const key = newCityKey.trim().toLowerCase().replace(/\s+/g, '_');
    setForm(f => ({ ...f, cities: { ...f.cities, [key]: { name: newCityName.trim(), neighborhoods: [] } } }));
    setNewCityKey('');
    setNewCityName('');
  }

  function removeCity(key: string) {
    setForm(f => {
      const cities = { ...f.cities };
      delete cities[key];
      return { ...f, cities };
    });
  }

  function addNeighborhood(cityKey: string) {
    const val = (newNeighborhood[cityKey] || '').trim();
    if (!val) return;
    setForm(f => ({
      ...f,
      cities: {
        ...f.cities,
        [cityKey]: { ...f.cities[cityKey], neighborhoods: [...f.cities[cityKey].neighborhoods, val] },
      },
    }));
    setNewNeighborhood(n => ({ ...n, [cityKey]: '' }));
  }

  function removeNeighborhood(cityKey: string, idx: number) {
    setForm(f => ({
      ...f,
      cities: {
        ...f.cities,
        [cityKey]: { ...f.cities[cityKey], neighborhoods: f.cities[cityKey].neighborhoods.filter((_, i) => i !== idx) },
      },
    }));
  }

  function addDocType() {
    if (!newDocKey.trim() || !newDocLabel.trim()) return;
    setForm(f => ({ ...f, doc_types: [...f.doc_types, { key: newDocKey.trim(), label: newDocLabel.trim(), desc: newDocDesc.trim() }] }));
    setNewDocKey('');
    setNewDocLabel('');
    setNewDocDesc('');
  }

  function removeDocType(idx: number) {
    setForm(f => ({ ...f, doc_types: f.doc_types.filter((_, i) => i !== idx) }));
  }

  const inputClass = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm outline-none focus:border-brand focus:ring-1 focus:ring-brand';
  const labelClass = 'block text-xs font-medium text-gray-600 mb-1';

  return (
    <div>
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Countries</h1>
          <p className="text-sm text-gray-500 mt-1">Manage supported countries, currencies, and payment gateways</p>
        </div>
        <button onClick={openAdd} className="flex items-center gap-2 rounded-xl bg-brand px-4 py-2.5 text-sm font-semibold text-white hover:bg-brand-600 transition">
          <Plus className="w-4 h-4" /> Add Country
        </button>
      </div>

      {/* Summary Cards */}
      <div className="grid grid-cols-2 gap-4 mb-6 lg:grid-cols-4">
        <SummaryCard label="Total Countries" value={total} icon={Globe} color="blue" />
        <SummaryCard label="Active" value={active} icon={CheckCircle} color="green" />
        <SummaryCard label="Stripe" value={stripeCount} icon={CreditCard} color="purple" />
        <SummaryCard label="Paystack" value={paystackCount} icon={CreditCard} color="yellow" />
      </div>

      {/* Table */}
      {loading ? (
        <p className="text-center text-gray-400 py-12">Loading countries...</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-100 bg-gray-50/50">
                <SortableTh {...sortProps('country')} className="px-4 py-3 text-left font-semibold text-gray-600">Country</SortableTh>
                <SortableTh {...sortProps('currency')} className="px-4 py-3 text-left font-semibold text-gray-600">Currency</SortableTh>
                <SortableTh {...sortProps('gateway')} className="px-4 py-3 text-left font-semibold text-gray-600">Gateway</SortableTh>
                <SortableTh {...sortProps('cities')} className="px-4 py-3 text-left font-semibold text-gray-600">Cities</SortableTh>
                <SortableTh {...sortProps('status')} className="px-4 py-3 text-left font-semibold text-gray-600">Status</SortableTh>
                <th className="px-4 py-3 text-right font-semibold text-gray-600">Actions</th>
              </tr>
            </thead>
            <tbody>
              {paginated.map(row => (
                <tr key={row.code} className="border-b border-gray-50 hover:bg-gray-50/50">
                  <td className="px-4 py-3">
                    <span className="mr-2">{row.flag}</span>
                    <span className="font-medium text-gray-900">{row.code}</span>
                    <span className="ml-2 text-gray-500">{row.name}</span>
                  </td>
                  <td className="px-4 py-3 text-gray-600">
                    {row.currency_symbol} {row.currency_code}
                  </td>
                  <td className="px-4 py-3">
                    <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${
                      row.payment_gateway === 'stripe' ? 'bg-purple-100 text-purple-700'
                        : row.payment_gateway === 'paystack' ? 'bg-yellow-100 text-yellow-700'
                          : 'bg-gray-100 text-gray-600'
                    }`}>
                      {row.payment_gateway}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-gray-600">{Object.keys(row.cities || {}).length}</td>
                  <td className="px-4 py-3">
                    {row.is_active ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-green-700">
                        <CheckCircle className="w-3.5 h-3.5" /> Active
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-gray-400">
                        <XCircle className="w-3.5 h-3.5" /> Inactive
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button onClick={() => openEdit(row)} className="mr-2 text-gray-400 hover:text-brand transition">
                      <Pencil className="w-4 h-4" />
                    </button>
                    <button
                      onClick={() => handleDelete(row.code)}
                      disabled={deleting === row.code}
                      className="text-gray-400 hover:text-red-500 transition disabled:opacity-50"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))}
              {paginated.length === 0 && (
                <tr><td colSpan={6} className="px-4 py-12 text-center text-gray-400">No countries found</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />

      {/* Add/Edit Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-2xl bg-white p-6 shadow-xl">
            <div className="flex items-center justify-between mb-6">
              <h3 className="text-lg font-semibold text-gray-900">
                {editMode ? `Edit ${form.code}` : 'Add Country'}
              </h3>
              <button onClick={() => setShowModal(false)} className="text-gray-400 hover:text-gray-600">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-6">
              {/* Section 1: Basic Info */}
              <section>
                <h4 className="text-sm font-semibold text-gray-700 mb-3">Basic Info</h4>
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                  <div>
                    <label className={labelClass}>Code (ISO)</label>
                    <input
                      className={inputClass}
                      value={form.code}
                      onChange={e => setForm(f => ({ ...f, code: e.target.value }))}
                      maxLength={4}
                      disabled={editMode}
                      placeholder="NG"
                    />
                  </div>
                  <div>
                    <label className={labelClass}>Name</label>
                    <input className={inputClass} value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="Nigeria" />
                  </div>
                  <div>
                    <label className={labelClass}>Flag</label>
                    <input className={inputClass} value={form.flag} onChange={e => setForm(f => ({ ...f, flag: e.target.value }))} placeholder="emoji" />
                  </div>
                  <div>
                    <label className={labelClass}>Sort Order</label>
                    <input type="number" className={inputClass} value={form.sort_order} onChange={e => setForm(f => ({ ...f, sort_order: Number(e.target.value) }))} />
                  </div>
                </div>
                <div className="mt-3">
                  <label className="flex items-center gap-2 text-sm text-gray-700">
                    <input type="checkbox" checked={form.is_active} onChange={e => setForm(f => ({ ...f, is_active: e.target.checked }))} className="rounded border-gray-300" />
                    Active (visible in signup)
                  </label>
                </div>
              </section>

              {/* Section 2: Currency */}
              <section>
                <h4 className="text-sm font-semibold text-gray-700 mb-3">Currency</h4>
                {editMode && (
                  <p className="text-xs text-amber-600 mb-2">Currency code is managed via Provider Configuration and cannot be changed here.</p>
                )}
                <div className="grid grid-cols-3 gap-4">
                  <div>
                    <label className={labelClass}>Code</label>
                    <input className={inputClass} value={form.currency_code} onChange={e => setForm(f => ({ ...f, currency_code: e.target.value }))} placeholder="NGN" disabled={editMode} />
                  </div>
                  <div>
                    <label className={labelClass}>Symbol</label>
                    <input className={inputClass} value={form.currency_symbol} onChange={e => setForm(f => ({ ...f, currency_symbol: e.target.value }))} placeholder="₦" />
                  </div>
                  <div>
                    <label className={labelClass}>Locale</label>
                    <input className={inputClass} value={form.currency_locale} onChange={e => setForm(f => ({ ...f, currency_locale: e.target.value }))} placeholder="en-NG" />
                  </div>
                </div>
              </section>

              {/* Section 3: Payment Gateway */}
              <section>
                <h4 className="text-sm font-semibold text-gray-700 mb-3">Payment Gateway</h4>
                {editMode ? (
                  <div>
                    <p className="text-xs text-amber-600 mb-2">Gateway switching is managed via Provider Configuration panel below.</p>
                    <input className={inputClass} value={form.payment_gateway} disabled />
                  </div>
                ) : (
                  <select
                    className={inputClass}
                    value={form.payment_gateway}
                    onChange={e => setForm(f => ({ ...f, payment_gateway: e.target.value }))}
                  >
                    {GATEWAYS.map(gw => <option key={gw} value={gw}>{gw}</option>)}
                  </select>
                )}
              </section>

              {/* Section 4: Phone Format */}
              <section>
                <h4 className="text-sm font-semibold text-gray-700 mb-3">Phone Format</h4>
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                  <div>
                    <label className={labelClass}>Dialing Code</label>
                    <input className={inputClass} value={form.dialing_code} onChange={e => setForm(f => ({ ...f, dialing_code: e.target.value }))} placeholder="+234" />
                  </div>
                  <div>
                    <label className={labelClass}>Digits</label>
                    <input type="number" className={inputClass} value={form.phone_digits} onChange={e => setForm(f => ({ ...f, phone_digits: Number(e.target.value) }))} />
                  </div>
                  <div>
                    <label className={labelClass}>Pattern (regex)</label>
                    <input className={inputClass} value={form.phone_pattern} onChange={e => setForm(f => ({ ...f, phone_pattern: e.target.value }))} placeholder="^[789]\d{9}$" />
                  </div>
                  <div>
                    <label className={labelClass}>Placeholder</label>
                    <input className={inputClass} value={form.phone_placeholder} onChange={e => setForm(f => ({ ...f, phone_placeholder: e.target.value }))} placeholder="8012345678" />
                  </div>
                </div>
              </section>

              {/* Section 5: Verification Tiers */}
              <section>
                <h4 className="text-sm font-semibold text-gray-700 mb-3">Verification Tiers</h4>
                <div className="space-y-3">
                  {VERIFICATION_LEVELS.map(level => {
                    const tier = form.verification_tiers[level] || { label: level, limit: 0, requirements: '' };
                    return (
                      <div key={level} className="grid grid-cols-3 gap-3 items-end">
                        <div>
                          <label className={labelClass}>{level} — Label</label>
                          <input className={inputClass} value={tier.label}
                            onChange={e => setForm(f => ({
                              ...f,
                              verification_tiers: { ...f.verification_tiers, [level]: { ...tier, label: e.target.value } },
                            }))} />
                        </div>
                        <div>
                          <label className={labelClass}>Payout Limit</label>
                          <input type="number" className={inputClass} value={tier.limit}
                            onChange={e => setForm(f => ({
                              ...f,
                              verification_tiers: { ...f.verification_tiers, [level]: { ...tier, limit: Number(e.target.value) } },
                            }))} />
                        </div>
                        <div>
                          <label className={labelClass}>Requirements</label>
                          <input className={inputClass} value={tier.requirements}
                            onChange={e => setForm(f => ({
                              ...f,
                              verification_tiers: { ...f.verification_tiers, [level]: { ...tier, requirements: e.target.value } },
                            }))} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Section 6: KYC Document Types */}
              <section>
                <h4 className="text-sm font-semibold text-gray-700 mb-3">KYC Document Types</h4>
                {form.doc_types.map((dt, i) => (
                  <div key={i} className="flex items-center gap-2 mb-2">
                    <span className="text-xs font-mono text-gray-500 w-36 truncate">{dt.key}</span>
                    <span className="text-sm text-gray-700 flex-1 truncate">{dt.label}</span>
                    <span className="text-xs text-gray-400 flex-1 truncate">{dt.desc}</span>
                    <button onClick={() => removeDocType(i)} className="text-red-400 hover:text-red-600"><X className="w-4 h-4" /></button>
                  </div>
                ))}
                <div className="grid grid-cols-3 gap-2 mt-2">
                  <input className={inputClass} value={newDocKey} onChange={e => setNewDocKey(e.target.value)} placeholder="Key (slug)" />
                  <input className={inputClass} value={newDocLabel} onChange={e => setNewDocLabel(e.target.value)} placeholder="Label" />
                  <div className="flex gap-2">
                    <input className={inputClass} value={newDocDesc} onChange={e => setNewDocDesc(e.target.value)} placeholder="Description" />
                    <button onClick={addDocType} className="shrink-0 rounded-lg bg-gray-100 px-3 text-sm font-medium text-gray-600 hover:bg-gray-200">
                      <Plus className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </section>

              {/* Section 7: Pricing Tiers */}
              <section>
                <h4 className="text-sm font-semibold text-gray-700 mb-3">Pricing Tiers</h4>
                {editMode && (
                  <p className="text-xs text-amber-600 mb-2">Growth/Business prices are provider-owned and preserved from existing data.</p>
                )}
                <div className="space-y-3">
                  {PRICING_TIERS.map(tier => {
                    const p = form.pricing[tier] || { price: 0, feeFlat: 0, feePercentage: 2.5, trialDays: 14 };
                    const priceReadOnly = editMode && (tier === 'growth' || tier === 'business');
                    return (
                      <div key={tier} className="grid grid-cols-5 gap-3 items-end">
                        <div>
                          <label className={labelClass}>{tier}</label>
                          <span className="text-xs text-gray-400">Tier</span>
                        </div>
                        <div>
                          <label className={labelClass}>Monthly Price</label>
                          <input type="number" step="0.01" className={`${inputClass} ${priceReadOnly ? 'bg-gray-100 text-gray-500' : ''}`} value={p.price}
                            disabled={priceReadOnly}
                            onChange={e => setForm(f => ({
                              ...f,
                              pricing: { ...f.pricing, [tier]: { ...p, price: Number(e.target.value) } },
                            }))} />
                        </div>
                        <div>
                          <label className={labelClass}>Fee %</label>
                          <input type="number" step="0.1" className={inputClass} value={(p as Record<string, unknown>).feePercentage as number || 2.5}
                            onChange={e => setForm(f => ({
                              ...f,
                              pricing: { ...f.pricing, [tier]: { ...p, feePercentage: Number(e.target.value) } },
                            }))} />
                        </div>
                        <div>
                          <label className={labelClass}>Flat Fee</label>
                          <input type="number" step="0.01" className={inputClass} value={p.feeFlat}
                            onChange={e => setForm(f => ({
                              ...f,
                              pricing: { ...f.pricing, [tier]: { ...p, feeFlat: Number(e.target.value) } },
                            }))} />
                        </div>
                        <div>
                          <label className={labelClass}>Trial Days</label>
                          <input type="number" className={inputClass} value={(p as Record<string, unknown>).trialDays as number || 14}
                            onChange={e => setForm(f => ({
                              ...f,
                              pricing: { ...f.pricing, [tier]: { ...p, trialDays: Number(e.target.value) } },
                            }))} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Cities removed — Google Places autocomplete handles address/city globally */}
            </div>

            {/* Footer */}
            <div className="flex items-center justify-end gap-3 mt-8 pt-4 border-t border-gray-200">
              <button
                onClick={() => setShowModal(false)}
                className="rounded-xl border border-gray-300 px-5 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 transition"
              >
                Cancel
              </button>
              <button
                onClick={handleSave}
                disabled={saving || !form.code || !form.name}
                className="flex items-center gap-2 rounded-xl bg-brand px-5 py-2.5 text-sm font-semibold text-white hover:bg-brand-600 transition disabled:opacity-50"
              >
                <Save className="w-4 h-4" />
                {saving ? 'Saving...' : editMode ? 'Update Country' : 'Create Country'}
              </button>
            </div>
          </div>
        </div>
      )}

      <StepUpDialog
        open={countryStepUp.state.phase === 'awaiting-code' || countryStepUp.state.phase === 'verifying'}
        description={countryStepUp.state.description} method={countryStepUp.state.method}
        error={countryStepUp.state.error}
        loading={countryStepUp.state.phase === 'verifying'}
        onSubmit={(code) => {
          if (countryStepUpCallback.current) {
            void countryStepUp.submitCode(code, countryStepUpCallback.current);
          }
        }}
        onCancel={() => { countryStepUp.reset(); countryStepUpCallback.current = null; }}
      />

      {/* Provider Configuration Panel */}
      <ProviderConfigPanel countries={countries} canMutate={canMutate} onSaved={load} />

      {/* Messaging Financial Controls (trial credit, spend caps, included credit, message rates) */}
      <MessagingFinancialControls countries={countries} canMutate={canMutate} onSaved={load} />

      {/* Pass the payment fee to the customer: per-country settings and signed readings */}
      <CustomerFeeCountriesPanel countries={countries} canMutate={canMutate} signerEmail={adminSession?.email ?? ''} />
      <CustomerFeeNoticePanel countries={countries} canMutate={canMutate} />
    </div>
  );
}

// Admin API helpers imported from canonical lib
import { adminApiFetch, adminApiGet, getAdminApiBase } from '@/lib/adminApi';

function ProviderConfigPanel({ countries, canMutate, onSaved }: { countries: CountryRow[]; canMutate: boolean; onSaved: () => Promise<void> }) {
  const [selectedCode, setSelectedCode] = useState('');
  const [versionId, setVersionId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [loadingVersion, setLoadingVersion] = useState(false);

  const stepUp = useStepUp();
  const stepUpCallbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);

  // Per-gateway per-tier ref inputs
  const [flwGrowthRef, setFlwGrowthRef] = useState('');
  const [flwBusinessRef, setFlwBusinessRef] = useState('');
  const [pskGrowthRef, setPskGrowthRef] = useState('');
  const [pskBusinessRef, setPskBusinessRef] = useState('');
  const [stripeGrowthRef, setStripeGrowthRef] = useState('');
  const [stripeBusinessRef, setStripeBusinessRef] = useState('');
  const [refsCountry, setRefsCountry] = useState('');
  const [stripeEdited, setStripeEdited] = useState({ growth: false, business: false });
  const generationRef = useRef(0);
  const contextRef = useRef('');
  const mountedRef = useRef(true);
  const flightRef = useRef(false);
  const versionRequestRef = useRef(0);

  // Paystack tier prices (major units) — required for atomic plan+price cutover
  const [pskGrowthPrice, setPskGrowthPrice] = useState<number | ''>('');
  const [pskBusinessPrice, setPskBusinessPrice] = useState<number | ''>('');

  const selectedCountry = countries.find(c => c.code === selectedCode);
  const activeGateway = selectedCountry?.payment_gateway || '';

  const context = JSON.stringify([selectedCode, selectedCountry?.pricing, activeGateway, versionId, canMutate,
    flwGrowthRef, flwBusinessRef, pskGrowthRef, pskBusinessRef, stripeGrowthRef, stripeBusinessRef, stripeEdited, pskGrowthPrice, pskBusinessPrice]);
  if (contextRef.current !== context) {
    contextRef.current = context;
    generationRef.current += 1;
  }
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; generationRef.current += 1; stepUpCallbackRef.current = null; };
  }, []);

  // Load CAS version on mount
  useEffect(() => {
    loadVersion();
  }, []);

  // Populate refs when country changes
  useEffect(() => {
    generationRef.current += 1;
    stepUpCallbackRef.current = null;
    stepUp.reset();
    setRefsCountry('');
    setStripeEdited({ growth: false, business: false });
    if (!selectedCountry) return;
    const pricing = selectedCountry.pricing as Record<string, Record<string, unknown>> || {};
    const growthRefs = (pricing.growth?.provider_plan_refs || {}) as Record<string, string>;
    const businessRefs = (pricing.business?.provider_plan_refs || {}) as Record<string, string>;
    setFlwGrowthRef(growthRefs.flutterwave || '');
    setFlwBusinessRef(businessRefs.flutterwave || '');
    setPskGrowthRef(growthRefs.paystack || '');
    setPskBusinessRef(businessRefs.paystack || '');
    setStripeGrowthRef(typeof growthRefs.stripe === 'string' ? growthRefs.stripe : '');
    setStripeBusinessRef(typeof businessRefs.stripe === 'string' ? businessRefs.stripe : '');
    setRefsCountry(selectedCode);
    // Initialize tier prices from current country pricing
    const growthPrice = pricing.growth?.price as number | undefined;
    const businessPrice = pricing.business?.price as number | undefined;
    setPskGrowthPrice(typeof growthPrice === 'number' && growthPrice > 0 ? growthPrice : '');
    setPskBusinessPrice(typeof businessPrice === 'number' && businessPrice > 0 ? businessPrice : '');
  }, [selectedCode, countries]);

  async function loadVersion() {
    const request = ++versionRequestRef.current;
    generationRef.current += 1;
    stepUpCallbackRef.current = null;
    stepUp.reset();
    setVersionId(null);
    setLoadingVersion(true);
    try {
      const res = await adminApiFetch('/api/admin/provider-config', { action: 'get_version' });
      const data = await res.json();
      if (!mountedRef.current || request !== versionRequestRef.current) return;
      if (!res.ok || typeof data.version_id !== 'string' || !data.version_id) throw new Error('Failed to load config version');
      setVersionId(data.version_id);
    } catch {
      if (mountedRef.current && request === versionRequestRef.current) setError('Failed to load config version');
    } finally {
      if (mountedRef.current && request === versionRequestRef.current) setLoadingVersion(false);
    }
  }

  async function apiCall(body: Record<string, unknown>) {
    return adminApiFetch('/api/admin/provider-config', body);
  }

  async function handleSaveRefs() {
    if (!canMutate || !selectedCode || !versionId || refsCountry !== selectedCode || flightRef.current || (stepUp.isActive && stepUp.state.phase !== 'error')) return;
    flightRef.current = true;
    const generation = generationRef.current;
    const current = () => mountedRef.current && generationRef.current === generation;
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      // Build nested plan_refs: { growth: { provider: ref }, business: { provider: ref } }
      const planRefs: Record<string, Record<string, string>> = { growth: {}, business: {} };
      if (flwGrowthRef.trim()) planRefs.growth.flutterwave = flwGrowthRef.trim();
      if (flwBusinessRef.trim()) planRefs.business.flutterwave = flwBusinessRef.trim();
      if (pskGrowthRef.trim()) planRefs.growth.paystack = pskGrowthRef.trim();
      if (pskBusinessRef.trim()) planRefs.business.paystack = pskBusinessRef.trim();
      if (activeGateway === 'stripe') {
        const pricing = selectedCountry?.pricing as Record<string, Record<string, unknown>> | undefined;
        for (const [tier, value] of [['growth', stripeGrowthRef], ['business', stripeBusinessRef]] as const) {
          const existing = pricing?.[tier]?.provider_plan_refs;
          const configured = existing !== null && typeof existing === 'object' &&
            Object.prototype.hasOwnProperty.call(existing, 'stripe');
          if (value.trim()) planRefs[tier].stripe = value.trim();
          else if (configured || stripeEdited[tier]) {
            throw new Error('Enter a valid Stripe Price ID; clearing a configured or edited reference is not supported.');
          }
        }
      }

      const capturedCode = selectedCode;
      const capturedVersion = versionId;
      const capturedRefs = planRefs;

      // Build tier_prices for Paystack atomic cutover
      let capturedTierPrices: Record<string, { price: number }> | null = null;
      const hasPskRefs = !!(pskGrowthRef.trim() || pskBusinessRef.trim());
      if (activeGateway === 'paystack' && hasPskRefs) {
        // When Paystack plan refs are present, both prices MUST be valid positive finite numbers
        const gp = typeof pskGrowthPrice === 'number' && Number.isFinite(pskGrowthPrice) && pskGrowthPrice > 0 ? pskGrowthPrice : null;
        const bp = typeof pskBusinessPrice === 'number' && Number.isFinite(pskBusinessPrice) && pskBusinessPrice > 0 ? pskBusinessPrice : null;
        if (!gp || !bp) {
          setError('Both Growth and Business prices are required when saving Paystack plan codes.');
          setSaving(false);
          return;
        }
        capturedTierPrices = {
          growth: { price: gp },
          business: { price: bp },
        };
      }

      const onAuthorized = async (stepUpId: string) => {
        if (!current()) return;
        const base = getAdminApiBase();
        const { data: session, error: sessionError } = await supabase.auth.getSession();
        if (!current()) return;
        const token = session?.session?.access_token;
        if (sessionError || !token) throw new Error('Not authenticated — please sign in again.');
        const payload = {
          action: 'save_refs',
          country_code: capturedCode,
          plan_refs: capturedRefs,
          expected_version_id: capturedVersion,
          ...(capturedTierPrices ? { tier_prices: capturedTierPrices } : {}),
          stepUpId,
        };
        const res = await fetch(base + '/api/admin/provider-config', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!current()) return;
        if (!res.ok) {
          if (data.error === 'config_version_conflict') {
            setError('Configuration was modified by another admin. Please reload the page.');
          } else {
            setError(data.error || data.message || 'Save failed');
          }
          return;
        }

        if (data.version_id) setVersionId(data.version_id);
        setSuccess('Plan refs saved successfully');
        await onSaved();
      };

      stepUpCallbackRef.current = onAuthorized;
      await stepUp.execute({
        actionType: 'provider_config',
        targetId: 'save_refs',
        params: {
          action: 'save_refs',
          country_code: capturedCode,
          plan_refs: capturedRefs,
          expected_version_id: capturedVersion,
          tier_prices: capturedTierPrices,
        },
        description: capturedTierPrices
          ? `Save plan refs + update prices for ${capturedCode}`
          : `Save provider plan refs for ${capturedCode}`,
        onAuthorized,
      });
    } catch (err) {
      if (current()) { setError(err instanceof Error ? err.message : 'Save failed'); stepUp.reset(); }
    } finally {
      if (!current()) stepUp.reset();
      flightRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }

  async function handleSwitchGateway(newGateway: string) {
    if (!canMutate || !selectedCode || !versionId) return;
    if (!confirm(`Switch ${selectedCode} gateway to ${newGateway}? This affects all future payments.`)) return;
    setSaving(true);
    setError(null);
    setSuccess(null);
    try {
      const capturedCode = selectedCode;
      const capturedVersion = versionId;

      const onAuthorized = async (stepUpId: string) => {
        const res = await apiCall({
          action: 'switch_provider',
          country_code: capturedCode,
          new_gateway: newGateway,
          expected_version_id: capturedVersion,
          stepUpId,
        });

        const data = await res.json();
        if (!res.ok) {
          if (data.error === 'config_version_conflict') {
            setError('Configuration was modified by another admin. Please reload the page.');
          } else {
            setError(data.error || data.message || 'Switch failed');
          }
          return;
        }

        if (data.version_id) setVersionId(data.version_id);
        setSuccess(`Switched ${capturedCode} to ${newGateway}`);
        await onSaved();
      };

      stepUpCallbackRef.current = onAuthorized;
      await stepUp.execute({
        actionType: 'provider_config',
        targetId: 'switch_provider',
        params: {
          action: 'switch_provider',
          country_code: capturedCode,
          new_gateway: newGateway,
          expected_version_id: capturedVersion,
        },
        description: `Switch ${capturedCode} payment gateway to ${newGateway}`,
        onAuthorized,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Switch failed');
      stepUp.reset();
    } finally {
      setSaving(false);
    }
  }

  const inputClass = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm outline-none focus:border-brand focus:ring-1 focus:ring-brand';
  const labelClass = 'block text-xs font-medium text-gray-600 mb-1';

  return (
    <div className="mt-8 rounded-xl border border-gray-200 bg-white p-6">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-2">
          <Settings className="w-5 h-5 text-brand" />
          <h3 className="text-lg font-semibold text-gray-900">Provider Configuration</h3>
        </div>
        <button
          onClick={loadVersion}
          disabled={loadingVersion}
          className="flex items-center gap-1.5 text-xs text-gray-500 hover:text-brand transition"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingVersion ? 'animate-spin' : ''}`} />
          Reload CAS
        </button>
      </div>

      {versionId && (
        <p className="text-xs text-gray-400 mb-4 font-mono">CAS version: {versionId.slice(0, 8)}...</p>
      )}

      {(error || (stepUp.state.phase === 'error' && stepUp.state.error)) && (
        <div className="flex items-center gap-2 mb-4 rounded-lg bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-700">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          {error || stepUp.state.error}
        </div>
      )}
      {success && (
        <div className="mb-4 rounded-lg bg-green-50 border border-green-200 px-4 py-3 text-sm text-green-700">
          {success}
        </div>
      )}

      {/* Country selector */}
      <div className="mb-6">
        <label className={labelClass}>Country</label>
        <select
          className={inputClass}
          aria-label="Provider country"
          value={selectedCode}
          onChange={e => { generationRef.current += 1; stepUpCallbackRef.current = null; stepUp.reset(); setSelectedCode(e.target.value); setError(null); setSuccess(null); }}
        >
          <option value="">Select a country...</option>
          {countries.map(c => (
            <option key={c.code} value={c.code}>{c.flag} {c.code} — {c.name}</option>
          ))}
        </select>
      </div>

      {selectedCountry && refsCountry === selectedCode && (
        <>
          {/* Active gateway badge */}
          <div className="mb-6">
            <span className="text-xs font-medium text-gray-500">Active Gateway: </span>
            <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${
              activeGateway === 'stripe' ? 'bg-purple-100 text-purple-700'
                : activeGateway === 'paystack' ? 'bg-yellow-100 text-yellow-700'
                  : activeGateway === 'flutterwave' ? 'bg-orange-100 text-orange-700'
                    : 'bg-gray-100 text-gray-600'
            }`}>
              {activeGateway}
            </span>
          </div>

          {/* Plan ref inputs */}
          <div className="space-y-4 mb-6">
            <h4 className="text-sm font-semibold text-gray-700">Flutterwave Plan Refs</h4>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>Growth Plan ID</label>
                <input className={inputClass} value={flwGrowthRef} onChange={e => setFlwGrowthRef(e.target.value)} placeholder="e.g. 243206" />
              </div>
              <div>
                <label className={labelClass}>Business Plan ID</label>
                <input className={inputClass} value={flwBusinessRef} onChange={e => setFlwBusinessRef(e.target.value)} placeholder="e.g. 243207" />
              </div>
            </div>

            <h4 className="text-sm font-semibold text-gray-700">Paystack Plan Refs</h4>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className={labelClass}>Growth Plan Code</label>
                <input className={inputClass} value={pskGrowthRef} onChange={e => setPskGrowthRef(e.target.value)} placeholder="e.g. PLN_abc123" />
              </div>
              <div>
                <label className={labelClass}>Business Plan Code</label>
                <input className={inputClass} value={pskBusinessRef} onChange={e => setPskBusinessRef(e.target.value)} placeholder="e.g. PLN_def456" />
              </div>
            </div>

            {activeGateway === 'paystack' && (
              <>
                <h4 className="text-sm font-semibold text-gray-700">Paystack Tier Prices (major units)</h4>
                <p className="text-xs text-gray-500 -mt-2 mb-1">Atomic cutover: prices update together with plan codes. Preflight verifies amounts match the Paystack plans.</p>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className={labelClass}>Growth Monthly Price ({selectedCountry?.currency_code})</label>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      className={inputClass}
                      value={pskGrowthPrice}
                      onChange={e => setPskGrowthPrice(e.target.value === '' ? '' : Number(e.target.value))}
                      placeholder="e.g. 49000"
                    />
                  </div>
                  <div>
                    <label className={labelClass}>Business Monthly Price ({selectedCountry?.currency_code})</label>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      className={inputClass}
                      value={pskBusinessPrice}
                      onChange={e => setPskBusinessPrice(e.target.value === '' ? '' : Number(e.target.value))}
                      placeholder="e.g. 99000"
                    />
                  </div>
                </div>
              </>
            )}

            <div>
              <h4 className="text-sm font-semibold text-gray-700">Stripe monthly catalog prices</h4>
              <div className="grid grid-cols-2 gap-4 mt-2">
                <label className={labelClass}>Pro Stripe Price ID
                  <input aria-label="Pro Stripe Price ID" disabled={activeGateway !== 'stripe' || !canMutate} className={inputClass} value={stripeGrowthRef}
                    onChange={e => { setStripeGrowthRef(e.target.value); setStripeEdited(prev => ({ ...prev, growth: true })); }} placeholder="price_..." />
                </label>
                <label className={labelClass}>Premium Stripe Price ID
                  <input aria-label="Premium Stripe Price ID" disabled={activeGateway !== 'stripe' || !canMutate} className={inputClass} value={stripeBusinessRef}
                    onChange={e => { setStripeBusinessRef(e.target.value); setStripeEdited(prev => ({ ...prev, business: true })); }} placeholder="price_..." />
                </label>
              </div>
              <p className="text-xs text-gray-500 mt-1">Prices are verified against this country's existing monthly pricing. Saving Stripe references does not change prices, fees or trials.</p>
            </div>
          </div>

          {/* Save refs button */}
          <div className="flex items-center gap-3 mb-6">
            <button
              onClick={handleSaveRefs}
              disabled={saving || (stepUp.isActive && stepUp.state.phase !== 'error') || !canMutate || !versionId || refsCountry !== selectedCode}
              className="flex items-center gap-2 rounded-xl bg-brand px-4 py-2.5 text-sm font-semibold text-white hover:bg-brand-600 transition disabled:opacity-50"
            >
              <Save className="w-4 h-4" />
              {saving ? 'Saving...' : 'Save Plan Refs'}
            </button>
          </div>

          {/* Switch gateway buttons */}
          <div className="border-t border-gray-200 pt-4">
            <h4 className="text-sm font-semibold text-gray-700 mb-3">Switch Gateway</h4>
            <div className="flex items-center gap-3">
              <button
                onClick={() => handleSwitchGateway('stripe')}
                disabled={saving || (stepUp.isActive && stepUp.state.phase !== 'error') || !canMutate || !versionId || activeGateway === 'stripe'}
                className="rounded-xl border border-purple-300 bg-purple-50 px-4 py-2 text-sm font-medium text-purple-700 hover:bg-purple-100 transition disabled:opacity-50"
              >
                Stripe
              </button>
              <button
                onClick={() => handleSwitchGateway('flutterwave')}
                disabled={saving || (stepUp.isActive && stepUp.state.phase !== 'error') || !canMutate || !versionId || activeGateway === 'flutterwave'}
                className="rounded-xl border border-orange-300 bg-orange-50 px-4 py-2 text-sm font-medium text-orange-700 hover:bg-orange-100 transition disabled:opacity-50"
              >
                Flutterwave
              </button>
              <button
                disabled
                className="rounded-xl border border-yellow-300 bg-yellow-50 px-4 py-2 text-sm font-medium text-yellow-700 opacity-50 cursor-not-allowed"
                title="Paystack switching not yet supported"
              >
                Paystack (disabled)
              </button>
            </div>
          </div>
        </>
      )}

      <StepUpDialog
        open={stepUp.state.phase === 'awaiting-code' || stepUp.state.phase === 'verifying'}
        description={stepUp.state.description} method={stepUp.state.method}
        error={stepUp.state.error}
        loading={stepUp.state.phase === 'verifying'}
        onSubmit={(code) => {
          if (stepUpCallbackRef.current) {
            if (flightRef.current) return;
            flightRef.current = true;
            setSaving(true);
            const callback = stepUpCallbackRef.current;
            void stepUp.submitCode(code, callback).finally(() => { flightRef.current = false; if (mountedRef.current) setSaving(false); });
          }
        }}
        onCancel={() => { generationRef.current += 1; stepUp.reset(); stepUpCallbackRef.current = null; }}
      />
    </div>
  );
}
function parseMinorInt(value: string): number | null {
  if (!value.trim()) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) return null;
  return n;
}

/** Strictly parse a positive (>0) minor-unit integer. */
function parsePositiveMinorInt(value: string): number | null {
  const n = parseMinorInt(value);
  if (n === null || n <= 0) return null;
  return n;
}

/** Serialize Admin messaging state into the RPC payload shape.
 *  Exported for testability — used by MessagingFinancialControls.handleSave. */
export function buildMessagingPayload(
  countries: CountryRow[],
  currencyState: Record<string, { spendCap: string; trialCredit: string; growthIncluded: string; businessIncluded: string; defaultCostMinor: string }>,
  countryState: Record<string, { rates: Record<string, string>; paystackGrowthPlan: string; paystackBusinessPlan: string }>,
) {
  const messagingPricing: Record<string, { rates: Record<string, Record<string, number>>; default_cost_minor?: number; default_spend_cap_minor: number }> = {};
  const trialCredit: Record<string, number> = {};
  const tierIncluded: Record<string, Record<string, number>> = { growth: {}, business: {} };

  const configuredCurrencies = new Set<string>();
  for (const [currency, cs] of Object.entries(currencyState)) {
    const cap = parsePositiveMinorInt(cs.spendCap);
    if (cap === null && cs.spendCap.trim()) {
      throw new Error(`${currency} Spend Cap: must be a positive integer (no decimals)`);
    }
    if (!cap) continue;

    configuredCurrencies.add(currency);
    // Preserve absence distinctly: '' (absent) → omit key; '0' → explicit 0; positive → exact value
    const dcmStr = cs.defaultCostMinor;
    const bucket: typeof messagingPricing[string] = { rates: {}, default_spend_cap_minor: cap };
    if (dcmStr.trim() !== '') {
      const dcm = parseMinorInt(dcmStr);
      if (dcm === null) throw new Error(`${currency} Default Cost: must be a non-negative integer (no decimals)`);
      bucket.default_cost_minor = dcm;
    }
    // If dcmStr is empty, default_cost_minor is omitted (absent preserved as absent)
    messagingPricing[currency] = bucket;

    const tc = parsePositiveMinorInt(cs.trialCredit);
    if (tc === null && cs.trialCredit.trim()) throw new Error(`${currency} Trial Credit: must be a positive integer (no decimals)`);
    if (tc) trialCredit[currency] = tc;

    const gi = parsePositiveMinorInt(cs.growthIncluded);
    if (gi === null && cs.growthIncluded.trim()) throw new Error(`${currency} Growth Included: must be a positive integer (no decimals)`);
    if (gi) tierIncluded.growth[currency] = gi;

    const bi = parsePositiveMinorInt(cs.businessIncluded);
    if (bi === null && cs.businessIncluded.trim()) throw new Error(`${currency} Business Included: must be a positive integer (no decimals)`);
    if (bi) tierIncluded.business[currency] = bi;
  }

  for (const c of countries) {
    if (!configuredCurrencies.has(c.currency_code)) continue;
    const cs = countryState[c.code];
    if (!cs) continue;
    const countryRateMap: Record<string, number> = {};
    for (const [cat, valStr] of Object.entries(cs.rates)) {
      if (!valStr.trim()) continue;
      const rate = parseMinorInt(valStr);
      if (rate === null) throw new Error(`${c.code} ${cat} rate: must be a non-negative integer (no decimals)`);
      countryRateMap[cat] = rate;
    }
    // Active markets require both utility AND marketing rates explicitly
    if (c.is_active) {
      if (countryRateMap.utility === undefined) {
        throw new Error(`${c.code}: Utility rate is required for active markets`);
      }
      if (countryRateMap.marketing === undefined) {
        throw new Error(`${c.code}: Marketing rate is required for active markets`);
      }
    }
    if (Object.keys(countryRateMap).length > 0) {
      messagingPricing[c.currency_code].rates[c.code] = countryRateMap;
    }
  }

  const paystackPlanCodes: Record<string, { growth: string; business: string }> = {};
  for (const c of countries) {
    if (c.payment_gateway !== 'paystack') continue;
    const cs = countryState[c.code];
    if (!cs?.paystackGrowthPlan && !cs?.paystackBusinessPlan) continue;
    if (!cs.paystackGrowthPlan || !cs.paystackBusinessPlan) {
      throw new Error(`${c.code}: Both Growth and Business Paystack plan codes are required`);
    }
    paystackPlanCodes[c.code] = { growth: cs.paystackGrowthPlan, business: cs.paystackBusinessPlan };
  }

  return { messagingPricing, trialCredit, tierIncluded, paystackPlanCodes };
}

/** A save replaces the whole messaging maps, but the form only has rows for currencies of listed
 *  countries. Copies every value of a currency in the loaded snapshot that no listed country uses
 *  (a hidden or removed market) into the payload unchanged, so saving never drops it.
 *  Returns the currencies it carried. Exported for testability. */
export function carryUnlistedCurrencies(
  countries: CountryRow[],
  snapshot: Record<string, unknown>,
  payload: Pick<ReturnType<typeof buildMessagingPayload>, 'messagingPricing' | 'trialCredit' | 'tierIncluded'>,
): string[] {
  const listed = new Set(countries.map(c => c.currency_code));
  const pricing = (snapshot.messaging_pricing ?? {}) as Record<string, typeof payload.messagingPricing[string]>;
  const trialCredit = (snapshot.trial_credit_minor_by_currency ?? {}) as Record<string, number>;
  const included = (snapshot.subscription_included_minor_by_tier_currency ?? {}) as Record<string, Record<string, number>>;
  const carried = new Set<string>();
  for (const [currency, bucket] of Object.entries(pricing)) {
    if (listed.has(currency)) continue;
    payload.messagingPricing[currency] = bucket;
    carried.add(currency);
  }
  for (const [currency, value] of Object.entries(trialCredit)) {
    if (listed.has(currency)) continue;
    payload.trialCredit[currency] = value;
    carried.add(currency);
  }
  for (const [tier, byCurrency] of Object.entries(included)) {
    for (const [currency, value] of Object.entries(byCurrency ?? {})) {
      if (listed.has(currency)) continue;
      (payload.tierIncluded[tier] ??= {})[currency] = value;
      carried.add(currency);
    }
  }
  return Array.from(carried);
}

/** Shows a smallest-unit amount as normal money (e.g. 600000 NGN -> ₦6,000.00) so a
 *  factor-of-100 slip is visible before saving. Display only; the saved value is unchanged. */
export function MinorAmountHint({ value, currency, locale }: { value: string; currency: string; locale?: string }) {
  const minor = parseMinorInt(value);
  if (minor === null) return null;
  let text: string;
  try {
    const format = new Intl.NumberFormat(locale || undefined, { style: 'currency', currency });
    const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
    text = format.format(minor / 10 ** digits);
  } catch {
    return null;
  }
  return <div className="mt-0.5 text-[11px] text-gray-500">= {text}</div>;
}

/** SMS is offered in these markets only (Owner decision 2026-11-18, #1131). */
const SMS_MARKETS = ['NG', 'GH'];

/** The merchant price per SMS page: the cost plus Waaiio's 20%, rounded up (as the database charges). */
export function SmsPriceHint({ value, currency, locale }: { value: string; currency: string; locale?: string }) {
  const cost = parseMinorInt(value);
  if (cost === null || cost <= 0) return null;
  const price = Math.ceil((cost * 12) / 10);
  let text: string;
  try {
    const format = new Intl.NumberFormat(locale || undefined, { style: 'currency', currency });
    const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
    text = format.format(price / 10 ** digits);
  } catch {
    return null;
  }
  return <div className="text-[11px] text-gray-500">Merchant pays {text}</div>;
}

/** Messaging Financial Controls — currency-scoped shared values + country-scoped rates/plan codes */
function MessagingFinancialControls({ countries, canMutate, onSaved }: { countries: CountryRow[]; canMutate: boolean; onSaved: () => Promise<void> }) {
  const [saving, setSaving] = useState(false);
  const [configVersionId, setConfigVersionId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const msgStepUp = useStepUp();
  const msgStepUpCallbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);
  // Currencies configured in the loaded snapshot. A save replaces the whole maps, so it must not
  // silently drop one of these (e.g. a cleared spend cap would remove that market's pricing and credit).
  const loadedCurrenciesRef = useRef<string[]>([]);
  const loadedSnapshotRef = useRef<Record<string, unknown>>({});

  // Country-scoped state: category rates + Paystack plan codes
  // rates keyed by category (utility, marketing, *, authentication, service)
  const [countryState, setCountryState] = useState<Record<string, {
    rates: Record<string, string>; paystackGrowthPlan: string; paystackBusinessPlan: string;
  }>>({});

  // Currency-scoped state: spend cap, trial credit, tier included, default cost (shared across countries with same currency)
  const [currencyState, setCurrencyState] = useState<Record<string, {
    spendCap: string; trialCredit: string; growthIncluded: string; businessIncluded: string;
    defaultCostMinor: string;
  }>>({});

  // Load current config via the admin server route (DB-authoritative version).
  // The save fully replaces the three messaging maps, so Save must only be possible after a
  // successful load for the current country list: never from a blank form built from a failed,
  // empty or out-of-order response (otherwise one save could erase every currency's settings).
  useEffect(() => {
    let cancelled = false;
    setConfigVersionId(null);
    if (countries.length === 0) return;
    (async () => {
      try {
        // D: the admin-only server route picks the version by DB clock_timestamp(), not browser Date
        const res = await adminApiGet('/api/admin/countries/messaging-config');
        const loaded = res.ok ? await res.json().catch(() => null) as { version?: { id: string; config_snapshot: Record<string, unknown> } | null } | null : null;
        if (cancelled) return;
        const ver = loaded?.version;
        if (!ver?.id || !ver.config_snapshot) {
          setError('Could not load the current messaging configuration. Reload the page before editing.');
          return;
        }

        const snapshot = ver.config_snapshot;
        loadedSnapshotRef.current = snapshot;
        loadedCurrenciesRef.current = Array.from(new Set([
          ...Object.keys((snapshot.messaging_pricing as Record<string, unknown> | undefined) ?? {}),
          ...Object.keys((snapshot.trial_credit_minor_by_currency as Record<string, unknown> | undefined) ?? {}),
        ]));
        const pricing = snapshot?.messaging_pricing as Record<string, { rates?: Record<string, Record<string, number>>; default_cost_minor?: number; default_spend_cap_minor?: number }> | undefined;
        const trialCredit = snapshot?.trial_credit_minor_by_currency as Record<string, number> | undefined;
        const included = snapshot?.subscription_included_minor_by_tier_currency as Record<string, Record<string, number>> | undefined;

        // Build currency-scoped state (one entry per unique currency)
        const currInit: typeof currencyState = {};
        const seenCurrencies = new Set<string>();
        for (const c of countries) {
          if (seenCurrencies.has(c.currency_code)) continue;
          seenCurrencies.add(c.currency_code);
          const bucket = pricing?.[c.currency_code];
          currInit[c.currency_code] = {
            spendCap: String(bucket?.default_spend_cap_minor ?? ''),
            trialCredit: String(trialCredit?.[c.currency_code] ?? ''),
            growthIncluded: String(included?.growth?.[c.currency_code] ?? ''),
            businessIncluded: String(included?.business?.[c.currency_code] ?? ''),
            defaultCostMinor: String(bucket?.default_cost_minor ?? ''),
          };
        }
        setCurrencyState(currInit);

        // Build country-scoped state — load all category-specific rates
        const ctryInit: typeof countryState = {};
        for (const c of countries) {
          const bucket = pricing?.[c.currency_code];
          const countryRates = bucket?.rates?.[c.code] as Record<string, number> | undefined;
          const rateStrings: Record<string, string> = {};
          if (countryRates) {
            for (const [cat, val] of Object.entries(countryRates)) {
              rateStrings[cat] = String(val);
            }
          }
          // Ensure utility and marketing always have editable entries
          if (!rateStrings.utility) rateStrings.utility = '';
          if (!rateStrings.marketing) rateStrings.marketing = '';
          const countryPricing = c.pricing as Record<string, Record<string, unknown>> | undefined;
          ctryInit[c.code] = {
            rates: rateStrings,
            paystackGrowthPlan: (countryPricing?.growth?.paystack_plan_code as string) ?? '',
            paystackBusinessPlan: (countryPricing?.business?.paystack_plan_code as string) ?? '',
          };
        }
        setCountryState(ctryInit);
        setError('');
        setConfigVersionId(ver.id);
      } catch {
        if (!cancelled) setError('Could not load the current messaging configuration. Reload the page before editing.');
      }
    })();
    return () => { cancelled = true; };
  }, [countries]);

  async function handleSaveMessagingConfig() {
    if (!canMutate || !configVersionId) return;
    setSaving(true); setError(''); setSuccess('');
    try {
      const { messagingPricing, trialCredit, tierIncluded } =
        buildMessagingPayload(countries, currencyState, countryState);
      const carried = carryUnlistedCurrencies(countries, loadedSnapshotRef.current, { messagingPricing, trialCredit, tierIncluded });
      const dropped = loadedCurrenciesRef.current.filter(c => !messagingPricing[c] && !carried.includes(c));
      if (dropped.length > 0) {
        throw new Error(`${dropped.join(', ')}: Spend Cap is required. Saving without it would remove that currency's message prices and credit.`);
      }

      const onAuthorized = async (stepUpId: string) => {
        const { data: sessionData } = await supabase.auth.getSession();
        const token = sessionData?.session?.access_token;
        if (!token) throw new Error('Session expired');
        const apiUrl = import.meta.env.VITE_API_URL || '';
        const res = await fetch(`${apiUrl}/api/admin/countries/messaging-config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            messagingPricing, trialCreditMinorByCurrency: trialCredit,
            subscriptionIncludedMinorByTierCurrency: tierIncluded,
            paystackPlanCodes: null, expectedVersionId: configVersionId,
            stepUpId,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          if (data.code === 'step_up_required') throw new Error('Step-up authorization failed');
          if (data.code === 'version_conflict') throw new Error('Configuration was modified by another admin. Please reload the page and try again.');
          throw new Error(data.error || 'Save failed');
        }
        setConfigVersionId(data.versionId);
        setSuccess('Messaging configuration saved successfully');
        await onSaved();
      };

      msgStepUpCallbackRef.current = onAuthorized;
      await msgStepUp.execute({
        actionType: 'messaging_config',
        targetId: 'messaging_bundle',
        params: {
          messaging_pricing: messagingPricing ?? null,
          trial_credit: trialCredit ?? null,
          subscription_included: tierIncluded ?? null,
          paystack_plan_codes: null,
          expected_version_id: configVersionId ?? null,
          description: null,
        },
        description: 'Save messaging financial configuration',
        onAuthorized,
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Save failed');
      msgStepUp.reset();
    } finally {
      setSaving(false);
    }
  }

  // Group countries by currency for display
  const currencyGroups: Record<string, CountryRow[]> = {};
  for (const c of countries) {
    if (!currencyGroups[c.currency_code]) currencyGroups[c.currency_code] = [];
    currencyGroups[c.currency_code].push(c);
  }

  const hasPaystack = countries.some(c => c.payment_gateway === 'paystack');

  return (
    <div className="mt-8 rounded-2xl border border-gray-200 bg-white p-6">
      <h3 className="text-lg font-bold text-gray-900 mb-1">Messaging Financial Controls</h3>
      <p className="text-sm text-gray-500 mb-4">Configure messaging rates, spend caps, trial credits, and tier included credits. Currency-scoped values are shared across all countries using that currency. Type every amount in the smallest unit of the currency (cents, kobo, pence): 500 means $5.00. The normal amount shows under each box. Saved atomically via versioned config.</p>

      {error && <div className="mb-4 rounded-lg bg-red-50 border border-red-200 p-3 text-sm text-red-700">{error}</div>}
      {success && <div className="mb-4 rounded-lg bg-green-50 border border-green-200 p-3 text-sm text-green-700">{success}</div>}

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200">
              <th className="py-2 text-left font-medium text-gray-500">Currency</th>
              <th className="px-2 py-2 text-left font-medium text-gray-500">Spend Cap</th>
              <th className="px-2 py-2 text-left font-medium text-gray-500">Trial Credit</th>
              <th className="px-2 py-2 text-left font-medium text-gray-500">Growth Incl.</th>
              <th className="px-2 py-2 text-left font-medium text-gray-500">Business Incl.</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {Object.entries(currencyGroups).map(([currency, cList]) => {
              const cs = currencyState[currency] || { spendCap: '', trialCredit: '', growthIncluded: '', businessIncluded: '' };
              const updateCurr = (field: string, value: string) => setCurrencyState(prev => ({ ...prev, [currency]: { ...cs, [field]: value } }));
              return (
                <tr key={currency}>
                  <td className="py-2 font-medium">
                    {currency} <span className="text-xs text-gray-400">({cList.map(c => c.code).join(', ')})</span>
                  </td>
                  <td className="px-2 py-2 align-top"><input type="text" inputMode="numeric" pattern="[0-9]*" aria-label={`${currency} spend cap`} className="w-24 rounded border border-gray-300 px-2 py-1 text-xs" value={cs.spendCap} onChange={e => updateCurr('spendCap', e.target.value)} disabled={!canMutate} /><MinorAmountHint value={cs.spendCap} currency={currency} locale={cList[0]?.currency_locale} /></td>
                  <td className="px-2 py-2 align-top"><input type="text" inputMode="numeric" pattern="[0-9]*" aria-label={`${currency} trial credit`} className="w-20 rounded border border-gray-300 px-2 py-1 text-xs" value={cs.trialCredit} onChange={e => updateCurr('trialCredit', e.target.value)} disabled={!canMutate} /><MinorAmountHint value={cs.trialCredit} currency={currency} locale={cList[0]?.currency_locale} /></td>
                  <td className="px-2 py-2 align-top"><input type="text" inputMode="numeric" pattern="[0-9]*" aria-label={`${currency} growth included credit`} className="w-20 rounded border border-gray-300 px-2 py-1 text-xs" value={cs.growthIncluded} onChange={e => updateCurr('growthIncluded', e.target.value)} disabled={!canMutate} /><MinorAmountHint value={cs.growthIncluded} currency={currency} locale={cList[0]?.currency_locale} /></td>
                  <td className="px-2 py-2 align-top"><input type="text" inputMode="numeric" pattern="[0-9]*" aria-label={`${currency} business included credit`} className="w-20 rounded border border-gray-300 px-2 py-1 text-xs" value={cs.businessIncluded} onChange={e => updateCurr('businessIncluded', e.target.value)} disabled={!canMutate} /><MinorAmountHint value={cs.businessIncluded} currency={currency} locale={cList[0]?.currency_locale} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <h4 className="text-sm font-semibold text-gray-700 mt-6 mb-3">Per-Country Rates & Plan Codes</h4>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200">
              <th className="py-2 text-left font-medium text-gray-500">Market</th>
              <th className="px-2 py-2 text-left font-medium text-gray-500">Currency</th>
              <th className="px-2 py-2 text-left font-medium text-gray-500">Utility Rate</th>
              <th className="px-2 py-2 text-left font-medium text-gray-500">Marketing Rate</th>
              <th className="px-2 py-2 text-left font-medium text-gray-500" title="Bot and other replies to a customer who messaged first. WhatsApp does not charge for these, so 0 means no charge (#1075)">Service Replies Rate</th>
              <th className="px-2 py-2 text-left font-medium text-gray-500" title="Used for any message without its own rate">All Other Messages Rate</th>
              <th className="px-2 py-2 text-left font-medium text-gray-500" title="What BulkSMS charges Waaiio per SMS page, VAT included, in this market's currency. Merchants pay this plus 20% (#1131). Empty means SMS is off for this market.">SMS Cost / Page</th>
              {hasPaystack && (
                <>
                  <th className="px-2 py-2 text-left font-medium text-gray-500">PS Growth Plan</th>
                  <th className="px-2 py-2 text-left font-medium text-gray-500">PS Business Plan</th>
                </>
              )}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {countries.map(c => {
              const cs = countryState[c.code] || { rates: { utility: '', marketing: '' }, paystackGrowthPlan: '', paystackBusinessPlan: '' };
              const updateRate = (cat: string, value: string) => setCountryState(prev => ({
                ...prev, [c.code]: { ...cs, rates: { ...cs.rates, [cat]: value } },
              }));
              const updateCtry = (field: string, value: string) => setCountryState(prev => ({ ...prev, [c.code]: { ...cs, [field]: value } }));
              return (
                <tr key={c.code} className={!c.is_active ? 'opacity-50' : ''}>
                  <td className="py-2 font-medium">{c.flag} {c.code}</td>
                  <td className="px-2 py-2 text-gray-500">{c.currency_code}</td>
                  <td className="px-2 py-2 align-top"><input type="text" inputMode="numeric" pattern="[0-9]*" aria-label={`${c.code} utility rate`} className="w-20 rounded border border-gray-300 px-2 py-1 text-xs" value={cs.rates.utility || ''} onChange={e => updateRate('utility', e.target.value)} disabled={!canMutate} /><MinorAmountHint value={cs.rates.utility || ''} currency={c.currency_code} locale={c.currency_locale} /></td>
                  <td className="px-2 py-2 align-top"><input type="text" inputMode="numeric" pattern="[0-9]*" aria-label={`${c.code} marketing rate`} className="w-20 rounded border border-gray-300 px-2 py-1 text-xs" value={cs.rates.marketing || ''} onChange={e => updateRate('marketing', e.target.value)} disabled={!canMutate} /><MinorAmountHint value={cs.rates.marketing || ''} currency={c.currency_code} locale={c.currency_locale} /></td>
                  <td className="px-2 py-2 align-top"><input type="text" inputMode="numeric" pattern="[0-9]*" aria-label={`${c.code} service replies rate`} className="w-20 rounded border border-gray-300 px-2 py-1 text-xs" value={cs.rates.service || ''} onChange={e => updateRate('service', e.target.value)} disabled={!canMutate} /><MinorAmountHint value={cs.rates.service || ''} currency={c.currency_code} locale={c.currency_locale} /></td>
                  <td className="px-2 py-2 align-top"><input type="text" inputMode="numeric" pattern="[0-9]*" aria-label={`${c.code} all other messages rate`} className="w-20 rounded border border-gray-300 px-2 py-1 text-xs" value={cs.rates['*'] || ''} onChange={e => updateRate('*', e.target.value)} disabled={!canMutate} /><MinorAmountHint value={cs.rates['*'] || ''} currency={c.currency_code} locale={c.currency_locale} /></td>
                  <td className="px-2 py-2 align-top">{SMS_MARKETS.includes(c.code) ? (<>
                    <input type="text" inputMode="numeric" pattern="[0-9]*" aria-label={`${c.code} SMS cost per page`} className="w-20 rounded border border-gray-300 px-2 py-1 text-xs" value={cs.rates.sms_cost || ''} onChange={e => updateRate('sms_cost', e.target.value)} disabled={!canMutate} />
                    <MinorAmountHint value={cs.rates.sms_cost || ''} currency={c.currency_code} locale={c.currency_locale} />
                    <SmsPriceHint value={cs.rates.sms_cost || ''} currency={c.currency_code} locale={c.currency_locale} />
                  </>) : <span className="text-gray-300" title="SMS is available in Nigeria and Ghana only">—</span>}</td>
                  {hasPaystack && (
                    <>
                      <td className="px-2 py-2">{c.payment_gateway === 'paystack' ? <input type="text" className="w-28 rounded border border-gray-200 bg-gray-50 px-2 py-1 text-xs text-gray-500" value={cs.paystackGrowthPlan} readOnly disabled title="Manage via Provider Configuration panel" /> : <span className="text-gray-300">—</span>}</td>
                      <td className="px-2 py-2">{c.payment_gateway === 'paystack' ? <input type="text" className="w-28 rounded border border-gray-200 bg-gray-50 px-2 py-1 text-xs text-gray-500" value={cs.paystackBusinessPlan} readOnly disabled title="Manage via Provider Configuration panel" /> : <span className="text-gray-300">—</span>}</td>
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="mt-4 flex items-center justify-between">
        <p className="text-xs text-gray-400">Config version: {configVersionId?.slice(0, 8) || 'none'}...</p>
        <button
          onClick={handleSaveMessagingConfig}
          disabled={saving || !canMutate || !configVersionId}
          className="flex items-center gap-2 rounded-xl bg-brand px-5 py-2.5 text-sm font-semibold text-white hover:bg-brand-600 transition disabled:opacity-50"
        >
          <CreditCard className="w-4 h-4" />
          {saving ? 'Saving...' : 'Save Messaging Config'}
        </button>
      </div>
      <StepUpDialog
        open={msgStepUp.state.phase === 'awaiting-code' || msgStepUp.state.phase === 'verifying'}
        description={msgStepUp.state.description} method={msgStepUp.state.method}
        error={msgStepUp.state.error}
        loading={msgStepUp.state.phase === 'verifying'}
        onSubmit={(code) => { if (msgStepUpCallbackRef.current) msgStepUp.submitCode(code, msgStepUpCallbackRef.current); }}
        onCancel={() => { msgStepUp.reset(); msgStepUpCallbackRef.current = null; }}
      />
    </div>
  );
}
