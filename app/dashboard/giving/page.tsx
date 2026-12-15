'use client';
import { PageHelp } from '@/components/dashboard/PageHelp';
import Link from 'next/link';

import { useEffect, useState, useCallback } from 'react';
import { StyledQRCode } from '@/components/ui/StyledQRCode';
import { useBusiness, useDashboard } from '@/components/dashboard/DashboardProvider';
import { createClient } from '@/lib/supabase/client';
import { PageHeader } from '@/components/dashboard/PageHeader';
import { PAGE_TOOLTIPS } from '@/lib/tooltips';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { buildGivingCategoryLink } from '@/lib/giving-category-link';
import { WhatsAppTitleHint } from '@/components/dashboard/WhatsAppTitleHint';


interface GivingCategory {
  id: string;
  name: string;
  description: string | null;
  price: number;
  price_is_variable: boolean;
  is_active: boolean;
  sort_order: number;
  billing_type: string;
  recurring_interval: string | null;
}

type View = 'list' | 'add' | 'edit';

export default function GivingPage() {
  const business = useBusiness();
  const { isImpersonating } = useDashboard();
  const [categories, setCategories] = useState<GivingCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<View>('list');
  const [saving, setSaving] = useState(false);
  const [shareOpenId, setShareOpenId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Form
  const [formId, setFormId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [fixedAmount, setFixedAmount] = useState(false);
  const [price, setPrice] = useState(0);
  const [isRecurring, setIsRecurring] = useState(false);
  const [interval, setInterval] = useState<'weekly' | 'monthly'>('monthly');

  const cc = (business.country_code || 'NG') as CountryCode;

  // Recurring eligibility: business must have recurring_enabled + effective recurring capability
  const recurringEligible = business.recurring_enabled && business.capabilities.includes('recurring');
  const recurringBlocked = !recurringEligible;
  const recurringBlockReason = !business.capabilities.includes('recurring')
    ? (business.selectedCapabilities?.includes('recurring')
      ? 'Recurring is paused due to your current plan. Upgrade to activate.'
      : 'Enable Recurring on the Capabilities page first.')
    : !business.recurring_enabled
      ? 'Enable Recurring Payments in Settings > Payments first.'
      : '';
  // Send the merchant to the page that can clear the block named above.
  const recurringFixHref = !business.capabilities.includes('recurring')
    ? (business.selectedCapabilities?.includes('recurring')
      ? '/dashboard/settings?tab=account'
      : '/dashboard/capabilities')
    : '/dashboard/settings?tab=payments&section=recurring';

  const fetchCategories = useCallback(async () => {
    const supabase = createClient();
    const { data } = await supabase
      .from('services')
      .select('id, name, description, price, price_is_variable, is_active, sort_order, billing_type, recurring_interval')
      .eq('business_id', business.id)
      .eq('service_type', 'giving')
      .is('deleted_at', null)
      .order('is_active', { ascending: false })
      .order('sort_order');
    setCategories(data || []);
    setLoading(false);
  }, [business.id]);

  useEffect(() => { fetchCategories(); }, [fetchCategories]);

  const resetForm = () => {
    setFormId(null); setName(''); setDescription(''); setFixedAmount(false); setPrice(0); setIsRecurring(false); setInterval('monthly');
  };

  const handleSave = async () => {
    if (!name.trim()) return;
    setSaving(true);

    try {
      const res = await fetch('/api/giving/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessId: business.id,
          serviceId: formId || undefined,
          name, description, fixedAmount, price, isRecurring, interval,
        }),
      });

      const result = await res.json();
      if (!res.ok || !result.success) {
        alert(result.message || 'Failed to save. Please try again.');
        setSaving(false);
        return;
      }
    } catch {
      alert('Failed to save. Please try again.');
      setSaving(false);
      return;
    }

    resetForm();
    setView('list');
    fetchCategories();
    setSaving(false);
  };

  const handleEdit = (cat: GivingCategory) => {
    setFormId(cat.id);
    setName(cat.name);
    setDescription(cat.description || '');
    setFixedAmount(!cat.price_is_variable);
    setPrice(cat.price);
    setIsRecurring(cat.billing_type === 'recurring' && recurringEligible);
    setInterval((cat.recurring_interval as 'weekly' | 'monthly') || 'monthly');
    setView('edit');
  };

  const handleToggleActive = async (id: string, currentActive: boolean) => {
    const supabase = createClient();
    const { error } = await supabase.from('services').update({ is_active: !currentActive }).eq('id', id);
    if (error) { alert('Failed to update. Please try again.'); return; }
    fetchCategories();
  };

  const handleDelete = async (id: string) => {
    if (!confirm('Delete this giving category?')) return;
    const supabase = createClient();
    const { error } = await supabase.from('services').update({ deleted_at: new Date().toISOString(), is_active: false }).eq('id', id);
    if (error) { alert('Failed to delete. Please try again.'); return; }
    fetchCategories();
  };

  // Stats
  const totalGiving = categories.length;

  const copyLink = (id: string, link: string) => {
    navigator.clipboard.writeText(link);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const downloadQr = (cat: GivingCategory) => {
    const canvas = document.getElementById(`giving-qr-${cat.id}`)?.querySelector('canvas');
    if (!canvas) return;
    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    const name = cat.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'giving';
    a.download = `${business.slug || 'giving'}-${name}-qr.png`;
    a.click();
  };

  if (view === 'add' || view === 'edit') {
    return (
      <div className="space-y-6">
        <PageHeader title={view === 'add' ? 'Add Giving Category' : 'Edit Giving Category'} />

        {isImpersonating && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-900/20 px-4 py-3 text-sm text-amber-800 dark:text-amber-300">
            You are viewing this business via admin impersonation. Changes cannot be saved. Sign in as the business owner to make edits.
          </div>
        )}

        <div className="rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 p-5 space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Category Name *</label>
            <input value={name} onChange={e => setName(e.target.value)} placeholder="e.g., Tithe, Offering, Building Fund" aria-describedby="giving-name-hint"
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100" />
            <WhatsAppTitleHint id="giving-name-hint" value={name} />
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Description (optional)</label>
            <input value={description} onChange={e => setDescription(e.target.value)} placeholder="Brief description"
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100" />
          </div>

          <div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={fixedAmount} onChange={e => setFixedAmount(e.target.checked)} className="rounded" />
              <span className="text-sm text-gray-700 dark:text-gray-300">Fixed amount (instead of members choosing their own amount)</span>
            </label>
            {fixedAmount && (
              <input type="number" value={price || ''} onChange={e => setPrice(Number(e.target.value))} placeholder="Amount"
                className="mt-2 w-40 rounded-lg border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100" />
            )}
          </div>

          <div>
            <label className={`flex items-center gap-2 ${recurringBlocked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}>
              <input type="checkbox" checked={isRecurring}
                onChange={e => { if (!recurringBlocked) setIsRecurring(e.target.checked); }}
                disabled={recurringBlocked}
                className="rounded" />
              <span className="text-sm text-gray-700 dark:text-gray-300">Recurring (auto-charge members on schedule)</span>
            </label>
            {recurringBlocked && (
              <div className="mt-1 text-xs text-amber-600 dark:text-amber-400"><p>{recurringBlockReason}</p><Link className="mt-2 inline-block font-medium underline" href={recurringFixHref}>Open recurring settings</Link></div>
            )}
            {isRecurring && !recurringBlocked && (
              <select value={interval} onChange={e => setInterval(e.target.value as 'weekly' | 'monthly')}
                className="mt-2 rounded-lg border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100">
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
              </select>
            )}
          </div>
        </div>

        <div className="flex gap-3">
          <button onClick={() => { resetForm(); setView('list'); }} className="px-4 py-2 border border-gray-300 rounded-lg text-sm">Cancel</button>
          <button onClick={handleSave} disabled={saving || !name.trim() || isImpersonating} className="px-6 py-2 bg-black text-white rounded-lg text-sm font-medium disabled:opacity-50">
            {saving ? 'Saving...' : view === 'add' ? 'Add Category' : 'Save Changes'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader title="Giving Categories" tooltip={PAGE_TOOLTIPS.giving} description="Manage tithes, offerings, and donations">
        {!isImpersonating && (
          <button onClick={() => { resetForm(); setView('add'); }}
            className="inline-flex items-center gap-1.5 px-4 py-2 bg-black text-white rounded-lg text-sm font-medium hover:bg-gray-800">
            <svg aria-hidden="true" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg>
            Add Giving Category
          </button>
        )}
      </PageHeader>

      <PageHelp
        pageKey="giving"
        title="Giving Categories"
        description="Set up the ways members can give, such as tithe or offering. Each category has a fixed amount or lets members choose. Share its link or QR code so members can give on WhatsApp."
      />

      {isImpersonating && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-900/20 px-4 py-3 text-sm text-amber-800 dark:text-amber-300">
          You are viewing this business via admin impersonation. Changes cannot be made in this mode. Sign in as the business owner to create or edit giving categories.
        </div>
      )}

      {loading ? (
        <div className="text-center py-12 text-gray-500">Loading...</div>
      ) : categories.length === 0 ? (
        <div className="rounded-lg border border-gray-200 bg-white p-12 text-center dark:border-gray-700 dark:bg-gray-800">
          <div className="text-4xl mb-4">🙏</div>
          <h3 className="text-lg font-medium text-gray-900 dark:text-gray-100 mb-1">No giving categories yet</h3>
          <p className="text-sm text-gray-500 mb-4">Add categories like Tithe, Offering, or Building Fund so members can give via WhatsApp.</p>
          {!isImpersonating && (
            <button onClick={() => { resetForm(); setView('add'); }}
              className="px-4 py-2 bg-black text-white rounded-lg text-sm font-medium">Add Category</button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {categories.map(cat => {
            const link = buildGivingCategoryLink(business.id, cat.id);
            return (
            <div key={cat.id} className={`rounded-lg border bg-white dark:bg-gray-800 p-4 ${cat.is_active ? 'border-gray-200 dark:border-gray-700' : 'border-gray-200 dark:border-gray-700 opacity-60'}`}>
            <div className="flex items-center justify-between">
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{cat.name}</h3>
                  {!cat.is_active && <span className="text-[10px] uppercase tracking-wide font-medium text-gray-400 bg-gray-100 dark:bg-gray-700 px-1.5 py-0.5 rounded">Inactive</span>}
                </div>
                <p className="text-xs text-gray-500 mt-0.5">
                  {cat.price_is_variable ? 'Members choose amount' : formatCurrency(cat.price, cc)}
                  {cat.billing_type === 'recurring' && ` · Recurring ${cat.recurring_interval}`}
                </p>
                {cat.billing_type === 'recurring' && recurringBlocked && cat.is_active && (
                  <p className="text-xs text-amber-600 dark:text-amber-400 mt-0.5">
                    Recurring is configured but not active. {recurringBlockReason}
                  </p>
                )}
                {cat.description && <p className="text-xs text-gray-400 mt-0.5">{cat.description}</p>}
              </div>
              <div className="flex items-center gap-3">
                {cat.is_active && (
                  <button
                    onClick={() => setShareOpenId(shareOpenId === cat.id ? null : cat.id)}
                    aria-expanded={shareOpenId === cat.id}
                    aria-controls={`giving-share-${cat.id}`}
                    aria-label={`Share ${cat.name}`}
                    className="text-xs text-brand hover:text-brand-600 font-medium"
                  >
                    Share
                  </button>
                )}
                {!isImpersonating && (
                  <>
                    <button
                      onClick={() => handleToggleActive(cat.id, cat.is_active)}
                      className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors ${cat.is_active ? 'bg-green-500' : 'bg-gray-300'}`}
                      title={cat.is_active ? 'Active — tap to disable' : 'Inactive — tap to enable'}
                    >
                      <span className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform mt-0.5 ${cat.is_active ? 'translate-x-4 ml-0.5' : 'translate-x-0.5'}`} />
                    </button>
                    <button onClick={() => handleEdit(cat)} className="text-xs text-blue-600 hover:text-blue-800 font-medium">Edit</button>
                    <button onClick={() => handleDelete(cat.id)} className="text-xs text-red-500 hover:text-red-700">Delete</button>
                  </>
                )}
              </div>
            </div>
            {cat.is_active && shareOpenId === cat.id && (
              <div id={`giving-share-${cat.id}`} className="mt-3 rounded-lg border border-brand/20 bg-brand-50/30 p-3 space-y-2">
                <p className="text-xs font-semibold text-brand uppercase">Share {cat.name}</p>
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                  <div id={`giving-qr-${cat.id}`} role="img" aria-label={`QR code for giving to ${cat.name}`} className="shrink-0 self-start rounded bg-white p-1.5 shadow-sm">
                    <StyledQRCode value={link} size={120} level="H" renderAs="canvas" resolution={1024} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-xs text-gray-600 dark:text-gray-400">Scanning or tapping opens WhatsApp and starts giving to {cat.name}. Members only enter the amount.</p>
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400 break-all">{link}</p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <button
                        onClick={() => downloadQr(cat)}
                        className="rounded border border-gray-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200"
                      >
                        Download PNG
                      </button>
                      <button
                        onClick={() => copyLink(cat.id, link)}
                        className="rounded bg-brand px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-brand-600"
                      >
                        {copiedId === cat.id ? 'Copied!' : 'Copy Link'}
                      </button>
                      <a href={`https://wa.me/?text=${encodeURIComponent(`Give to ${cat.name} at ${business.name}: ${link}`)}`} target="_blank" rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 rounded bg-[#25D366] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:opacity-85">
                        Share on WhatsApp
                      </a>
                    </div>
                  </div>
                </div>
              </div>
            )}
            </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
