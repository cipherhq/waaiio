'use client';
import { RECIPIENT_POLICY } from '@/lib/merchants/recipient-permission';


import { useEffect, useState } from 'react';
import { useBusiness } from '@/components/dashboard/DashboardProvider';
import { createClient } from '@/lib/supabase/client';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { canonicalPublicOrigin } from '@/lib/url';
import { PageHelp } from '@/components/dashboard/PageHelp';
import { ResponsiveTable } from '@/components/dashboard/ResponsiveTable';
import { SortableTh } from '@/components/dashboard/SortableTh';
import { sortTime, useTableSort } from '@/lib/table-sort';
import { PAID_BY_COLUMN_TITLE, paidByLabel } from '@/shared/donation-paid-by';

interface Campaign {
  id: string;
  title: string;
  description: string | null;
  goal_amount: number;
  raised_amount: number;
  currency: string;
  start_date: string | null;
  end_date: string | null;
  status: string;
  donor_count: number;
  min_donation: number | null;
  max_donation: number | null;
  allow_after_end_date: boolean;
  allow_after_goal_met: boolean;
  created_at: string;
}

interface Donation {
  id: string;
  /** The linked payment, for "Paid by"; null when the donation has no payment. */
  payment: { payment_method: string | null; gateway: string | null } | null;
  donor_name: string | null;
  donor_phone: string;
  amount: number;
  currency: string;
  status: string;
  reference_code: string;
  created_at: string;
}

type ViewMode = 'list' | 'add' | 'edit';

export default function CampaignsPage() {
  const business = useBusiness();
  const country = (business.country_code || 'NG') as CountryCode;
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [shareStatus, setShareStatus] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [view, setView] = useState<ViewMode>('list');
  const [donations, setDonations] = useState<Donation[]>([]);
  const [donationsLoading, setDonationsLoading] = useState(false);

  // Form state
  const [form, setForm] = useState({
    id: '',
    title: '',
    description: '',
    goal_amount: 0,
    start_date: '',
    end_date: '',
    status: 'active',
    raised_amount: 0,
    donor_count: 0,
    min_donation: null as number | null,
    max_donation: null as number | null,
    allow_after_end_date: true,
    allow_after_goal_met: true,
  });

  useEffect(() => {
    loadCampaigns();
  }, [business.id]);

  async function loadCampaigns() {
    try {
      setError(false);
      const supabase = createClient();
      const { data } = await supabase
        .from('campaigns')
        .select('*')
        .eq('business_id', business.id)
        .is('deleted_at', null)
        .order('created_at', { ascending: false });
      setCampaigns((data || []) as Campaign[]);
    } catch {
      setError(true);
    }
    setLoading(false);
  }

  async function copyDonationLink(campaignId: string) {
    try {
      await navigator.clipboard.writeText(`${canonicalPublicOrigin()}/donate/${campaignId}`);
      setShareStatus('Link copied.');
    } catch { setShareStatus('Unable to copy link.'); }
  }

  function openAdd() {
    setForm({
      id: '',
      title: '',
      description: '',
      goal_amount: 0,
      start_date: '',
      end_date: '',
      status: 'active',
      raised_amount: 0,
      donor_count: 0,
      min_donation: null,
      max_donation: null,
      allow_after_end_date: true,
      allow_after_goal_met: true,
    });
    setView('add');
  }

  async function loadDonations(campaignId: string) {
    setDonationsLoading(true);
    const supabase = createClient();
    const { data } = await supabase
      .from('campaign_donations')
      .select('id, donor_name, donor_phone, amount, currency, status, reference_code, created_at, payment:payments(payment_method, gateway)')
      .eq('campaign_id', campaignId)
      .order('created_at', { ascending: false })
      .limit(50);
    // payment_id is many-to-one, so PostgREST embeds one payment object (or null), not an array.
    setDonations((data || []) as unknown as Donation[]);
    setDonationsLoading(false);
  }

  function openEdit(campaign: Campaign) {
    setForm({
      id: campaign.id,
      title: campaign.title,
      description: campaign.description || '',
      goal_amount: campaign.goal_amount,
      start_date: campaign.start_date || '',
      end_date: campaign.end_date || '',
      status: campaign.status,
      raised_amount: campaign.raised_amount,
      donor_count: campaign.donor_count,
      min_donation: campaign.min_donation,
      max_donation: campaign.max_donation,
      allow_after_end_date: campaign.allow_after_end_date ?? true,
      allow_after_goal_met: campaign.allow_after_goal_met ?? true,
    });
    setView('edit');
    loadDonations(campaign.id);
  }

  async function handleSave() {
    if (!form.title.trim()) return;
    if (form.min_donation && form.max_donation && Number(form.min_donation) > Number(form.max_donation)) {
      alert('Minimum donation cannot be greater than maximum donation');
      return;
    }
    setSaving(true);
    setSaveError(null);
    const supabase = createClient();

    // Resolve currency from business country
    const { getCountry } = await import('@/lib/countries');
    const bizCurrency = getCountry(country)?.currency_code ?? 'NGN';

    const payload = {
      business_id: business.id,
      title: form.title.trim(),
      description: form.description.trim() || null,
      goal_amount: form.goal_amount,
      currency: bizCurrency,
      start_date: form.start_date || null,
      end_date: form.end_date || null,
      status: form.status,
      min_donation: form.min_donation && form.min_donation > 0 ? form.min_donation : null,
      max_donation: form.max_donation && form.max_donation > 0 ? form.max_donation : null,
      allow_after_end_date: form.allow_after_end_date,
      allow_after_goal_met: form.allow_after_goal_met,
    };

    let writeError: { code?: string; message?: string } | null = null;
    if (view === 'add') {
      const { error } = await supabase.from('campaigns').insert(payload);
      writeError = error;
    } else {
      const { error } = await supabase.from('campaigns').update(payload).eq('id', form.id);
      writeError = error;
    }

    if (writeError) {
      // Toggle columns may not exist if Migration 199 hasn't been applied.
      // Narrow check: only retry when the error specifically mentions the toggle columns.
      const { isToggleColumnMissing } = await import('@/lib/utils/campaign-column-fallback');
      const isColumnMissing = isToggleColumnMissing(writeError);
      if (isColumnMissing) {
        const { allow_after_end_date: _a, allow_after_goal_met: _b, ...legacyPayload } = payload;
        let retryError: { code?: string; message?: string } | null = null;
        if (view === 'add') {
          const { error } = await supabase.from('campaigns').insert(legacyPayload);
          retryError = error;
        } else {
          const { error } = await supabase.from('campaigns').update(legacyPayload).eq('id', form.id);
          retryError = error;
        }
        if (retryError) {
          setSaving(false);
          setSaveError(`Failed to save campaign: ${retryError.message}`);
          return;
        }
        // Saved without toggles — warn but proceed
        setSaving(false);
        setSaveError(null);
        setView('list');
        loadCampaigns();
        alert('Campaign saved, but "Allow after end date" and "Allow after goal met" settings could not be saved. A database update is required to enable these settings.');
        return;
      }
      // Unrelated error — do not navigate away
      setSaving(false);
      setSaveError(`Failed to save campaign: ${writeError.message}`);
      return;
    }

    setSaving(false);
    setView('list');
    loadCampaigns();
  }

  async function handleDelete() {
    if (!form.id || !confirm('Delete this campaign? Donation history and payment records will be preserved for audit purposes.')) return;
    const supabase = createClient();
    await supabase.from('campaigns').update({ deleted_at: new Date().toISOString() }).eq('id', form.id);
    setView('list');
    loadCampaigns();
  }

  const donationSort = useTableSort(donations, {
    donor: d => d.donor_name || 'Anonymous',
    amount: d => d.amount,
    status: d => d.status,
    paid_by: d => paidByLabel(d.payment),
    date: d => sortTime(d.created_at),
  });

  if (loading) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
      </div>
    );
  }

  // ═══════════════════════════════════════════
  // ADD / EDIT — Full-page two-column form
  // ═══════════════════════════════════════════
  if (view === 'add' || view === 'edit') {
    return (
      <div>
        {/* Header */}
        <div className="flex items-center gap-3">
          <button
            onClick={() => setView('list')}
            className="rounded-lg p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-600"
          >
            <svg aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
          </button>
          <h1 className="text-xl font-bold text-gray-900">
            {view === 'add' ? 'New Campaign' : 'Edit Campaign'}
          </h1>
        </div>

        <div className="mt-5 grid gap-6 lg:grid-cols-[1fr_280px]">
          {/* Left column: Main fields */}
          <div className="space-y-4">
            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700">
                Campaign Title <span className="text-red-400">*</span>
              </label>
              <input
                type="text"
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                placeholder="e.g. Building Fund 2024"
                className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand"
                autoFocus
              />
            </div>

            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700">Description</label>
              <textarea
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                rows={3}
                placeholder="Describe the purpose and goals of this campaign..."
                className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand"
              />
            </div>

            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700">Goal Amount</label>
              <input
                type="number"
                min={0}
                value={form.goal_amount || ''}
                onChange={(e) => setForm({ ...form, goal_amount: Number(e.target.value) })}
                placeholder="Enter amount"
                className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand"
              />
              <p className="mt-1 text-xs text-gray-400">Leave at 0 for open-ended campaigns with no target</p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">Minimum Donation</label>
                <input
                  type="number"
                  min={0}
                  value={form.min_donation ?? ''}
                  onChange={(e) => setForm({ ...form, min_donation: e.target.value ? Number(e.target.value) : null })}
                  placeholder="No minimum"
                  className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand"
                />
                <p className="mt-0.5 text-xs text-gray-400">Leave blank for no limits</p>
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">Maximum Donation</label>
                <input
                  type="number"
                  min={0}
                  value={form.max_donation ?? ''}
                  onChange={(e) => setForm({ ...form, max_donation: e.target.value ? Number(e.target.value) : null })}
                  placeholder="No maximum"
                  className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand"
                />
                <p className="mt-0.5 text-xs text-gray-400">Leave blank for no limits</p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">Start Date</label>
                <input
                  type="date"
                  value={form.start_date}
                  onChange={(e) => setForm({ ...form, start_date: e.target.value })}
                  className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand"
                />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">End Date</label>
                <input
                  type="date"
                  value={form.end_date}
                  onChange={(e) => setForm({ ...form, end_date: e.target.value })}
                  className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand"
                />
              </div>
            </div>

            {/* Edit mode: show raised amount, donor count, and donations list */}
            {view === 'edit' && (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="rounded-lg border border-gray-100 bg-gray-50 p-4">
                    <p className="text-xs font-medium uppercase tracking-wide text-gray-400">Raised</p>
                    <p className="mt-1 text-lg font-bold text-gray-900">
                      {formatCurrency(form.raised_amount, country)}
                    </p>
                  </div>
                  <div className="rounded-lg border border-gray-100 bg-gray-50 p-4">
                    <p className="text-xs font-medium uppercase tracking-wide text-gray-400">Donors</p>
                    <p className="mt-1 text-lg font-bold text-gray-900">
                      {form.donor_count}
                    </p>
                  </div>
                </div>

                {/* Donations list */}
                <div>
                  <p className="mb-2 text-sm font-semibold text-gray-700">Recent Donations</p>
                  {donationsLoading ? (
                    <div className="flex justify-center py-6">
                      <div className="h-6 w-6 animate-spin rounded-full border-2 border-brand border-t-transparent" />
                    </div>
                  ) : donations.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-gray-200 py-6 text-center text-xs text-gray-400">
                      No donations yet
                    </p>
                  ) : (
                    <ResponsiveTable>
                      <table className="w-full text-sm">
                        <thead className="border-b border-gray-100 bg-gray-50">
                          <tr>
                            <SortableTh {...donationSort.sortProps('donor')} scope="col" className="px-3 py-2 text-left text-xs font-medium text-gray-500">Donor</SortableTh>
                            <SortableTh {...donationSort.sortProps('amount')} scope="col" className="px-3 py-2 text-right text-xs font-medium text-gray-500">Amount</SortableTh>
                            <SortableTh {...donationSort.sortProps('status')} scope="col" className="hidden sm:table-cell px-3 py-2 text-left text-xs font-medium text-gray-500">Status</SortableTh>
                            <SortableTh {...donationSort.sortProps('paid_by')} scope="col" className="hidden sm:table-cell px-3 py-2 text-left text-xs font-medium text-gray-500">{PAID_BY_COLUMN_TITLE}</SortableTh>
                            <SortableTh {...donationSort.sortProps('date')} scope="col" className="hidden sm:table-cell px-3 py-2 text-left text-xs font-medium text-gray-500">Date</SortableTh>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-50">
                          {donationSort.sorted.map(d => (
                            <tr key={d.id}>
                              <td className="px-3 py-2">
                                <p className="font-medium text-gray-900">{d.donor_name || 'Anonymous'}</p>
                                <p className="text-xs text-gray-400">{d.donor_phone}</p>
                                <p className="sm:hidden text-xs text-gray-500">{PAID_BY_COLUMN_TITLE}: {paidByLabel(d.payment)}</p>
                                <span className={`sm:hidden mt-1 inline-block rounded-full px-2 py-0.5 text-xs font-medium ${
                                  d.status === 'success' ? 'bg-green-100 text-green-700' :
                                  d.status === 'confirmed' ? 'bg-green-100 text-green-700' :
                                  d.status === 'pending' ? 'bg-yellow-100 text-yellow-700' :
                                  'bg-gray-100 text-gray-600'
                                }`}>
                                  {d.status}
                                </span>
                              </td>
                              <td className="px-3 py-2 text-right font-medium text-gray-900">
                                {formatCurrency(d.amount, country)}
                              </td>
                              <td className="hidden sm:table-cell px-3 py-2">
                                <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${
                                  d.status === 'success' ? 'bg-green-100 text-green-700' :
                                  d.status === 'confirmed' ? 'bg-green-100 text-green-700' :
                                  d.status === 'pending' ? 'bg-yellow-100 text-yellow-700' :
                                  'bg-gray-100 text-gray-600'
                                }`}>
                                  {d.status}
                                </span>
                              </td>
                              <td className="hidden sm:table-cell px-3 py-2 text-xs text-gray-600 whitespace-nowrap">
                                {paidByLabel(d.payment)}
                              </td>
                              <td className="hidden sm:table-cell px-3 py-2 text-xs text-gray-500 whitespace-nowrap">
                                {new Date(d.created_at).toLocaleDateString()}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </ResponsiveTable>
                  )}
                </div>
              </>
            )}
          </div>

          {/* Right column: Settings */}
          <div className="space-y-3">
            <p className="text-xs font-medium uppercase tracking-wide text-gray-400">Settings</p>

            <ToggleRow
              label="Active"
              description="Campaign is visible and accepting donations"
              checked={form.status === 'active'}
              onChange={(v) => setForm({ ...form, status: v ? 'active' : 'paused' })}
            />

            <ToggleRow
              label="Allow after end date"
              description="Keep accepting donations after the end date"
              checked={form.allow_after_end_date}
              onChange={(v) => setForm({ ...form, allow_after_end_date: v })}
            />

            <ToggleRow
              label="Allow after goal met"
              description="Keep accepting donations after the goal is reached"
              checked={form.allow_after_goal_met}
              onChange={(v) => setForm({ ...form, allow_after_goal_met: v })}
            />
          </div>
        </div>

        {/* Save error banner */}
        {saveError && (
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {saveError}
          </div>
        )}

        {/* Save / Cancel / Delete footer */}
        <div className="mt-6 flex gap-3 border-t border-gray-100 pt-4">
          <button
            onClick={handleSave}
            disabled={saving || !form.title.trim()}
            className="rounded-lg bg-brand px-6 py-2.5 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-50"
          >
            {saving ? 'Saving...' : view === 'add' ? 'Create Campaign' : 'Save Changes'}
          </button>
          <button
            onClick={() => setView('list')}
            className="rounded-lg border border-gray-200 px-4 py-2.5 text-sm font-medium text-gray-600 hover:bg-gray-50"
          >
            Cancel
          </button>
          {view === 'edit' && (
            <button
              onClick={handleDelete}
              className="ml-auto rounded-lg px-4 py-2.5 text-sm font-medium text-red-500 hover:bg-red-50"
            >
              Delete Campaign
            </button>
          )}
        </div>
      </div>
    );
  }

  // ═══════════════════════════════════════════
  // CAMPAIGN LIST
  // ═══════════════════════════════════════════
  return (
    <div>
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Campaigns</h1>
          <p className="mt-1 text-sm text-gray-500">
            Create and manage crowdfunding campaigns
          </p>
        </div>
        <button
          onClick={openAdd}
          className="rounded-lg bg-brand px-4 py-2.5 text-sm font-semibold text-white hover:bg-brand-600"
        >
          + New Campaign
        </button>
      </div>

      <p className="mt-3 text-sm text-amber-700">{RECIPIENT_POLICY}</p>
        <PageHelp
        pageKey="campaigns"
        title="Campaigns"
        description="Run fundraising campaigns with goals and progress tracking. Set donation limits, track donors, and manage your fundraising efforts."
      />

      {error && (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 dark:bg-red-900/20 dark:border-red-800 px-4 py-3 text-sm text-red-700 dark:text-red-400">
          Something went wrong loading data. <button onClick={() => { setError(false); loadCampaigns(); }} className="font-medium underline hover:no-underline">Try again</button>
        </div>
      )}

      {campaigns.length === 0 ? (
        <div className="mt-8 rounded-xl border border-dashed border-gray-200 p-12 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-gray-50">
            <svg aria-hidden="true" className="h-6 w-6 text-gray-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z" />
            </svg>
          </div>
          <p className="mt-3 text-sm text-gray-500">No campaigns yet</p>
          <p className="mt-1 text-xs text-gray-400">Create a campaign to start receiving donations</p>
          <button
            onClick={openAdd}
            className="mt-4 rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-600"
          >
            + New Campaign
          </button>
        </div>
      ) : (
        <div className="mt-6 space-y-3">
          <p role="status" className="text-sm text-gray-600">{shareStatus}</p>
          {campaigns.map((campaign) => {
            const progress = campaign.goal_amount > 0
              ? Math.min(100, Math.round((campaign.raised_amount / campaign.goal_amount) * 100))
              : 0;

            return (
              <div
                key={campaign.id}
                onClick={() => openEdit(campaign)}
                className="cursor-pointer rounded-xl border border-gray-100 bg-white p-5 transition hover:shadow-sm"
              >
                <div className="flex items-start justify-between">
                  <div className="min-w-0 flex-1 pr-4">
                    <h3 className="text-sm font-semibold text-gray-900">{campaign.title}</h3>
                    {campaign.description && (
                      <p className="mt-0.5 text-xs text-gray-500 line-clamp-2">{campaign.description}</p>
                    )}
                  </div>
                  <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${
                    campaign.status === 'active' ? 'bg-green-100 text-green-700' :
                    campaign.status === 'completed' ? 'bg-blue-100 text-blue-700' :
                    'bg-gray-100 text-gray-700'
                  }`}>
                    {campaign.status}
                  </span>
                </div>

                {campaign.goal_amount > 0 && (
                  <div className="mt-3">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-gray-900">
                        {formatCurrency(campaign.raised_amount, country)} raised
                      </span>
                      <span className="text-gray-500">
                        of {formatCurrency(campaign.goal_amount, country)} goal
                      </span>
                    </div>
                    <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-gray-100">
                      <div
                        className="h-full rounded-full bg-brand transition-all"
                        style={{ width: `${progress}%` }}
                      />
                    </div>
                  </div>
                )}

                <div className="mt-4 flex flex-wrap gap-3" onClick={event => event.stopPropagation()}>
                  <button type="button" className="min-h-11 rounded-lg border px-3 text-sm" onClick={() => copyDonationLink(campaign.id)}>Copy donation link</button>
                  <a className="inline-flex min-h-11 items-center rounded-lg border px-3 text-sm" target="_blank" rel="noopener noreferrer"
                    href={`https://wa.me/?text=${encodeURIComponent(`${canonicalPublicOrigin()}/donate/${campaign.id}`)}`}>Share on WhatsApp</a>
                </div>

                <div className="mt-3 flex items-center gap-4 text-xs text-gray-500">
                  <span>{campaign.donor_count} donors</span>
                  {campaign.end_date && (
                    <span>Ends {new Date(campaign.end_date).toLocaleDateString()}</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ── Reusable toggle row ──
function ToggleRow({ label, description, checked, onChange }: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between rounded-lg border border-gray-100 bg-white p-3">
      <div className="mr-3">
        <p className="text-sm font-medium text-gray-800">{label}</p>
        <p className="text-xs text-gray-400">{description}</p>
      </div>
      <button
        type="button"
        onClick={() => onChange(!checked)}
        className={`relative h-6 w-11 shrink-0 rounded-full transition ${checked ? 'bg-brand' : 'bg-gray-200'}`}
      >
        <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: checked ? '22px' : '2px' }} />
      </button>
    </div>
  );
}
