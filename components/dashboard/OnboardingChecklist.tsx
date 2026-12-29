'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useBusiness, useCapabilities } from './DashboardProvider';
import { createClient } from '@/lib/supabase/client';
import { useOwnNumberOpen } from '@/hooks/useOwnNumberOpen';
import { usePublicPricing } from '@/hooks/usePublicPricing';
import type { CapabilityId } from '@/lib/capabilities/types';
import { TIER_FEATURES, TIER_TRANSACTION_LIMITS, type BusinessCategoryKey } from '@/lib/constants';
import { readChecklistState, type ChecklistSkippable } from '@/lib/onboarding/checklist';

/** Food & drink categories that get the "Add your tables & sections" nudge. */
const TABLE_NUDGE_CATEGORIES: readonly BusinessCategoryKey[] = ['restaurant', 'cafe', 'bar', 'lounge', 'bakery', 'catering', 'food_truck'];

const DAY_MS = 24 * 60 * 60 * 1000;

/** business_staff.rider_status values of a live rider link (M599): the shop has added this rider. */
const LIVE_RIDER_STATUSES: readonly string[] = ['invited', 'active', 'paused'];

/**
 * Owner-approved words (option A, 2026-12-13) for the "Choose your plan" item: staying on Starter
 * is fine, the shop's own Pro/Premium trial end date, and what Starter gives. Every number is read
 * from the plan constants and the business's own trial clock (feature_trial_ends_at, M525); none is
 * typed here. Words only: no plan, fee or trial rule changes. A shop already on Pro or Premium has
 * done this item, so it gets no Starter text (the trial only applies to Starter shops).
 */
export function planItemDescription(
  tier: string | null | undefined,
  featureTrialEndsAt: string | null | undefined,
  now: Date = new Date(),
  // Price display fix (2026-12-29): the live Starter fee for the shop's country; null while it is not
  // loaded, which leaves the fee sentence out rather than showing a constant.
  starterFeePct: number | null = TIER_FEATURES.free.feePercentage,
): string {
  if (tier === 'growth' || tier === 'business') return '';
  const limits = TIER_TRANSACTION_LIMITS.free;
  const starterGives = `up to ${limits.bookings} bookings, ${limits.orders} orders and ${limits.invoices} invoices a month, your WhatsApp bot and your dashboard`;
  const fee = starterFeePct == null ? '' : ` Waaiio's fee on Starter is ${starterFeePct}% of each paid sale.`;
  const intro = "It's fine to stay on the free Starter plan.";
  const end = featureTrialEndsAt ? new Date(featureTrialEndsAt) : null;
  if (!end || Number.isNaN(end.getTime())) return `${intro} Starter gives you ${starterGives}.${fee}`;
  const date = end.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  if (end.getTime() > now.getTime()) {
    const daysLeft = Math.ceil((end.getTime() - now.getTime()) / DAY_MS);
    return `${intro} Until ${date} (${daysLeft} ${daysLeft === 1 ? 'day' : 'days'} left) you also get Pro and Premium features. After that, Starter still gives you ${starterGives}.${fee}`;
  }
  return `${intro} Your Pro and Premium trial ended on ${date}. Starter gives you ${starterGives}.${fee}`;
}

interface ChecklistItem {
  key: string;
  label: string;
  description: string;
  href: string;
  /** Done or not; 'hidden' drops the item (e.g. rider dispatch is switched off, so its page is closed). */
  check: () => Promise<boolean | 'hidden'>;
  /** #1193 F24/F25: a "finish later" item with its own Skip (stored on the server). */
  skippable?: ChecklistSkippable;
  /** Approved W7 label of the item's main link ("Set up"); default: the label is the link. */
  action?: string;
}

/**
 * `onSettled` is called once the checklist has finished loading, whether it then
 * shows or hides itself; the dashboard tour waits for it before starting.
 */
export function OnboardingChecklist({ onSettled }: { onSettled?: () => void } = {}) {
  const business = useBusiness();
  // A business switch must never render the previous business's checklist state.
  return <BusinessOnboardingChecklist key={business.id} onSettled={onSettled} />;
}

function BusinessOnboardingChecklist({ onSettled }: { onSettled?: () => void }) {
  const business = useBusiness();
  const ownNumberOpen = useOwnNumberOpen();
  const capabilities = useCapabilities();
  const livePricing = usePublicPricing(business.country_code);
  const liveStarterFee = livePricing.status === 'ready' ? livePricing.pricing.free.feePercentage : null;
  const [completed, setCompleted] = useState<Record<string, boolean>>({});
  const [hidden, setHidden] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(true);
  const [dismissed, setDismissed] = useState(false);
  const [skipped, setSkipped] = useState<Partial<Record<ChecklistSkippable, string>>>(() => readChecklistState(business.metadata).skipped || {});
  const [saving, setSaving] = useState(false);
  const router = useRouter();
  const checklistState = readChecklistState(business.metadata);

  // Determine setup step based on enabled capabilities
  const { hasCapability } = capabilities;
  const setupStep = (): ChecklistItem => {
    if (hasCapability('appointment')) {
      return {
        key: 'setup',
        label: 'Add your appointments',
        description: 'Add the services users can book with date, time, and staff.',
        href: '/dashboard/appointments-management',
        check: async () => {
          const supabase = createClient();
          const { count } = await supabase.from('appointments').select('id', { count: 'exact', head: true }).eq('business_id', business.id);
          return (count || 0) > 0;
        },
      };
    }
    if (hasCapability('ordering')) {
      return {
        key: 'setup',
        label: 'Add your products',
        description: 'Add products or menu items for users to browse and order.',
        href: '/dashboard/products',
        check: async () => {
          const supabase = createClient();
          const { count } = await supabase.from('products').select('id', { count: 'exact', head: true }).eq('business_id', business.id);
          return (count || 0) > 0;
        },
      };
    }
    if (hasCapability('reservation')) {
      return {
        key: 'setup',
        label: 'Add your properties',
        description: 'Add rooms, apartments, or vehicles that guests can book.',
        href: '/dashboard/properties',
        check: async () => {
          const supabase = createClient();
          const { count } = await supabase.from('properties').select('id', { count: 'exact', head: true }).eq('business_id', business.id);
          return (count || 0) > 0;
        },
      };
    }
    if (hasCapability('ticketing')) {
      return {
        key: 'setup',
        label: 'Create your first event',
        description: 'Add an event so users can buy tickets.',
        href: '/dashboard/events',
        check: async () => {
          const supabase = createClient();
          const { count } = await supabase.from('events').select('id', { count: 'exact', head: true }).eq('business_id', business.id);
          return (count || 0) > 0;
        },
      };
    }
    if (hasCapability('giving')) {
      return {
        key: 'setup',
        label: 'Set up giving categories',
        description: 'Add offering, tithe, or donation categories for your community.',
        href: '/dashboard/giving',
        check: async () => {
          const supabase = createClient();
          const { count } = await supabase.from('services').select('id', { count: 'exact', head: true }).eq('business_id', business.id).eq('service_type', 'giving');
          return (count || 0) > 0;
        },
      };
    }
    // Default: services
    return {
      key: 'setup',
      label: 'Add your services',
      description: 'Add the services you offer with prices so users can get started.',
      href: '/dashboard/services',
      check: async () => {
        const supabase = createClient();
        const { count } = await supabase.from('services').select('id', { count: 'exact', head: true }).eq('business_id', business.id);
        return (count || 0) > 0;
      },
    };
  };

  // Owner decision 2026-12-14: shops that take orders are asked to add their own delivery riders, with
  // "Set up" (the Riders page) and Skip. Done once the shop has a live rider link: invited (waiting to
  // accept), active or paused; declined, left and removed riders do not count. Read through the
  // owner-only /api/riders route (ownership checked, every read scoped to this business). While rider
  // dispatch is switched off (enabled: false) or the read is refused (403) the Riders page sends the user
  // back, so the item is not shown (the 2026-12-08 rule: nothing about riders shows while the switch is
  // off). Any other failed read (5xx, network) counts as not done, never hidden, so one bad read cannot
  // auto-dismiss the checklist for good. A skipped item is not read at all.
  const ridersStep: ChecklistItem[] = hasCapability('ordering') ? [{
    key: 'riders', skippable: 'riders', action: 'Set up',
    label: 'Add your delivery riders',
    description: '',
    href: '/dashboard/riders',
    check: async () => {
      if (checklistState.skipped?.riders) return false;
      const res = await fetch(`/api/riders?businessId=${encodeURIComponent(business.id)}`);
      if (res.status === 403) return 'hidden';
      if (!res.ok) return false;
      const data = await res.json() as { enabled?: unknown; riders?: Array<{ status?: unknown }> };
      if (data.enabled !== true) return 'hidden';
      return (data.riders || []).some(rider => LIVE_RIDER_STATUSES.includes(String(rider.status)));
    },
  }] : [];

  // Owner decisions 2026-11-04: nudge Tables & Sections businesses that have
  // not added a table yet, food & drink categories only. Hidden once one
  // active seating resource exists.
  const showTablesStep = hasCapability('table_reservation')
    && (TABLE_NUDGE_CATEGORIES as readonly string[]).includes(String(business.category ?? ''));
  const tablesStep: ChecklistItem[] = showTablesStep ? [{
    key: 'tables',
    label: 'Add your tables & sections',
    description: 'Add the tables, booths, VIP areas or sections customers can reserve.',
    href: '/dashboard/seating',
    check: async () => {
      const supabase = createClient();
      const { count, error } = await supabase.from('seating_resources').select('id', { count: 'exact', head: true }).eq('business_id', business.id).eq('is_active', true);
      return !error && (count || 0) > 0;
    },
  }] : [];

  // Owner decision 2026-11-07: first step after sign-up is verifying a phone
  // number to claim the free messaging credit. Done once the number is
  // verified or the credit was added.
  const claimCreditStep: ChecklistItem = {
    key: 'claim_credit',
    label: 'Claim your free messaging credit',
    description: 'Verify your phone number to get free messaging credit.',
    href: '/dashboard/claim-credit',
    check: async () => {
      const res = await fetch(`/api/trial-credit/status?business_id=${encodeURIComponent(business.id)}`);
      if (!res.ok) return false;
      const data = await res.json();
      return data.phone_verified === true || data.credited === true;
    },
  };

  // #1193 F22/F24/F25 (Q6 = A) + W7: what sign-up no longer asks, each with its own Skip.
  const finishLaterSteps: ChecklistItem[] = [
    {
      key: 'alerts', skippable: 'alerts', action: 'Set up',
      label: 'Set up your alerts',
      description: 'Email is on. Add WhatsApp or more people.',
      href: '/dashboard/settings?tab=features&section=notifications',
      // Done when WhatsApp alerts are on (a server-recorded agreement, not switched off: Q18 keeps
      // agreements while paused) or the merchant chose Email only.
      check: async () => {
        if (checklistState.alerts_email_only) return true;
        const supabase = createClient();
        const [agreements, settings] = await Promise.all([
          supabase.from('merchant_alert_agreements').select('id', { count: 'exact', head: true })
            .eq('business_id', business.id).is('revoked_at', null),
          supabase.from('merchant_alert_settings').select('paused_at').eq('business_id', business.id).maybeSingle(),
        ]);
        return !agreements.error && !settings.error && (agreements.count || 0) > 0 && !settings.data?.paused_at;
      },
    },
    { key: 'address', skippable: 'address', label: 'Add your business address', description: '',
      href: '/dashboard/settings?tab=business', check: async () => !!business.address?.trim() },
    { key: 'plan', skippable: 'plan', action: 'See plans', label: 'Choose your plan',
      description: planItemDescription(business.subscription_tier, business.feature_trial_ends_at, new Date(), liveStarterFee),
      href: '/dashboard/settings?tab=account', check: async () => !!business.subscription_tier && business.subscription_tier !== 'free' },
    { key: 'features', skippable: 'features', label: 'Fine-tune your features', description: '',
      href: '/dashboard/capabilities', check: async () => false },
    { key: 'greeting', skippable: 'greeting', label: 'Personalise your bot greeting', description: '',
      href: '/dashboard/whatsapp', check: async () => false },
  ];

  const items: ChecklistItem[] = [
    claimCreditStep,
    setupStep(),
    ...ridersStep,
    ...tablesStep,
    {
      key: 'whatsapp',
      label: 'Get your shop link',
      description: ownNumberOpen
        ? 'Customers use it to reach you on WhatsApp. You can connect your own number in WhatsApp Setup.'
        : "Customers use it to reach you on Waaiio's shared number. Your own number is coming soon.",
      href: '/dashboard/whatsapp',
      check: async () => {
        // If business has a bot_code, it works on the shared number already
        if (business.bot_code) return true;
        const supabase = createClient();
        const { count } = await supabase
          .from('whatsapp_channels')
          .select('id', { count: 'exact', head: true })
          .eq('business_id', business.id)
          .eq('is_active', true);
        return (count || 0) > 0;
      },
    },
    {
      key: 'test',
      label: 'Test your bot',
      description: 'Open your shop link and send a message to see the bot respond.',
      href: '/dashboard/whatsapp',
      check: async () => {
        const supabase = createClient();
        // Inbound activity is evidence of a test, not proof of response delivery.
        // Keep legacy chat evidence and include usage from any month.
        const evidence = await Promise.allSettled([
          supabase.from('conversation_usage').select('id', { count: 'exact', head: true })
            .eq('business_id', business.id).gt('inbound_count', 0),
          supabase.from('chat_messages').select('id', { count: 'exact', head: true })
            .eq('business_id', business.id).eq('direction', 'inbound'),
        ]);
        return evidence.some(result => result.status === 'fulfilled'
          && !result.value.error && (result.value.count || 0) > 0);
      },
    },
    {
      key: 'launch',
      label: 'Get paid & go live',
      description: 'Connect your payout account and share your WhatsApp link.',
      href: '/dashboard/payouts',
      check: async () => {
        const supabase = createClient();
        const { count } = await supabase.from('payout_accounts').select('id', { count: 'exact', head: true }).eq('business_id', business.id).eq('is_active', true);
        return (count || 0) > 0;
      },
    },
    ...finishLaterSteps,
  ];

  async function saveChoice(item: ChecklistSkippable, action: 'skip' | 'email_only') {
    if (saving) return;
    setSaving(true);
    try {
      const res = await fetch('/api/onboarding/checklist', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ business_id: business.id, item, action }),
      });
      if (!res.ok) return;
      if (action === 'skip') setSkipped(current => ({ ...current, [item]: new Date().toISOString() }));
      else setCompleted(current => ({ ...current, alerts: true }));
      // Reload the layout's business so Settings screens that write the whole metadata object
      // start from the saved checklist state instead of the copy loaded with the dashboard.
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    // Check if dismissed
    const key = `waaiio-checklist-dismissed-${business.id}`;
    if (localStorage.getItem(key) === 'true') {
      setDismissed(true);
      setLoading(false);
      return;
    }

    async function checkAll() {
      const results: Record<string, boolean> = {};
      const hiddenNow: Record<string, boolean> = {};
      await Promise.all(
        items.map(async (item) => {
          try {
            const result = await item.check();
            if (result === 'hidden') hiddenNow[item.key] = true;
            results[item.key] = result === true;
          } catch { results[item.key] = false; }
        })
      );
      if (cancelled) return;
      setCompleted(results);
      setHidden(hiddenNow);
      setLoading(false);

      // Auto-dismiss if all complete; a skipped or hidden item never blocks "all complete" (F25).
      if (items.every(item => results[item.key] || hiddenNow[item.key] || (item.skippable && skipped[item.skippable]))) {
        localStorage.setItem(key, 'true');
        setDismissed(true);
      }
    }
    checkAll();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [business.id]);

  // Tell the page (and the tour) once loading is over, shown or hidden.
  useEffect(() => {
    if (!loading) onSettled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading]);

  if (dismissed || loading) return null;

  // The tables nudge disappears (rather than showing as done) once a table exists.
  // Skipped "finish later" items stay hidden on every device (server-stored, Q9b = A).
  const visibleItems = items.filter(item => !hidden[item.key] && !(item.key === 'tables' && completed[item.key]) && !(item.skippable && skipped[item.skippable]));
  const completedCount = visibleItems.filter(item => completed[item.key]).length;
  const progress = Math.round((completedCount / visibleItems.length) * 100);

  return (
    <div className="mb-6 rounded-2xl border border-brand-100 bg-brand-50/50 p-5 dark:border-brand-900 dark:bg-brand-900/20">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100">Getting started with Waaiio</h3>
          <p className="mt-0.5 text-xs text-gray-500">{completedCount} of {visibleItems.length} steps completed</p>
        </div>
        <button
          onClick={() => {
            localStorage.setItem(`waaiio-checklist-dismissed-${business.id}`, 'true');
            setDismissed(true);
          }}
          className="text-xs text-gray-400 hover:text-gray-600"
        >
          Dismiss
        </button>
      </div>

      {/* Progress bar */}
      <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-brand-100 dark:bg-brand-900/40">
        <div
          className="h-full rounded-full bg-brand transition-all duration-500"
          style={{ width: `${progress}%` }}
        />
      </div>

      {/* Checklist items */}
      <div className="mt-4 space-y-2">
        {visibleItems.map((item) => (
          <div
            key={item.key}
            className={`flex items-start gap-3 rounded-xl p-3 transition ${
              completed[item.key]
                ? 'bg-green-50/50 dark:bg-green-900/10'
                : 'bg-white hover:bg-gray-50 dark:bg-gray-800 dark:hover:bg-gray-700'
            }`}
          >
            <div className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${
              completed[item.key]
                ? 'border-green-500 bg-green-500'
                : 'border-gray-300 dark:border-gray-600'
            }`}>
              {completed[item.key] && (
                <svg aria-hidden="true" className="h-3 w-3 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                </svg>
              )}
            </div>
            <div className="min-w-0 flex-1">
              <Link href={item.href} className="block">
                <p className={`text-sm font-medium ${completed[item.key] ? 'text-green-700 line-through dark:text-green-400' : 'text-gray-900 dark:text-gray-100'}`}>
                  {item.label}
                </p>
                {item.description && <p className="mt-0.5 text-xs text-gray-500">{item.description}</p>}
              </Link>
              {item.skippable && !completed[item.key] && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {item.action && <Link href={item.href} aria-label={`${item.action}: ${item.label}`} className="rounded-lg border border-brand-200 px-2.5 py-1 text-xs font-medium text-brand">{item.action}</Link>}
                  {item.key === 'alerts' && (
                    <button type="button" disabled={saving} aria-label={`Email only: ${item.label}`} onClick={() => void saveChoice('alerts', 'email_only')} className="rounded-lg border border-gray-300 px-2.5 py-1 text-xs text-gray-700 disabled:opacity-50">Email only</button>
                  )}
                  <button type="button" disabled={saving} aria-label={`Skip: ${item.label}`} onClick={() => void saveChoice(item.skippable!, 'skip')} className="rounded-lg border border-gray-300 px-2.5 py-1 text-xs text-gray-700 disabled:opacity-50">Skip</button>
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
