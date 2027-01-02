'use client';

import { useEffect, useState, useCallback } from 'react';
import { useBusiness, type Business } from '@/components/dashboard/DashboardProvider';
import { PageHelp } from '@/components/dashboard/PageHelp';
import { isWebShopOff } from '@/lib/shop/shop-eligibility';
import { storedPaymentChannels, withAlwaysOnPaystackChannels } from '@/lib/payments/payment-channels';
import { ALL_CHANNELS, CHANNEL_CONFIG, type PaymentChannel } from '@/lib/payments/payment-channel-config';

interface FAQ {
  id: string;
  business_id: string;
  question: string;
  answer: string;
  keywords: string[];
  sort_order: number;
  is_active: boolean;
  hit_count: number;
  created_at: string;
}

/** A suggested FAQ, filled from the shop's own settings when the card is shown (#1723 F23). */
interface SuggestedFaq {
  key: 'hours' | 'location' | 'payment';
  question: string;
  answer: string;
}

const WEEK_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

const CHANNEL_NAMES: Record<PaymentChannel, string> = {
  card: 'card',
  bank_transfer: 'bank transfer',
  ussd: 'USSD',
  qr: 'QR code',
  mobile_money: 'mobile money',
};

/** Same condition that shows "Accepted Payment Methods" in Settings → Payments. */
const PAYMENT_CAPABILITIES = ['payment', 'ordering', 'ticketing', 'crowdfunding'];

/** "a", "a or b", "a, b or c". */
function joinWithOr(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;
}

/** One line per day, Monday to Sunday; a day missing from the settings is left out. */
function hoursAnswer(hours: Record<string, { open?: string; close?: string; closed?: boolean }> | null): string | null {
  if (!hours || Object.keys(hours).length === 0) return null;
  const lines = WEEK_DAYS.filter(day => hours[day]).map(day => {
    const schedule = hours[day];
    const name = day.charAt(0).toUpperCase() + day.slice(1);
    return schedule.closed ? `${name}: Closed` : `${name}: ${schedule.open} - ${schedule.close}`;
  });
  return lines.length > 0 ? lines.join('\n') : null;
}

function locationAnswer(address: string | null | undefined, city: string | null | undefined): string | null {
  const place = (address || '').trim();
  if (!place) return null;
  const town = (city || '').trim();
  const withCity = town && !place.toLowerCase().includes(town.toLowerCase());
  return withCity ? `We are located at ${place}, ${town}.` : `We are located at ${place}.`;
}

/** The methods the shop's Payments tab shows as ticked for its country, in the tab's order. */
function paymentAnswer(paymentChannels: unknown, countryCode: string | null | undefined): string | null {
  const country = countryCode || 'NG';
  const stored = withAlwaysOnPaystackChannels(storedPaymentChannels(paymentChannels));
  const ticked = new Set<string>(stored ?? ALL_CHANNELS);
  const names = CHANNEL_CONFIG
    .filter(ch => (ch.countries === null || ch.countries.includes(country)) && ticked.has(ch.id))
    .map(ch => CHANNEL_NAMES[ch.id]);
  return names.length > 0 ? `You can pay by ${joinWithOr(names)}.` : null;
}

function buildSuggestedFaqs(business: Business): SuggestedFaq[] {
  const suggestions: SuggestedFaq[] = [];
  const hours = hoursAnswer(business.operating_hours);
  if (hours) suggestions.push({ key: 'hours', question: 'What are your hours?', answer: hours });
  const location = locationAnswer(business.address, business.city);
  if (location) suggestions.push({ key: 'location', question: 'Where are you located?', answer: location });
  if ((business.capabilities || []).some(cap => PAYMENT_CAPABILITIES.includes(cap))) {
    const payment = paymentAnswer((business as unknown as { payment_channels?: unknown }).payment_channels, business.country_code);
    if (payment) suggestions.push({ key: 'payment', question: 'How can I pay?', answer: payment });
  }
  return suggestions;
}

/** Shown under the header when the shop page is switched off, so no FAQ is visible anywhere (#1723 F24). */
const SHOP_OFF_NOTE = "Your shop page is switched off, so customers can't see these yet.";

type ViewMode = 'list' | 'add' | 'edit';

export default function FAQPage() {
  const business = useBusiness();
  const [faqs, setFaqs] = useState<FAQ[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [view, setView] = useState<ViewMode>('list');

  // Form state. Keywords are no longer edited here (#1723 F15); an edit keeps the saved ones unchanged.
  const [formId, setFormId] = useState<string | null>(null);
  const [formQuestion, setFormQuestion] = useState('');
  const [formAnswer, setFormAnswer] = useState('');
  const [formKeywords, setFormKeywords] = useState<string[]>([]);
  const [formIsActive, setFormIsActive] = useState(true);

  const fetchFaqs = useCallback(async () => {
    try {
      const res = await fetch(`/api/faq?businessId=${business.id}`);
      const data = await res.json();
      setFaqs(data.faqs || []);
    } catch {
      // silent
    } finally {
      setLoading(false);
    }
  }, [business.id]);

  useEffect(() => {
    fetchFaqs();
  }, [fetchFaqs]);

  function resetForm() {
    setFormId(null);
    setFormQuestion('');
    setFormAnswer('');
    setFormKeywords([]);
    setFormIsActive(true);
  }

  function openAdd() {
    resetForm();
    setView('add');
  }

  function openEdit(faq: FAQ) {
    setFormId(faq.id);
    setFormQuestion(faq.question);
    setFormAnswer(faq.answer);
    setFormKeywords(faq.keywords || []);
    setFormIsActive(faq.is_active);
    setView('edit');
  }

  async function handleSave() {
    if (!formQuestion.trim() || !formAnswer.trim()) return;
    setSaving(true);
    const finalKeywords = [...formKeywords];

    try {
      const res = view === 'edit' && formId
        ? await fetch('/api/faq', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: formId,
              businessId: business.id,
              question: formQuestion.trim(),
              answer: formAnswer.trim(),
              keywords: finalKeywords,
              isActive: formIsActive,
            }),
          })
        : await fetch('/api/faq', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              businessId: business.id,
              question: formQuestion.trim(),
              answer: formAnswer.trim(),
              keywords: finalKeywords,
              isActive: formIsActive,
            }),
          });
      if (!res.ok) {
        alert('Failed to save FAQ. Please try again.');
        return;
      }
      resetForm();
      setView('list');
      fetchFaqs();
    } catch {
      alert('Failed to save FAQ. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!formId || !confirm(`Delete "${formQuestion}"?`)) return;
    await fetch(`/api/faq?id=${formId}&businessId=${business.id}`, { method: 'DELETE' });
    resetForm();
    setView('list');
    fetchFaqs();
  }

  /** Saves a copy of the suggestion as shown; it does not update if the settings change later. */
  async function handleAddSuggested(suggested: SuggestedFaq) {
    setSaving(true);
    try {
      const res = await fetch('/api/faq', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessId: business.id,
          question: suggested.question,
          answer: suggested.answer,
          keywords: [],
        }),
      });
      // Same message as a failed manual save; the suggestion stays offered.
      if (!res.ok) {
        alert('Failed to save FAQ. Please try again.');
        return;
      }
      // Stay busy until the list shows the new FAQ, so the card cannot be added twice.
      await fetchFaqs();
    } catch {
      alert('Failed to save FAQ. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  // Check which suggested FAQs already exist
  const existingQuestions = faqs.map((f) => f.question.toLowerCase());
  const suggestedFaqs = buildSuggestedFaqs(business);
  const shopPageOff = isWebShopOff({
    status: business.status,
    messaging_suspended: business.messaging_suspended,
    web_shop_enabled: business.metadata?.web_shop_enabled,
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
            onClick={() => { resetForm(); setView('list'); }}
            className="rounded-lg p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-600"
          >
            <svg aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
          </button>
          <h1 className="text-xl font-bold text-gray-900">
            {view === 'add' ? 'Add FAQ' : 'Edit FAQ'}
          </h1>
        </div>

        <div className="mt-5 grid gap-6 lg:grid-cols-[1fr_280px]">
          {/* Left column: Main fields */}
          <div className="space-y-4">
            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700">
                Question <span className="text-red-400">*</span>
              </label>
              <input
                type="text"
                value={formQuestion}
                onChange={(e) => setFormQuestion(e.target.value)}
                placeholder="e.g., What are your hours?"
                className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand"
                autoFocus
              />
            </div>

            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700">
                Answer <span className="text-red-400">*</span>
              </label>
              <textarea
                value={formAnswer}
                onChange={(e) => setFormAnswer(e.target.value)}
                rows={4}
                placeholder="The answer customers will see on your shop's web page..."
                className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand"
              />
            </div>
          </div>

          {/* Right column: Settings */}
          <div className="space-y-3">
            <p className="text-xs font-medium uppercase tracking-wide text-gray-400">Settings</p>

            <ToggleRow
              label="Active"
              description="Show this question on your shop's web page"
              checked={formIsActive}
              onChange={(v) => setFormIsActive(v)}
            />
          </div>
        </div>

        {/* Save / Cancel / Delete footer */}
        <div className="mt-6 flex gap-3 border-t border-gray-100 pt-4">
          <button
            onClick={handleSave}
            disabled={saving || !formQuestion.trim() || !formAnswer.trim()}
            className="rounded-lg bg-brand px-6 py-2.5 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-50"
          >
            {saving ? 'Saving...' : view === 'add' ? 'Add FAQ' : 'Save Changes'}
          </button>
          <button
            onClick={() => { resetForm(); setView('list'); }}
            className="rounded-lg border border-gray-200 px-4 py-2.5 text-sm font-medium text-gray-600 hover:bg-gray-50"
          >
            Cancel
          </button>
          {view === 'edit' && formId && (
            <button
              onClick={handleDelete}
              className="ml-auto rounded-lg px-4 py-2.5 text-sm font-medium text-red-500 hover:bg-red-50"
            >
              Delete FAQ
            </button>
          )}
        </div>
      </div>
    );
  }

  // ═══════════════════════════════════════════
  // FAQ LIST
  // ═══════════════════════════════════════════
  return (
    <div>
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div className="pr-4">
          <h1 className="text-2xl font-bold text-gray-900">FAQs</h1>
          <p className="mt-1 text-sm text-gray-500">
            Answers to common questions, shown on your shop&apos;s web page.
          </p>
          {shopPageOff && (
            <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{SHOP_OFF_NOTE}</p>
          )}
          <PageHelp
            pageKey="faq"
            title="FAQs"
            description="Add answers to common questions. They show at the bottom of your shop's web page."
          />
        </div>
        <button
          onClick={openAdd}
          className="shrink-0 rounded-lg bg-brand px-5 py-2.5 text-sm font-semibold text-white hover:bg-brand-600"
        >
          + Add FAQ
        </button>
      </div>

      {/* FAQ List */}
      <div className="mt-6 space-y-3">
        {faqs.length === 0 ? (
          <div className="rounded-xl border border-dashed border-gray-200 p-12 text-center">
            <p className="text-sm text-gray-500">No FAQs yet. Add your first question and answer to show it on your shop&apos;s web page.</p>
            <button
              onClick={openAdd}
              className="mt-4 rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-600"
            >
              + Add FAQ
            </button>
          </div>
        ) : (
          faqs.map((faq) => (
            <div
              key={faq.id}
              onClick={() => openEdit(faq)}
              className={`cursor-pointer rounded-xl border bg-white p-5 transition hover:shadow-sm ${
                faq.is_active ? 'border-gray-200' : 'border-gray-100 opacity-60'
              }`}
            >
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 flex-1 pr-4">
                  {/* Question */}
                  <div className="flex items-center gap-3">
                    <div className="flex shrink-0 flex-col gap-0.5">
                      <div className="h-0.5 w-4 rounded bg-gray-300" />
                      <div className="h-0.5 w-4 rounded bg-gray-300" />
                      <div className="h-0.5 w-4 rounded bg-gray-300" />
                    </div>
                    <h3 className="text-sm font-bold text-gray-900">{faq.question}</h3>
                  </div>

                  {/* Answer (truncated) */}
                  <p className="mt-2 line-clamp-2 pl-7 text-sm text-gray-600">
                    {faq.answer}
                  </p>

                </div>

                {/* Right side: status */}
                <div className="flex shrink-0 flex-col items-end gap-2">
                  {!faq.is_active && (
                    <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-500">
                      Inactive
                    </span>
                  )}
                </div>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Suggested FAQs, filled from the shop's own settings (#1723 F23) */}
      {suggestedFaqs.length > 0 && (
      <div className="mt-10">
        <h2 className="text-lg font-semibold text-gray-900">Suggested FAQs</h2>
        <p className="mt-1 text-sm text-gray-500">
          One-click add common questions pre-filled with your business info.
        </p>

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          {suggestedFaqs.map((suggested) => {
            const alreadyExists = existingQuestions.includes(suggested.question.toLowerCase());

            return (
              <div
                key={suggested.key}
                className={`rounded-xl border bg-white p-5 ${
                  alreadyExists ? 'border-green-200 bg-green-50/30' : 'border-gray-200'
                }`}
              >
                <h4 className="text-sm font-bold text-gray-900">{suggested.question}</h4>
                {/* The whole answer, as it will be saved: hours can run Monday to Sunday (#1723 r5). */}
                <p className="mt-2 whitespace-pre-line text-xs text-gray-600">
                  {suggested.answer}
                </p>
                <div className="mt-4">
                  {alreadyExists ? (
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-green-600">
                      <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                      </svg>
                      Already added
                    </span>
                  ) : (
                    <button
                      onClick={() => handleAddSuggested(suggested)}
                      disabled={saving}
                      className="rounded-lg border border-brand bg-brand-50 px-4 py-2 text-xs font-semibold text-brand hover:bg-brand-100 disabled:opacity-50"
                    >
                      + Add This FAQ
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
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
