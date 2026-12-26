'use client';

import { useEffect, useState } from 'react';
import { MerchantTaxSettings } from '@/components/dashboard/settings/MerchantTaxSettings';
import { CustomerFeeSettings } from '@/components/dashboard/settings/CustomerFeeSettings';
import { loadCountries } from '@/lib/countries';
import { getCurrencyCode } from '@/lib/constants';
import { useSearchParams } from 'next/navigation';
import { useBusiness, useCapabilities } from '@/components/dashboard/DashboardProvider';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { IntegrationsTab } from '@/components/dashboard/settings/IntegrationsTab';
import { BusinessTab } from './tabs/BusinessTab';
import { PaymentsTab } from './tabs/PaymentsTab';
import { FeaturesTab } from './tabs/FeaturesTab';
import { NotificationsTab } from './tabs/NotificationsTab';
import { AccountTab } from './tabs/AccountTab';
import { PageHelp } from '@/components/dashboard/PageHelp';

const defaultTabSections = {
  business: ['profile'],
  payments: ['gateway'],
  features: ['queue'],
  integrations: [],
  notifications: ['notification_preferences'],
  account: ['plan'],
};
type SettingsTab = keyof typeof defaultTabSections;

export default function SettingsPage() {
  const business = useBusiness();
  const [taxSettingsAvailable, setTaxSettingsAvailable] = useState(false);
  useEffect(() => {
    let active = true; setTaxSettingsAvailable(false);
    const expected: Record<string, string> = { NG: 'NGN', UK: 'GBP', US: 'USD', CA: 'CAD' };
    if (business.country_code && expected[business.country_code]) {
      loadCountries().then(() => { if (active) setTaxSettingsAvailable(getCurrencyCode(business.country_code as CountryCode) === expected[business.country_code!]); }).catch(() => {});
    }
    return () => { active = false; };
  }, [business.country_code]);
  const country = (business.country_code || 'NG') as CountryCode;
  const { capabilities } = useCapabilities();
  const curr = formatCurrency(0, country).charAt(0);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // Read the query from the router, not window.location: on an in-app <Link>
  // click, Next updates the address bar only after this page first renders.
  const searchParams = useSearchParams();
  const initialTab = (() => {
    const tab = searchParams.get('tab');
    if (tab === 'account' || tab === 'payments' || tab === 'features' || tab === 'integrations' || tab === 'notifications' || tab === 'business') return tab;
    return 'business' as const;
  })();
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [openSections, setOpenSections] = useState<string[]>(() => {
    const section = searchParams.get('section');
    if (initialTab === 'payments') return [section === 'recurring' ? 'recurring' : 'gateway'];
    if (initialTab === 'business' && section === 'hours') return ['profile', 'hours'];
    if (initialTab === 'features' && section === 'notifications') return ['notifications']; // #1193 "Set up your alerts"
    return [initialTab === 'account' ? 'plan' : initialTab === 'features' ? 'queue' : 'profile'];
  });
  function selectTab(tab: SettingsTab) {
    setActiveTab(tab);
    setOpenSections(defaultTabSections[tab]);
  }
  const toggleSection = (section: string) => {
    setOpenSections((prev) =>
      prev.includes(section) ? prev.filter((s) => s !== section) : [...prev, section]
    );
  };

  const tabProps = {
    business,
    capabilities,
    country,
    curr,
    saving,
    setSaving,
    saved,
    setSaved,
    openSections,
    toggleSection,
  };

  return (
    <div>
      <h1 className="text-2xl font-bold text-gray-900">Settings</h1>
      <p className="mt-1 text-sm text-gray-500">Set up your business profile, operating hours, payment options, and how your WhatsApp bot works.</p>
      <PageHelp
        pageKey="settings"
        title="Settings"
        description="Configure your account, operating hours, payment gateways, and notification preferences."
      />

      {/* Tabs */}
      <div className="relative mt-4">
        <label className="block md:hidden">
          <span className="sr-only">Settings section</span>
          <select
            value={activeTab}
            onChange={event => selectTab(event.target.value as SettingsTab)}
            className="w-full rounded-lg border border-gray-300 bg-white px-3 py-2.5 text-base font-medium text-gray-900"
          >
            <option value="business">Business</option>
            <option value="payments">Payments &amp; Delivery</option>
            <option value="features">Features</option>
            <option value="integrations">Integrations</option>
            <option value="notifications">Notifications</option>
            <option value="account">Account</option>
          </select>
        </label>
        <div className="hidden gap-1 overflow-x-auto scrollbar-hide rounded-lg bg-gray-100 p-1 md:flex">
          <button
            onClick={() => selectTab('business')}
            className={`flex shrink-0 items-center gap-2 rounded-md px-4 py-2.5 text-sm font-medium transition ${
              activeTab === 'business' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" /></svg>
            Business
          </button>
          <button
            onClick={() => selectTab('payments')}
            className={`flex shrink-0 items-center gap-2 rounded-md px-4 py-2.5 text-sm font-medium transition ${
              activeTab === 'payments' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z" /></svg>
            Payments & Delivery
          </button>
          <button
            onClick={() => selectTab('features')}
            className={`flex shrink-0 items-center gap-2 rounded-md px-4 py-2.5 text-sm font-medium transition ${
              activeTab === 'features' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /></svg>
            Features
          </button>
          <button
            onClick={() => selectTab('integrations')}
            className={`flex shrink-0 items-center gap-2 rounded-md px-4 py-2.5 text-sm font-medium transition ${
              activeTab === 'integrations' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" /></svg>
            Integrations
          </button>
          <button
            onClick={() => selectTab('notifications')}
            className={`flex shrink-0 items-center gap-2 rounded-md px-4 py-2.5 text-sm font-medium transition ${
              activeTab === 'notifications' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" /></svg>
            Notifications
          </button>
          <button
            onClick={() => selectTab('account')}
            className={`flex shrink-0 items-center gap-2 rounded-md px-4 py-2.5 text-sm font-medium transition ${
              activeTab === 'account' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" /></svg>
            Account
          </button>
        </div>
      </div>


      {/* ═══ BUSINESS TAB ═══ */}
      {activeTab === 'business' && (
        <BusinessTab {...tabProps} />
      )}

      {/* ═══ PAYMENTS TAB ═══ */}
      {activeTab === 'payments' && (
        <><PaymentsTab {...tabProps} />
          {taxSettingsAvailable && <MerchantTaxSettings businessId={business.id} />}
          {/* The section decides for itself whether it may be shown: a closed country renders
              nothing, and there is no plan check (F4). */}
          <CustomerFeeSettings businessId={business.id} reveal={searchParams.get('section') === 'customer-fee'} />
        </>
      )}

      {/* ═══ FEATURES TAB ═══ */}
      {activeTab === 'features' && (
        <FeaturesTab {...tabProps} />
      )}

      {/* ═══ INTEGRATIONS TAB ═══ */}
      {activeTab === 'integrations' && (
        <div className="mt-6 max-w-3xl">
          <IntegrationsTab businessId={business.id} subscriptionTier={business.subscription_tier || 'free'} />
        </div>
      )}

      {/* ═══ NOTIFICATIONS TAB ═══ */}
      {activeTab === 'notifications' && (
        <NotificationsTab {...tabProps} />
      )}

      {/* ═══ ACCOUNT TAB ═══ */}
      {activeTab === 'account' && (
        <AccountTab {...tabProps} />
      )}
    </div>
  );
}
