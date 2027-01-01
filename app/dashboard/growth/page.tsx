'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import { useBusiness } from '@/components/dashboard/DashboardProvider';
import { createClient } from '@/lib/supabase/client';
import { PageHelp } from '@/components/dashboard/PageHelp';
import EmptyState from '@/components/dashboard/EmptyState';
import { useOwnNumberInUse } from '@/hooks/useOwnNumberInUse';
import { getBalance } from '@/lib/growth/credit-service';

interface GrowthMetrics {
  totalContacts: number;
  whatsappEligible: number;
  needConsent: number;
  optedOut: number;
  creditsAvailable: number;
}

interface RecentActivity {
  id: string;
  type: string;
  description: string;
  created_at: string;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });
}

export default function GrowthOverviewPage() {
  const business = useBusiness();
  // I7 (Owner point 26): no campaigns for a shop on its own number.
  const ownNumber = useOwnNumberInUse(business.id);
  const supabase = createClient();

  const [metrics, setMetrics] = useState<GrowthMetrics>({
    totalContacts: 0,
    whatsappEligible: 0,
    needConsent: 0,
    optedOut: 0,
    creditsAvailable: 0,
  });
  const [recentActivity, setRecentActivity] = useState<RecentActivity[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Only the latest load may write state, so a slow load for a previous business
  // can't overwrite the current one.
  const loadSeq = useRef(0);

  // Owner decision 2027-01-01 (#1720, option A):
  //   Eligible     = contacts whose latest WhatsApp-marketing consent is granted
  //                  and unexpired (verifyConsent's rule) and who are not opted out;
  //   Need Consent = every other contact who is not opted out;
  //   Credits      = getBalance().available;
  //   Recent activity = the latest imports and campaigns.
  // "Opted out" is an active messaging_opt_outs row (resubscribed_at IS NULL) on the
  // whatsapp or all channel, as in ruleOptOutState. Global rows (business_id NULL)
  // are not readable by the shop owner (237 owners_read), so only this business's
  // rows count here. Phones are compared by digits: opt-outs and consents are
  // stored with a leading +, imported contacts as imported.
  // Any failed read shows an error, never zeros.
  const loadData = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    const PAGE = 1000;
    const digits = (phone: unknown) => String(phone ?? '').replace(/\D/g, '');
    async function readAll<T>(build: () => any): Promise<T[]> {
      const rows: T[] = [];
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await build().range(from, from + PAGE - 1);
        if (error) throw error;
        rows.push(...((data || []) as T[]));
        if (!data || data.length < PAGE) return rows;
      }
    }

    try {
      const [contactsRes, optOutRes, contacts, consents, activeOptOuts, importsRes, campaignsRes, credits] = await Promise.all([
        // Imported contacts
        supabase
          .from('growth_contacts')
          .select('*', { count: 'exact', head: true })
          .eq('business_id', business.id),
        // Opted out: the same rule as the Eligible count (ruleOptOutState):
        // active (resubscribed_at IS NULL) on the whatsapp or all channel.
        supabase
          .from('messaging_opt_outs')
          .select('*', { count: 'exact', head: true })
          .eq('business_id', business.id)
          .in('channel', ['whatsapp', 'all'])
          .is('resubscribed_at', null),
        readAll<{ id: string; phone: string }>(() => supabase
          .from('growth_contacts')
          .select('id, phone')
          .eq('business_id', business.id)
          .order('id', { ascending: true })),
        // Newest first, so the first row per phone is that phone's latest consent.
        readAll<{ id: string; phone: string; status: string | null; expires_at: string | null }>(() => supabase
          .from('customer_consents')
          .select('id, phone, status, expires_at')
          .eq('business_id', business.id)
          .eq('channel', 'whatsapp')
          .eq('purpose', 'marketing')
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })),
        readAll<{ id: string; phone: string }>(() => supabase
          .from('messaging_opt_outs')
          .select('id, phone')
          .eq('business_id', business.id)
          .in('channel', ['whatsapp', 'all'])
          .is('resubscribed_at', null)
          .order('id', { ascending: true })),
        supabase
          .from('growth_imports')
          .select('id, filename, created_at')
          .eq('business_id', business.id)
          .order('created_at', { ascending: false })
          .limit(10),
        supabase
          .from('growth_campaigns')
          .select('id, name, created_at')
          .eq('business_id', business.id)
          .order('created_at', { ascending: false })
          .limit(10),
        getBalance(supabase, business.id),
      ]);
      for (const res of [contactsRes, optOutRes, importsRes, campaignsRes]) {
        if (res.error) throw res.error;
      }
      if (seq !== loadSeq.current) return;

      const now = Date.now();
      const latestConsent = new Map<string, { status: string | null; expires_at: string | null }>();
      for (const c of consents) {
        const key = digits(c.phone);
        if (key && !latestConsent.has(key)) latestConsent.set(key, c);
      }
      const optedOut = new Set(activeOptOuts.map(o => digits(o.phone)));
      let whatsappEligible = 0;
      let needConsent = 0;
      for (const contact of contacts) {
        const key = digits(contact.phone);
        if (optedOut.has(key)) continue;
        const consent = latestConsent.get(key);
        const granted = consent?.status === 'granted' && !(consent.expires_at && new Date(consent.expires_at).getTime() < now);
        if (granted) whatsappEligible++;
        else needConsent++;
      }

      setMetrics({
        totalContacts: contactsRes.count ?? 0,
        whatsappEligible,
        needConsent,
        optedOut: optOutRes.count ?? 0,
        creditsAvailable: credits.available,
      });
      setRecentActivity([
        ...((importsRes.data || []) as Array<{ id: string; filename: string | null; created_at: string }>).map(i => ({
          id: `import-${i.id}`, type: 'Import', description: i.filename || 'Contacts', created_at: i.created_at,
        })),
        ...((campaignsRes.data || []) as Array<{ id: string; name: string; created_at: string }>).map(c => ({
          id: `campaign-${c.id}`, type: 'Campaign', description: c.name, created_at: c.created_at,
        })),
      ].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 10));
      setLoadError(null);
    } catch {
      if (seq !== loadSeq.current) return;
      setLoadError('Failed to load');
    }
    setLoading(false);
  }, [business.id, supabase]);

  useEffect(() => {
    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [business.id]);

  const metricCards = [
    { label: 'Imported Contacts', value: metrics.totalContacts, color: 'text-brand-700 dark:text-brand-300' },
    { label: 'WhatsApp Eligible', value: metrics.whatsappEligible, color: 'text-green-700 dark:text-green-300' },
    { label: 'Need Consent', value: metrics.needConsent, color: 'text-amber-700 dark:text-amber-300' },
    { label: 'Opted Out', value: metrics.optedOut, color: 'text-red-700 dark:text-red-300' },
    { label: 'Credits Available', value: metrics.creditsAvailable, color: 'text-blue-700 dark:text-blue-300' },
  ];

  return (
    <div className="mx-auto max-w-4xl px-4 py-6 sm:px-6">
      {/* Header */}
      <div className="mb-6">
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Growth</h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
          Import contacts, manage consent, and run outreach campaigns
        </p>
        <PageHelp
          pageKey="growth"
          title="Growth Engine"
          description="Import your contacts, manage WhatsApp consent, and create campaigns to grow your business. Start by importing contacts from a CSV file."
        />
      </div>

      {/* Loading */}
      {loading && (
        <div className="flex items-center justify-center py-16">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand-600 border-t-transparent" />
        </div>
      )}

      {!loading && loadError && (
        <p role="alert" className="mb-6 rounded-lg bg-red-50 p-3 text-sm text-red-700">{loadError} <button onClick={loadData} className="underline">Try again</button></p>
      )}

      {!loading && !loadError && (
        <>
          {/* Metric cards */}
          <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {metricCards.map((card) => (
              <div
                key={card.label}
                className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-4"
              >
                <p className="text-xs font-medium text-gray-500 dark:text-gray-400">{card.label}</p>
                <p className={`mt-1 text-2xl font-bold ${card.color}`}>{card.value}</p>
              </div>
            ))}
          </div>

          {/* CTA buttons */}
          <div className="mb-6 flex flex-wrap gap-3">
            <Link
              href="/dashboard/growth/import"
              className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700 transition-colors"
            >
              Import Contacts
            </Link>
            {!ownNumber && (
              <Link
                href="/dashboard/growth/campaigns"
                className="rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
              >
                Create Campaign
              </Link>
            )}
          </div>

          {/* Recent activity */}
          {recentActivity.length === 0 ? (
            <EmptyState
              icon={'\uD83D\uDE80'}
              title="No activity yet"
              description="Import contacts to get started with your growth engine"
              actionLabel="Import Contacts"
              actionHref="/dashboard/growth/import"
            />
          ) : (
            <div>
              <h2 className="mb-3 text-lg font-semibold text-gray-900 dark:text-white">Recent Activity</h2>
              <div className="space-y-2">
                {recentActivity.map((activity) => (
                  <div
                    key={activity.id}
                    className="flex items-center justify-between rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-4 py-3"
                  >
                    <div>
                      <span className="inline-flex items-center rounded-full bg-brand-100 dark:bg-brand-900/30 px-2 py-0.5 text-xs font-medium text-brand-700 dark:text-brand-300 mr-2">
                        {activity.type}
                      </span>
                      <span className="text-sm text-gray-900 dark:text-white">{activity.description}</span>
                    </div>
                    <span className="text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap ml-4">
                      {formatDate(activity.created_at)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
