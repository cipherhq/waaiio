import { useEffect, useState } from 'react';
import { adminApiFetch, adminApiPut } from '@/lib/adminApi';

/**
 * #1641 F31: the Ace drafts switches, monthly drafts per plan and model prices.
 * Saved through /api/admin/platform-settings, which checks the shape and the
 * ranges server side (0–10000 whole drafts, no unlimited). Missing or broken
 * setting = Ace drafts off for merchants.
 */
const KEY = 'ace_drafts';
const MODEL = 'claude-haiku-4-5-20251001';
const PLANS = [{ id: 'free', label: 'Starter' }, { id: 'growth', label: 'Pro' }, { id: 'business', label: 'Premium' }] as const;
const SKILLS = [{ id: 'custom_flow', label: 'Custom flow' }, { id: 'broadcast_message', label: 'Broadcast message' }] as const;
type PlanId = (typeof PLANS)[number]['id'];
type SkillId = (typeof SKILLS)[number]['id'];

interface SkillState { enabled: boolean; plans: PlanId[]; countries: string }
interface FormState {
  enabled: boolean;
  skills: Record<SkillId, SkillState>;
  limits: Record<PlanId, string>;
  priceIn: string;
  priceOut: string;
}

function fromValue(value: unknown): FormState {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, any>;
  const skill = (id: SkillId): SkillState => {
    const s = v.skills?.[id] ?? {};
    return { enabled: s.enabled === true, plans: Array.isArray(s.plans) ? s.plans : [], countries: Array.isArray(s.countries) ? s.countries.join(', ') : '' };
  };
  const limit = (id: PlanId, fallback: number) => String(Number.isInteger(v.monthly_limits?.[id]) ? v.monthly_limits[id] : fallback);
  const price = v.prices?.[MODEL] ?? {};
  return {
    enabled: v.enabled === true,
    skills: { custom_flow: skill('custom_flow'), broadcast_message: skill('broadcast_message') },
    limits: { free: limit('free', 3), growth: limit('growth', 30), business: limit('business', 100) },
    priceIn: typeof price.input === 'number' ? String(price.input) : '',
    priceOut: typeof price.output === 'number' ? String(price.output) : '',
  };
}

function toValue(form: FormState): { value?: Record<string, unknown>; problem?: string } {
  const monthly_limits: Record<string, number> = {};
  for (const plan of PLANS) {
    const n = Number(form.limits[plan.id]);
    if (!/^\d+$/.test(form.limits[plan.id].trim()) || n > 10000) return { problem: 'Monthly drafts must be whole numbers from 0 to 10000.' };
    monthly_limits[plan.id] = n;
  }
  const skills: Record<string, unknown> = {};
  for (const s of SKILLS) {
    const countries = form.skills[s.id].countries.split(',').map(c => c.trim().toUpperCase()).filter(Boolean);
    if (countries.some(c => !/^[A-Z]{2}$/.test(c))) return { problem: 'Countries are two-letter codes, such as NG, GH.' };
    skills[s.id] = { enabled: form.skills[s.id].enabled, plans: form.skills[s.id].plans, countries };
  }
  const value: Record<string, unknown> = { enabled: form.enabled, skills, monthly_limits };
  if (form.priceIn.trim() || form.priceOut.trim()) {
    const input = Number(form.priceIn), output = Number(form.priceOut);
    if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0 || !form.priceIn.trim() || !form.priceOut.trim()) {
      return { problem: 'Enter both prices as numbers, or leave both empty.' };
    }
    value.prices = { [MODEL]: { input, output } };
  }
  return { value };
}

export function AceDraftsCard({ current, exists, onSaved }: { current: unknown; exists: boolean; onSaved: () => void }) {
  const [form, setForm] = useState<FormState>(() => fromValue(current));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => { setForm(fromValue(current)); }, [current]);

  const setSkill = (id: SkillId, patch: Partial<SkillState>) => setForm(f => ({ ...f, skills: { ...f.skills, [id]: { ...f.skills[id], ...patch } } }));

  async function save() {
    const { value, problem } = toValue(form);
    if (!value) { setMessage(problem ?? ''); return; }
    setSaving(true); setMessage('');
    try {
      const res = exists
        ? await adminApiPut('/api/admin/platform-settings', { key: KEY, value })
        : await adminApiFetch('/api/admin/platform-settings', { key: KEY, value, description: 'Ace drafts switches, monthly drafts per plan and model prices (#1641).' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) { setMessage(body.error || 'Failed to save.'); return; }
      setMessage('Saved.');
      onSaved();
    } catch (error) {
      setMessage((error as Error).message || 'Failed to save.');
    } finally { setSaving(false); }
  }

  const input = 'mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm';
  return <section aria-labelledby="ace-drafts-heading" className="mt-6 rounded-xl border border-gray-200 bg-white p-6">
    <h2 id="ace-drafts-heading" className="text-lg font-semibold text-gray-900">Ace drafts</h2>
    <label className="mt-3 flex items-center gap-2 text-sm font-medium text-gray-800">
      <input type="checkbox" className="h-4 w-4" checked={form.enabled} onChange={e => setForm(f => ({ ...f, enabled: e.target.checked }))} /> On
    </label>
    <div className="mt-4 grid gap-4 md:grid-cols-2">
      {SKILLS.map(s => <fieldset key={s.id} className="rounded-lg border border-gray-200 p-3">
        <legend className="px-1 text-sm font-semibold text-gray-900">{s.label}</legend>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.skills[s.id].enabled} onChange={e => setSkill(s.id, { enabled: e.target.checked })} /> On</label>
        <div className="mt-2 flex flex-wrap gap-3 text-sm">
          {PLANS.map(p => <label key={p.id} className="flex items-center gap-1">
            <input type="checkbox" checked={form.skills[s.id].plans.includes(p.id)}
              onChange={e => setSkill(s.id, { plans: e.target.checked ? [...form.skills[s.id].plans, p.id] : form.skills[s.id].plans.filter(x => x !== p.id) })} />{p.label}
          </label>)}
        </div>
        <label className="mt-2 block text-sm text-gray-700">Countries (empty = all)
          <input className={input} value={form.skills[s.id].countries} placeholder="NG, GH" onChange={e => setSkill(s.id, { countries: e.target.value })} />
        </label>
      </fieldset>)}
    </div>
    <fieldset className="mt-4">
      <legend className="text-sm font-semibold text-gray-900">Monthly Ace drafts per plan</legend>
      <div className="mt-2 grid gap-3 sm:grid-cols-3">
        {PLANS.map(p => <label key={p.id} className="text-sm text-gray-700">{p.label}
          <input className={input} inputMode="numeric" value={form.limits[p.id]} onChange={e => setForm(f => ({ ...f, limits: { ...f.limits, [p.id]: e.target.value } }))} />
        </label>)}
      </div>
    </fieldset>
    <fieldset className="mt-4">
      <legend className="text-sm font-semibold text-gray-900">Price per million tokens (input/output)</legend>
      <div className="mt-2 grid gap-3 sm:grid-cols-2">
        <label className="text-sm text-gray-700">Input (USD)<input className={input} inputMode="decimal" value={form.priceIn} onChange={e => setForm(f => ({ ...f, priceIn: e.target.value }))} /></label>
        <label className="text-sm text-gray-700">Output (USD)<input className={input} inputMode="decimal" value={form.priceOut} onChange={e => setForm(f => ({ ...f, priceOut: e.target.value }))} /></label>
      </div>
      <p className="mt-1 text-xs text-gray-500">Model: {MODEL}</p>
    </fieldset>
    <div className="mt-4 flex items-center gap-3">
      <button type="button" disabled={saving} onClick={() => void save()} className="rounded-xl bg-brand px-4 py-2.5 text-sm font-bold text-white hover:bg-brand-600 disabled:opacity-50">{saving ? 'Saving...' : 'Save Ace drafts'}</button>
      {message && <p role="status" className="text-sm text-gray-700">{message}</p>}
    </div>
  </section>;
}
