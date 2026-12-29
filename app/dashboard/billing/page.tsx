'use client';

import { Fragment, useCallback, useEffect, useState } from 'react';
import { useBusiness } from '@/components/dashboard/DashboardProvider';
import { getLimitTier } from '@/lib/capabilities/policy';
import { createClient } from '@/lib/supabase/client';
import { PageHelp } from '@/components/dashboard/PageHelp';
import { SortableTh } from '@/components/dashboard/SortableTh';
import { sortTime, useTableSort } from '@/lib/table-sort';
import {
  waaiioFeeWords,
  CONVERSATION_LIMITS,
  SHOW_CONVERSATION_USAGE,
  BROADCAST_LIMITS,
  TIER_MARKETING_NAMES,
  type SubscriptionTier,
} from '@/lib/constants';
import Link from 'next/link';
import { useOwnNumberInUse } from '@/hooks/useOwnNumberInUse';
import { usePublicPricing } from '@/hooks/usePublicPricing';
import { ReplyUsageCard, useReplyUsage } from '@/components/dashboard/ReplyUsageCard';
import { OWN_NUMBER_USAGE } from '@/lib/own-number-words';
import { useSearchParams, useRouter } from 'next/navigation';
import {
  buildMessagingSummaries,
  type MessagingAllowanceRow,
  type MessagingSpendPeriodRow,
  type CurrencyMessagingSummary,
} from './messaging-utils';

interface SubscriptionRow {
  id: string;
  plan: string;
  status: string;
  amount: number;
  currency: string;
  gateway: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  cancelled_at: string | null;
}

interface PaymentRow {
  id: string;
  amount: number;
  currency: string;
  gateway: string;
  gateway_reference: string | null;
  plan: string;
  action: string;
  status: string;
  created_at: string;
}

interface FeeLineItem {
  payment_id: string;
  amount: number;
  fee: number;
  date: string;
  description?: string;
}

interface FeeInvoiceRow {
  id: string;
  invoice_number: string;
  period_start: string;
  period_end: string;
  total_transaction_amount: number;
  total_fee_amount: number;
  transaction_count: number;
  currency: string;
  status: string;
  due_date: string;
  paid_at: string | null;
  paid_via: string | null;
  line_items: FeeLineItem[] | null;
  created_at: string;
}

interface TopUpPackage {
  label: string;
  amount_minor: number;
  currency: string;
}

export default function BillingPage() {
  const business = useBusiness();
  const tier = ((business as any).subscription_tier || 'free') as SubscriptionTier;
  const searchParams = useSearchParams();
  const router = useRouter();

  const [loading, setLoading] = useState(true);
  const [subscription, setSubscription] = useState<SubscriptionRow | null>(null);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [feeInvoices, setFeeInvoices] = useState<FeeInvoiceRow[]>([]);
  const [expandedInvoices, setExpandedInvoices] = useState<Set<string>>(new Set());

  // Usage stats
  const [conversationCount, setConversationCount] = useState(0);
  // Part of the count made while on the shop's own number: never limited (S4 part C, M583).
  const [ownNumberConversationCount, setOwnNumberConversationCount] = useState(0);
  const ownNumber = useOwnNumberInUse(business.id);
  const replyUsage = useReplyUsage(business.id);
  const [broadcastCount, setBroadcastCount] = useState(0);
  const [aiCallCount, setAiCallCount] = useState(0);

  // Messaging allowance state
  const [messagingSummaries, setMessagingSummaries] = useState<CurrencyMessagingSummary[]>([]);
  const [messagingError, setMessagingError] = useState<string | null>(null);

  // Top-up modal state
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [topUpPackages, setTopUpPackages] = useState<TopUpPackage[]>([]);
  const [topUpLoading, setTopUpLoading] = useState(false);
  const [topUpError, setTopUpError] = useState<string | null>(null);
  const [selectedPackage, setSelectedPackage] = useState<number | null>(null);
  const [topUpSubmitting, setTopUpSubmitting] = useState(false);

  // Top-up success/cancel banner
  const [topUpBanner, setTopUpBanner] = useState<'success' | 'cancelled' | null>(null);

  // Top-up purchase history
  const [topUpPurchases, setTopUpPurchases] = useState<Array<{
    id: string;
    package_amount_minor: number;
    currency_code: string;
    gateway: string;
    status: string;
    created_at: string;
    completed_at: string | null;
    refunded_at: string | null;
  }>>([]);

  useEffect(() => {
    async function load() {
      setLoading(true);
      const supabase = createClient();
      const monthKey = new Date().toISOString().slice(0, 7);

      // Current month start in UTC for spend period lookup
      const now = new Date();
      const currentPeriodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();

      const [subRes, paymentsRes, convRes, broadcastRes, aiRes, feeInvoicesRes, allowancesRes, spendPeriodsRes] = await Promise.all([
        // Current subscription
        supabase
          .from('subscriptions')
          .select('id, plan, status, amount, currency, gateway, current_period_start, current_period_end, cancelled_at')
          .eq('business_id', business.id)
          .limit(1)
          .maybeSingle(),

        // Payment history
        supabase
          .from('subscription_payments')
          .select('id, amount, currency, gateway, gateway_reference, plan, action, status, created_at')
          .eq('business_id', business.id)
          .order('created_at', { ascending: false })
          .limit(50),

        // Conversation usage this month
        supabase
          .from('conversation_usage')
          .select('conversation_count, own_number_conversation_count')
          .eq('business_id', business.id)
          .eq('month_key', monthKey)
          .maybeSingle(),

        // Broadcast usage this month
        supabase
          .from('broadcast_usage')
          .select('broadcast_count')
          .eq('business_id', business.id)
          .eq('month_key', monthKey)
          .maybeSingle(),

        // AI usage this month (bot sessions as proxy)
        supabase
          .from('bot_sessions')
          .select('id', { count: 'exact', head: true })
          .eq('business_id', business.id)
          .gte('created_at', new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString()),

        // Platform fee invoices
        supabase
          .from('platform_fee_invoices')
          .select('id, invoice_number, period_start, period_end, total_transaction_amount, total_fee_amount, transaction_count, currency, status, due_date, paid_at, paid_via, line_items, created_at')
          .eq('business_id', business.id)
          .order('created_at', { ascending: false })
          .limit(50),

        // Messaging allowances — all for this business (RLS-enforced)
        supabase
          .from('messaging_allowances')
          .select('id, type, amount_minor, currency_code, remaining_minor, source_ref, expires_at, created_at')
          .eq('business_id', business.id)
          .order('created_at', { ascending: true }),

        // Messaging spend periods — current month only (RLS-enforced)
        supabase
          .from('messaging_spend_periods')
          .select('id, currency_code, period_start, cap_minor, reserved_minor, spent_minor')
          .eq('business_id', business.id)
          .eq('period_start', currentPeriodStart),
      ]);

      setSubscription(subRes.data || null);
      setPayments(paymentsRes.data || []);
      setConversationCount(convRes.data?.conversation_count ?? 0);
      setOwnNumberConversationCount(convRes.data?.own_number_conversation_count ?? 0);
      setBroadcastCount(broadcastRes.data?.broadcast_count ?? 0);
      setAiCallCount(aiRes.count ?? 0);
      setFeeInvoices(feeInvoicesRes.data || []);

      // Fetch top-up purchase history
      try {
        const topUpRes = await fetch(`/api/messaging/topup-history?business_id=${business.id}`);
        if (topUpRes.ok) {
          const topUpData = await topUpRes.json();
          setTopUpPurchases(topUpData.purchases || []);
        }
      } catch {
        // Non-critical — purchase history is informational
      }

      // Build messaging summaries — handle read errors gracefully
      if (allowancesRes.error || spendPeriodsRes.error) {
        setMessagingError(
          allowancesRes.error?.message || spendPeriodsRes.error?.message || 'Failed to load messaging data'
        );
        setMessagingSummaries([]);
      } else {
        setMessagingError(null);
        const allowances: MessagingAllowanceRow[] = allowancesRes.data || [];
        const spendPeriods: MessagingSpendPeriodRow[] = spendPeriodsRes.data || [];

        setMessagingSummaries(
          buildMessagingSummaries(allowances, spendPeriods)
        );
      }

      setLoading(false);
    }
    load();
  }, [business.id]);

  // Handle topup=success / topup=cancelled query params
  useEffect(() => {
    const topupParam = searchParams.get('topup');
    if (topupParam === 'success' || topupParam === 'cancelled') {
      setTopUpBanner(topupParam);
      // Clear query param from URL without full reload
      const url = new URL(window.location.href);
      url.searchParams.delete('topup');
      router.replace(url.pathname + url.search, { scroll: false });
      // Auto-dismiss after 6 seconds
      const timer = setTimeout(() => setTopUpBanner(null), 6000);
      return () => clearTimeout(timer);
    }
  }, [searchParams, router]);

  // Fetch top-up packages when modal opens
  const openTopUp = useCallback(async () => {
    setTopUpOpen(true);
    setTopUpLoading(true);
    setTopUpError(null);
    setSelectedPackage(null);
    try {
      const res = await fetch(`/api/messaging/topup-packages?business_id=${business.id}`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || 'Failed to load packages');
      }
      const data = await res.json();
      setTopUpPackages(data.packages || []);
    } catch (err: any) {
      setTopUpError(err.message || 'Failed to load packages');
    } finally {
      setTopUpLoading(false);
    }
  }, [business.id]);

  // Submit top-up purchase
  const submitTopUp = useCallback(async () => {
    if (selectedPackage === null) return;
    setTopUpSubmitting(true);
    setTopUpError(null);
    try {
      const res = await fetch('/api/messaging/topup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: business.id,
          package_amount_minor: selectedPackage,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || 'Failed to initiate top-up');
      }
      const data = await res.json();
      if (data.authorization_url) {
        window.location.href = data.authorization_url;
      } else {
        throw new Error('No payment URL returned');
      }
    } catch (err: any) {
      setTopUpError(err.message || 'Something went wrong');
      setTopUpSubmitting(false);
    }
  }, [business.id, selectedPackage]);

  const topUpSort = useTableSort(topUpPurchases, {
    date: p => sortTime(p.created_at),
    amount: p => p.package_amount_minor,
    gateway: p => p.gateway,
    status: p => p.status,
  });
  const paymentSort = useTableSort(payments, {
    date: p => sortTime(p.created_at),
    action: p => p.action,
    plan: p => TIER_MARKETING_NAMES[p.plan as SubscriptionTier] || p.plan,
    amount: p => p.amount,
    gateway: p => (p.gateway === 'none' ? null : p.gateway),
    status: p => p.status,
  });
  const feeInvoiceSort = useTableSort(feeInvoices, {
    invoice: inv => inv.invoice_number,
    period: inv => sortTime(inv.period_start),
    transfers: inv => inv.transaction_count,
    fee: inv => inv.total_fee_amount,
    status: inv => inv.status,
    due: inv => sortTime(inv.due_date),
  });
  // Price display fix (2026-12-29): live country price and Waaiio fee, the same source checkout uses.
  const livePricing = usePublicPricing(business.country_code);

  if (loading) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
      </div>
    );
  }

  const liveTier = livePricing.status === 'ready' ? livePricing.pricing[tier] : null;
  const liveCurrency = livePricing.status === 'ready' ? livePricing.currencyCode : null;
  const marketingName = TIER_MARKETING_NAMES[tier];
  // During the feature trial a Starter business uses Premium limits.
  const limitTier = getLimitTier(tier, business.feature_trial_ends_at);
  const conversationLimit = CONVERSATION_LIMITS[limitTier];
  const broadcastLimit = BROADCAST_LIMITS[limitTier];

  // Determine plan status
  const isActive = subscription?.status === 'active';
  const isCancelled = subscription?.status === 'cancelled';
  const periodEnd = subscription?.current_period_end ? new Date(subscription.current_period_end) : null;
  const isExpired = periodEnd ? periodEnd < new Date() : false;

  let statusLabel: string;
  let statusColor: string;
  if (tier === 'free') {
    statusLabel = 'Free';
    statusColor = 'bg-gray-100 text-gray-700';
  } else if (subscription?.status === 'past_due') {
    statusLabel = 'Payment overdue';
    statusColor = 'bg-red-100 text-red-700';
  } else if (isCancelled) {
    statusLabel = 'Cancelled';
    statusColor = 'bg-red-100 text-red-700';
  } else if (isExpired) {
    statusLabel = 'Expired';
    statusColor = 'bg-red-100 text-red-700';
  } else if (isActive) {
    statusLabel = 'Active';
    statusColor = 'bg-green-100 text-green-700';
  } else {
    statusLabel = 'Inactive';
    statusColor = 'bg-yellow-100 text-yellow-700';
  }

  return (
    <div>
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Billing</h1>
          <p className="mt-1 text-sm text-gray-500">Manage your plan and view payment history</p>
        </div>
        <Link
          href="/dashboard/settings?tab=account"
          className="inline-flex items-center gap-2 rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white hover:bg-brand-700 transition"
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
          </svg>
          Manage Plan
        </Link>
      </div>

      <PageHelp
        pageKey="billing"
        title="Billing & Subscription"
        description="View your current plan, usage limits, and payment history. Upgrade or downgrade from the Settings page."
      />

      {/* Top-up result banner */}
      {topUpBanner && (
        <div
          className={`mt-4 flex items-center justify-between rounded-lg px-4 py-3 text-sm font-medium ${
            topUpBanner === 'success'
              ? 'bg-green-50 text-green-800 border border-green-200'
              : 'bg-amber-50 text-amber-800 border border-amber-200'
          }`}
        >
          <span>
            {topUpBanner === 'success'
              ? 'Payment received \u2014 your credit will appear shortly.'
              : 'Top-up cancelled.'}
          </span>
          <button
            onClick={() => setTopUpBanner(null)}
            className="ml-4 text-current opacity-60 hover:opacity-100"
            aria-label="Dismiss"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}

      {/* Top-up modal */}
      {topUpOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setTopUpOpen(false)}>
          {/* Scrolls inside the screen so a long package list never hides "Continue to Payment" on small phones. */}
          <div
            role="dialog"
            aria-label="Top Up Messaging Credit"
            className="max-h-full w-full max-w-md overflow-y-auto rounded-xl bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-semibold text-gray-900">Top Up Messaging Credit</h3>
              <button onClick={() => setTopUpOpen(false)} className="text-gray-400 hover:text-gray-600">
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="mt-4">
              {topUpLoading ? (
                <div className="flex items-center justify-center py-8">
                  <div className="h-6 w-6 animate-spin rounded-full border-2 border-brand border-t-transparent" />
                </div>
              ) : topUpError && topUpPackages.length === 0 ? (
                <div className="py-6 text-center">
                  <p className="text-sm text-red-600">{topUpError}</p>
                  <button
                    onClick={openTopUp}
                    className="mt-3 text-sm font-medium text-brand hover:text-brand-700"
                  >
                    Try again
                  </button>
                </div>
              ) : topUpPackages.length === 0 ? (
                <p className="py-6 text-center text-sm text-gray-500">
                  No top-up packages available for your region.
                </p>
              ) : (
                <>
                  <div className="space-y-2">
                    {topUpPackages.map((pkg) => (
                      <button
                        key={pkg.amount_minor}
                        onClick={() => setSelectedPackage(pkg.amount_minor)}
                        className={`w-full rounded-lg border p-4 text-left transition ${
                          selectedPackage === pkg.amount_minor
                            ? 'border-brand bg-brand-50 ring-2 ring-brand/30'
                            : 'border-gray-200 hover:border-gray-300'
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-sm font-medium text-gray-900">{pkg.label}</span>
                          <span className="text-sm font-bold text-gray-900">
                            {formatSmallestUnit(pkg.amount_minor, pkg.currency)}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>

                  {topUpError && (
                    <p className="mt-3 text-sm text-red-600">{topUpError}</p>
                  )}

                  <button
                    onClick={submitTopUp}
                    disabled={selectedPackage === null || topUpSubmitting}
                    className="mt-4 w-full rounded-lg bg-brand px-4 py-2.5 text-sm font-medium text-white transition hover:bg-brand-700 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {topUpSubmitting ? 'Redirecting\u2026' : 'Continue to Payment'}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Current Plan Card */}
      <div className="mt-6 rounded-xl border border-gray-100 bg-white p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-gray-900">Current Plan</h2>
          <span className={`rounded-full px-3 py-1 text-xs font-bold ${statusColor}`}>
            {statusLabel}
          </span>
        </div>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <p className="text-xs text-gray-500">Plan</p>
            <p className="mt-1 text-lg font-bold text-gray-900">{marketingName}</p>
          </div>
          <div>
            <p className="text-xs text-gray-500">Price</p>
            <p className="mt-1 text-lg font-bold text-gray-900">
              {tier === 'free' ? 'Free'
                : subscription?.amount != null ? formatCurrency(subscription.amount, subscription?.currency || 'NGN')
                : liveTier ? formatCurrency(liveTier.price, liveCurrency)
                : '—'}
              {tier !== 'free' && <span className="text-xs font-normal text-gray-400"> /month</span>}
            </p>
          </div>
          <div>
            <p className="text-xs text-gray-500">Platform Fee</p>
            <p className="mt-1 text-lg font-bold text-gray-900">
              {liveTier ? waaiioFeeWords(liveTier.feePercentage, liveTier.feeFlat > 0 ? formatCurrency(liveTier.feeFlat, liveCurrency) : null) : '—'}
            </p>
          </div>
          <div>
            <p className="text-xs text-gray-500">{isExpired ? 'Billing Period Ended' : isCancelled ? 'Billing Period Ends' : 'Next Billing Date'}</p>
            <p className="mt-1 text-lg font-bold text-gray-900">
              {tier === 'free'
                ? 'N/A'
                : periodEnd
                  ? periodEnd.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: business.timezone || 'UTC' })
                  : 'N/A'}
            </p>
          </div>
        </div>
        {tier !== 'free' && (isExpired || isCancelled || subscription?.status === 'past_due') && (
          <p role="status" className="mt-4 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
            {isCancelled ? 'Your subscription is cancelled.' : subscription?.status === 'past_due' ? 'Your subscription payment is overdue. Review your payment method and renewal options.' : 'Your billing period has ended and a renewed period has not been confirmed. Check your payment history and plan settings.'}
            {' '}<Link href="/dashboard/settings?tab=account" className="font-medium underline">Manage renewal</Link>
          </p>
        )}
        {tier !== 'free' && subscription?.gateway && (
          <p className="mt-4 text-xs text-gray-400">
            Payment via <span className="capitalize">{subscription.gateway}</span>
          </p>
        )}
      </div>

      {/* Usage Summary */}
      <div className={`mt-6 grid gap-4 ${SHOW_CONVERSATION_USAGE ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
        {/* Conversations card hidden while SHOW_CONVERSATION_USAGE is false (Owner, 2026-12-29). */}
        {!SHOW_CONVERSATION_USAGE ? null : ownNumber ? (
          <NoLimitUsageCard
            label="Conversations"
            used={conversationCount}
            line={OWN_NUMBER_USAGE.noConversationLimit}
            description="WhatsApp conversations this month"
          />
        ) : (
          <UsageCard
            label="Conversations"
            used={Math.max(0, conversationCount - ownNumberConversationCount)}
            limit={conversationLimit}
            description="WhatsApp conversations this month"
          />
        )}
        <UsageCard
          label="Broadcasts"
          used={broadcastCount}
          limit={broadcastLimit.maxBroadcasts}
          description="Broadcast messages this month"
        />
        <div className="rounded-xl border border-gray-100 bg-white p-5">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-gray-500">AI Sessions</p>
            <svg className="h-5 w-5 text-gray-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
            </svg>
          </div>
          <p className="mt-2 text-2xl font-bold text-gray-900">{aiCallCount.toLocaleString()}</p>
          <p className="mt-1 text-xs text-gray-400">Bot sessions this month</p>
        </div>
      </div>

      {/* M602 fair-use replies (R-D1) */}
      <ReplyUsageCard usage={replyUsage} />

      {/* WhatsApp Messaging Allowance */}
      <div className="mt-6 rounded-xl border border-gray-100 bg-white">
        <div className="flex items-start justify-between border-b border-gray-100 px-6 py-4">
          <div>
            <h2 className="text-sm font-semibold text-gray-900">{ownNumber ? OWN_NUMBER_USAGE.creditTitle : 'WhatsApp Messaging'}</h2>
            <p className="mt-0.5 text-xs text-gray-400">
              {ownNumber ? OWN_NUMBER_USAGE.creditLine : 'Messaging allowance, usage, and in-flight reservations'}
            </p>
          </div>
          {business.country_code && (
            <button
              onClick={openTopUp}
              className="shrink-0 rounded-lg bg-brand px-3 py-1.5 text-xs font-medium text-white hover:bg-brand-700 transition"
            >
              Top Up
            </button>
          )}
        </div>
        {messagingError ? (
          <div className="px-6 py-8 text-center">
            <svg className="mx-auto h-8 w-8 text-red-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <p className="mt-2 text-sm text-red-600">Unable to load messaging data</p>
            <p className="mt-1 text-xs text-gray-400">{messagingError}</p>
          </div>
        ) : messagingSummaries.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <svg className="mx-auto h-10 w-10 text-gray-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
            </svg>
            <p className="mt-2 text-sm text-gray-500">No messaging allowance</p>
            <p className="mt-1 text-xs text-gray-400">
              Messaging allowances are granted with your plan or trial.
            </p>
            {business.country_code && (
              <button
                onClick={openTopUp}
                className="mt-3 inline-flex items-center gap-1 text-sm font-medium text-brand hover:text-brand-700 transition"
              >
                Top Up Now
                <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
              </button>
            )}
          </div>
        ) : (
          <div className="divide-y divide-gray-50">
            {messagingSummaries.map((summary) => (
              <MessagingCurrencySection
                key={summary.currency}
                summary={summary}
                onTopUp={business.country_code ? openTopUp : undefined}
                ownNumber={ownNumber}
              />
            ))}
          </div>
        )}
      </div>

      {/* Top-Up Purchase History */}
      {topUpPurchases.length > 0 && (
        <div className="mt-6 rounded-xl border border-gray-100 bg-white">
          <div className="border-b border-gray-100 px-6 py-4">
            <h2 className="text-sm font-semibold text-gray-900">Top-Up History</h2>
            <p className="mt-0.5 text-xs text-gray-400">Messaging credit purchases</p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-50 text-xs text-gray-500">
                  <SortableTh {...topUpSort.sortProps('date')} className="px-6 py-3 font-medium">Date</SortableTh>
                  <SortableTh {...topUpSort.sortProps('amount')} className="px-6 py-3 font-medium text-right">Amount</SortableTh>
                  <SortableTh {...topUpSort.sortProps('gateway')} className="px-6 py-3 font-medium">Gateway</SortableTh>
                  <SortableTh {...topUpSort.sortProps('status')} className="px-6 py-3 font-medium">Status</SortableTh>
                </tr>
              </thead>
              <tbody>
                {topUpSort.sorted.map((p) => (
                  <tr key={p.id} className="border-b border-gray-50 last:border-0">
                    <td className="whitespace-nowrap px-6 py-3 text-gray-700">
                      {new Date(p.created_at).toLocaleDateString(undefined, {
                        year: 'numeric',
                        month: 'short',
                        day: 'numeric',
                      })}
                    </td>
                    <td className="whitespace-nowrap px-6 py-3 text-right font-medium text-gray-900">
                      {formatSmallestUnit(p.package_amount_minor, p.currency_code)}
                    </td>
                    <td className="px-6 py-3 text-gray-500 capitalize">{p.gateway}</td>
                    <td className="px-6 py-3">
                      <TopUpStatusBadge status={p.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Payment History */}
      <div className="mt-6 rounded-xl border border-gray-100 bg-white">
        <div className="border-b border-gray-100 px-6 py-4">
          <h2 className="text-sm font-semibold text-gray-900">Payment History</h2>
          <p className="mt-0.5 text-xs text-gray-400">All subscription payments for this business</p>
        </div>
        {payments.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <svg className="mx-auto h-10 w-10 text-gray-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 14l2 2 4-4m5 4.5V7a2 2 0 00-2-2H6a2 2 0 00-2 2v12.5l3.5-2 3.5 2 3.5-2 3.5 2z" />
            </svg>
            <p className="mt-2 text-sm text-gray-500">No payment history yet</p>
            {tier === 'free' && (
              <p className="mt-1 text-xs text-gray-400">
                Upgrade to a paid plan to see payment records here.
              </p>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-50 text-xs text-gray-500">
                  <SortableTh {...paymentSort.sortProps('date')} className="px-6 py-3 font-medium">Date</SortableTh>
                  <SortableTh {...paymentSort.sortProps('action')} className="px-6 py-3 font-medium">Action</SortableTh>
                  <SortableTh {...paymentSort.sortProps('plan')} className="px-6 py-3 font-medium">Plan</SortableTh>
                  <SortableTh {...paymentSort.sortProps('amount')} className="px-6 py-3 font-medium text-right">Amount</SortableTh>
                  <SortableTh {...paymentSort.sortProps('gateway')} className="px-6 py-3 font-medium">Gateway</SortableTh>
                  <SortableTh {...paymentSort.sortProps('status')} className="px-6 py-3 font-medium">Status</SortableTh>
                </tr>
              </thead>
              <tbody>
                {paymentSort.sorted.map((p) => (
                  <tr key={p.id} className="border-b border-gray-50 last:border-0">
                    <td className="whitespace-nowrap px-6 py-3 text-gray-700">
                      {new Date(p.created_at).toLocaleDateString(undefined, {
                        year: 'numeric',
                        month: 'short',
                        day: 'numeric',
                      })}
                    </td>
                    <td className="px-6 py-3">
                      <ActionBadge action={p.action} />
                    </td>
                    <td className="px-6 py-3 text-gray-700 capitalize">
                      {TIER_MARKETING_NAMES[p.plan as SubscriptionTier] || p.plan}
                    </td>
                    <td className="whitespace-nowrap px-6 py-3 text-right font-medium text-gray-900">
                      {p.amount === 0 ? '--' : formatSmallestUnit(p.amount, p.currency)}
                    </td>
                    <td className="px-6 py-3 text-gray-500 capitalize">{p.gateway === 'none' ? '--' : p.gateway}</td>
                    <td className="px-6 py-3">
                      <StatusBadge status={p.status} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Direct Transfer Fee Invoices */}
      {feeInvoices.length > 0 && (
        <div className="mt-6 rounded-xl border border-gray-100 bg-white">
          <div className="border-b border-gray-100 px-6 py-4">
            <h2 className="text-sm font-semibold text-gray-900">Direct Transfer Fee Invoices</h2>
            <p className="mt-0.5 text-xs text-gray-400">
              Platform fees on direct bank transfer payments, aggregated monthly
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-50 text-xs text-gray-500">
                  <SortableTh {...feeInvoiceSort.sortProps('invoice')} className="px-6 py-3 font-medium">Invoice #</SortableTh>
                  <SortableTh {...feeInvoiceSort.sortProps('period')} className="px-6 py-3 font-medium">Period</SortableTh>
                  <SortableTh {...feeInvoiceSort.sortProps('transfers')} className="px-6 py-3 font-medium text-right">Transfers</SortableTh>
                  <SortableTh {...feeInvoiceSort.sortProps('fee')} className="px-6 py-3 font-medium text-right">Fee Amount</SortableTh>
                  <SortableTh {...feeInvoiceSort.sortProps('status')} className="px-6 py-3 font-medium">Status</SortableTh>
                  <SortableTh {...feeInvoiceSort.sortProps('due')} className="px-6 py-3 font-medium">Due Date</SortableTh>
                  <th className="px-6 py-3 font-medium">Action</th>
                </tr>
              </thead>
              <tbody>
                {feeInvoiceSort.sorted.map((inv) => {
                  const isExpanded = expandedInvoices.has(inv.id);
                  const lineItems = Array.isArray(inv.line_items) ? inv.line_items : [];
                  return (
                    <Fragment key={inv.id}>
                      <tr className="border-b border-gray-50 last:border-0">
                        <td className="whitespace-nowrap px-6 py-3 font-mono text-xs text-gray-700">
                          {inv.invoice_number}
                        </td>
                        <td className="whitespace-nowrap px-6 py-3 text-gray-700">
                          {formatDateShort(inv.period_start)} &ndash; {formatDateShort(inv.period_end)}
                        </td>
                        <td className="px-6 py-3 text-right text-gray-700">{inv.transaction_count}</td>
                        <td className="whitespace-nowrap px-6 py-3 text-right font-medium text-gray-900">
                          {formatSmallestUnit(inv.total_fee_amount, inv.currency)}
                        </td>
                        <td className="px-6 py-3">
                          <FeeStatusBadge status={inv.status} />
                        </td>
                        <td className="whitespace-nowrap px-6 py-3 text-gray-700">
                          {formatDateShort(inv.due_date)}
                        </td>
                        <td className="px-6 py-3">
                          <div className="flex items-center gap-2">
                            {(inv.status === 'pending' || inv.status === 'overdue') && (
                              <a
                                href="mailto:support@waaiio.com?subject=Fee Invoice Payment — "
                                className="text-xs font-medium text-brand hover:text-brand-700"
                              >
                                Contact Support
                              </a>
                            )}
                            {inv.status === 'paid' && inv.paid_at && (
                              <span className="text-xs text-gray-400">
                                Paid {formatDateShort(inv.paid_at)}
                              </span>
                            )}
                            {lineItems.length > 0 && (
                              <button
                                onClick={() => {
                                  setExpandedInvoices((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(inv.id)) next.delete(inv.id);
                                    else next.add(inv.id);
                                    return next;
                                  });
                                }}
                                className="ml-1 text-xs text-gray-400 hover:text-gray-600"
                                title={isExpanded ? 'Hide details' : 'Show details'}
                              >
                                <svg
                                  className={`h-4 w-4 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                                  fill="none"
                                  stroke="currentColor"
                                  viewBox="0 0 24 24"
                                >
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                                </svg>
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                      {isExpanded && lineItems.length > 0 && (
                        <tr>
                          <td colSpan={7} className="bg-gray-50 px-6 py-3">
                            <p className="mb-2 text-xs font-medium text-gray-500">Fee Breakdown</p>
                            <div className="space-y-1">
                              {lineItems.map((item, idx) => (
                                <div key={idx} className="flex items-center justify-between text-xs">
                                  <span className="text-gray-600">
                                    {item.date ? formatDateShort(item.date) : `#${idx + 1}`}
                                    {item.description && ` — ${item.description}`}
                                  </span>
                                  <span className="text-gray-500">
                                    {formatSmallestUnit(item.amount, inv.currency)} transfer
                                    {' '}→{' '}
                                    <span className="font-medium text-gray-700">
                                      {formatSmallestUnit(item.fee, inv.currency)} fee
                                    </span>
                                  </span>
                                </div>
                              ))}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

/* ── Helper Components ────────────────────────────────────────── */

/** Own-number conversations (C37): the count, no limit, no badge colour, no bar. */
function NoLimitUsageCard({ label, used, line, description }: { label: string; used: number; line: string; description: string }) {
  return (
    <div className="rounded-xl border border-gray-100 bg-white p-5">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-gray-500">{label}</p>
        <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-bold text-gray-700">{used.toLocaleString()}</span>
      </div>
      <p className="mt-3 text-sm text-gray-700">{line}</p>
      <p className="mt-2 text-xs text-gray-400">{description}</p>
    </div>
  );
}

function UsageCard({
  label,
  used,
  limit,
  description,
}: {
  label: string;
  used: number;
  limit: number;
  description: string;
}) {
  const isUnlimited = limit >= 999999 || limit === Infinity;
  const pct = isUnlimited ? 0 : limit > 0 ? Math.min((used / limit) * 100, 100) : 0;
  const isNearLimit = !isUnlimited && pct >= 80;
  const isAtLimit = !isUnlimited && used >= limit;

  return (
    <div className="rounded-xl border border-gray-100 bg-white p-5">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-gray-500">{label}</p>
        <span
          className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${
            isAtLimit
              ? 'bg-red-100 text-red-700'
              : isNearLimit
                ? 'bg-amber-100 text-amber-700'
                : 'bg-green-100 text-green-700'
          }`}
        >
          {used} / {isUnlimited ? 'Unlimited' : limit.toLocaleString()}
        </span>
      </div>
      {!isUnlimited && (
        <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-gray-100">
          <div
            className={`h-full rounded-full transition-all ${
              isAtLimit ? 'bg-red-500' : isNearLimit ? 'bg-amber-500' : 'bg-brand'
            }`}
            style={{ width: `${pct}%` }}
          />
        </div>
      )}
      <p className="mt-2 text-xs text-gray-400">{description}</p>
    </div>
  );
}

function ActionBadge({ action }: { action: string }) {
  const styles: Record<string, string> = {
    upgrade: 'bg-brand-50 text-brand-700',
    renewal: 'bg-blue-50 text-blue-700',
    downgrade: 'bg-gray-100 text-gray-600',
  };
  return (
    <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ${styles[action] || 'bg-gray-100 text-gray-600'}`}>
      {action}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    success: 'bg-green-100 text-green-700',
    failed: 'bg-red-100 text-red-700',
    pending: 'bg-yellow-100 text-yellow-700',
  };
  return (
    <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ${styles[status] || 'bg-gray-100 text-gray-600'}`}>
      {status}
    </span>
  );
}

function FeeStatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    paid: 'bg-green-100 text-green-700',
    pending: 'bg-yellow-100 text-yellow-700',
    overdue: 'bg-red-100 text-red-700',
    waived: 'bg-gray-100 text-gray-500',
    cancelled: 'bg-gray-100 text-gray-500',
  };
  return (
    <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ${styles[status] || 'bg-gray-100 text-gray-600'}`}>
      {status}
    </span>
  );
}

/* ── Messaging Section ───────────────────────────────────────── */

const ALLOWANCE_TYPE_LABELS: Record<string, string> = {
  trial_grant: 'Trial',
  subscription_included: 'Plan Included',
  purchased: 'Purchased',
  promotional: 'Promotional',
};

function MessagingCurrencySection({ summary, onTopUp, ownNumber = false }: { summary: CurrencyMessagingSummary; onTopUp?: () => void; ownNumber?: boolean }) {
  const now = new Date();
  const hasActivity = summary.charged > 0 || summary.reserved > 0 || summary.available > 0 || summary.totalAllocated > 0;

  // Find earliest non-expired expiry for renewal display
  const nextExpiry = summary.allowances
    .filter((a) => a.expires_at && new Date(a.expires_at) > now)
    .map((a) => new Date(a.expires_at!))
    .sort((a, b) => a.getTime() - b.getTime())[0];

  // Check if all allowances are expired
  const allExpired = summary.allowances.length > 0 &&
    summary.allowances.every((a) => a.expires_at && new Date(a.expires_at) <= now);

  return (
    <div className="px-6 py-5">
      {/* Currency header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-gray-900">{summary.currency}</span>
          {allExpired && (
            <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700">
              Expired
            </span>
          )}
        </div>
        {nextExpiry && !allExpired && (
          <span className="text-xs text-gray-400">
            Renews/expires {formatDateShort(nextExpiry.toISOString())}
          </span>
        )}
      </div>

      {/* Financial summary grid */}
      {hasActivity && (
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          {/* Available */}
          <div className="rounded-lg border border-gray-100 bg-gray-50 p-3">
            <p className="text-xs font-medium text-gray-500">Available</p>
            <p className="mt-1 text-lg font-bold text-gray-900">
              {formatSmallestUnit(summary.available, summary.currency)}
            </p>
            <p className="mt-0.5 text-xs text-gray-400">Ready to spend</p>
          </div>

          {/* Charged / Used */}
          <div className="rounded-lg border border-gray-100 bg-gray-50 p-3">
            <p className="text-xs font-medium text-gray-500">Charged</p>
            <p className="mt-1 text-lg font-bold text-gray-900">
              {summary.hasSpendPeriod
                ? formatSmallestUnit(summary.charged, summary.currency)
                : '--'}
            </p>
            <p className="mt-0.5 text-xs text-gray-400">
              {summary.hasSpendPeriod ? 'Confirmed this month' : 'No activity this month'}
            </p>
          </div>

          {/* Reserved / Pending */}
          <div className="rounded-lg border border-gray-100 bg-gray-50 p-3">
            <p className="text-xs font-medium text-gray-500">Reserved</p>
            <p className={`mt-1 text-lg font-bold ${summary.reserved > 0 ? 'text-amber-600' : 'text-gray-900'}`}>
              {summary.hasSpendPeriod
                ? formatSmallestUnit(summary.reserved, summary.currency)
                : '--'}
            </p>
            <p className="mt-0.5 text-xs text-gray-400">
              {summary.reserved > 0 ? 'In-flight, pending settlement' : summary.hasSpendPeriod ? 'No pending reservations' : 'No activity this month'}
            </p>
          </div>
        </div>
      )}

      {/* Low/zero-balance recovery CTA */}
      {hasActivity && summary.available === 0 && onTopUp && (
        <div className="mt-3 flex items-center gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3">
          <svg className="h-5 w-5 shrink-0 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <div className="flex-1">
            <p className="text-sm font-medium text-red-800">Messaging credit exhausted</p>
            <p className="mt-0.5 text-xs text-red-600">
              Your available messaging credit has reached zero. Top up to ensure continued service.
              {ownNumber && ` ${OWN_NUMBER_USAGE.repliesNotAffected}`}
            </p>
          </div>
          <button
            onClick={onTopUp}
            className="shrink-0 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700 transition"
          >
            Top Up Now
          </button>
        </div>
      )}
      {hasActivity && summary.available > 0 && summary.available <= summary.totalAllocated * 0.1 && onTopUp && (
        <div className="mt-3 flex items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3">
          <svg className="h-5 w-5 shrink-0 text-amber-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <div className="flex-1">
            <p className="text-sm font-medium text-amber-800">Low messaging credit</p>
            <p className="mt-0.5 text-xs text-amber-600">
              {formatSmallestUnit(summary.available, summary.currency)} remaining. Top up to avoid interruptions.
              {ownNumber && ` ${OWN_NUMBER_USAGE.repliesNotAffected}`}
            </p>
          </div>
          <button
            onClick={onTopUp}
            className="shrink-0 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700 transition"
          >
            Top Up
          </button>
        </div>
      )}

      {/* Spend cap indicator (only if spend period exists) */}
      {summary.hasSpendPeriod && summary.cap > 0 && (() => {
        const capUsed = summary.charged + summary.reserved;
        const isAtCap = capUsed >= summary.cap;
        return (
          <div className="mt-3">
            <div className="flex items-center justify-between text-xs text-gray-500">
              <span>Monthly spend cap</span>
              <div className="flex items-center gap-2">
                <span>
                  {formatSmallestUnit(capUsed, summary.currency)}
                  {' / '}
                  {formatSmallestUnit(summary.cap, summary.currency)}
                </span>
                {isAtCap && onTopUp && (
                  <button
                    onClick={onTopUp}
                    className="font-medium text-brand hover:text-brand-700 transition"
                  >
                    Top Up
                  </button>
                )}
              </div>
            </div>
            <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-gray-100">
              <div
                className={`h-full rounded-full transition-all ${
                  isAtCap
                    ? 'bg-red-500'
                    : capUsed >= summary.cap * 0.8
                      ? 'bg-amber-500'
                      : 'bg-brand'
                }`}
                style={{
                  width: `${Math.min((capUsed / summary.cap) * 100, 100)}%`,
                }}
              />
            </div>
          </div>
        );
      })()}

      {/* Allowance breakdown */}
      {summary.allowances.length > 0 && (
        <div className="mt-4">
          <p className="text-xs font-medium text-gray-500">Allowance Sources</p>
          <div className="mt-2 space-y-1.5">
            {summary.allowances.map((a) => {
              const isExpired = a.expires_at ? new Date(a.expires_at) <= now : false;
              return (
                <div
                  key={a.id}
                  className={`flex items-center justify-between rounded-md px-3 py-1.5 text-xs ${
                    isExpired ? 'bg-gray-50 text-gray-400' : 'bg-white text-gray-700'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${
                      isExpired
                        ? 'bg-gray-100 text-gray-400'
                        : a.type === 'trial_grant'
                          ? 'bg-purple-50 text-purple-700'
                          : a.type === 'purchased'
                            ? 'bg-blue-50 text-blue-700'
                            : 'bg-green-50 text-green-700'
                    }`}>
                      {ALLOWANCE_TYPE_LABELS[a.type] || a.type}
                    </span>
                    {isExpired && (
                      <span className="text-xs text-red-400">Expired</span>
                    )}
                    {a.expires_at && !isExpired && (
                      <span className="text-gray-400">
                        expires {formatDateShort(a.expires_at)}
                      </span>
                    )}
                  </div>
                  <div className="text-right">
                    <span className={isExpired ? 'line-through' : 'font-medium'}>
                      {formatSmallestUnit(a.remaining_minor, a.currency_code)}
                    </span>
                    <span className="text-gray-400">
                      {' / '}
                      {formatSmallestUnit(a.amount_minor, a.currency_code)}
                    </span>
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

function TopUpStatusBadge({ status }: { status: string }) {
  const config: Record<string, { label: string; className: string }> = {
    completed: { label: 'Completed', className: 'bg-green-100 text-green-700' },
    pending: { label: 'Pending', className: 'bg-yellow-100 text-yellow-700' },
    failed: { label: 'Failed', className: 'bg-red-100 text-red-700' },
    refunded: { label: 'Refunded', className: 'bg-gray-100 text-gray-700' },
    partially_refunded: { label: 'Partial Refund', className: 'bg-amber-100 text-amber-700' },
    disputed: { label: 'Disputed', className: 'bg-red-100 text-red-700' },
    review: { label: 'Under Review', className: 'bg-orange-100 text-orange-700' },
  };
  const c = config[status] || { label: status, className: 'bg-gray-100 text-gray-600' };
  return (
    <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${c.className}`}>
      {c.label}
    </span>
  );
}

/* ── Formatters ───────────────────────────────────────────────── */

function formatCurrency(amount: number, currency: string | null | undefined): string {
  if (!currency) return `${amount.toLocaleString()}`;
  const symbols: Record<string, string> = {
    NGN: '\u20A6',
    USD: '$',
    GBP: '\u00A3',
    CAD: 'CA$',
    GHS: 'GH\u20B5',
    INR: '\u20B9',
  };
  const sym = symbols[currency.toUpperCase()] || currency + ' ';
  return `${sym}${amount.toLocaleString()}`;
}

function formatDateShort(dateStr: string): string {
  return new Date(dateStr).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function formatSmallestUnit(amount: number, currency: string | null | undefined): string {
  // Convert from smallest unit (kobo/cents) to major unit
  const major = amount / 100;
  return formatCurrency(major, currency);
}
