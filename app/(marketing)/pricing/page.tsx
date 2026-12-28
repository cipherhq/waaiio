'use client';

import Link from 'next/link';
import { useState, useEffect, useRef } from 'react';
import { motion } from 'framer-motion';
import { useOwnNumberOpen } from '@/hooks/useOwnNumberOpen';
import { useCustomerFeePublicFrom } from '@/hooks/useCustomerFeePublicFrom';
import { CUSTOMER_FEE_HIDDEN_FEES_ADDITION } from '@/lib/payments/customerFeePublicWords';
import { MESSAGING_CREDIT_CHARGES, META_BILLS_YOU } from '@/lib/own-number-words';
import AnimatedSection from '@/components/marketing/AnimatedSection';
import { formatCurrency, TIER_FEATURES, TIER_TRANSACTION_LIMITS, type CountryCode, type SubscriptionTier } from '@/lib/constants';
import { billingPeriodEndFrom, type BillingInterval } from '@/lib/payments/billingInterval';
import { CAPABILITIES } from '@/lib/capabilities/types';
import { preBusinessTierRequirements } from '@/shared/capabilities';
import { useRiderDispatchOn, visibleCapabilities } from '@/lib/rider-dispatch/visibility';

/** DTO shape returned by /api/public/pricing */
interface PricingProjection {
  trialDays: number;
  annualDiscountPercentage: number;
  tierFees: Record<string, { feePercentage: number }>;
  categoryFees: Record<string, { label: string; feePercentage: number }>;
  byoFeePolicy: string;
  country: {
    code: string;
    name: string;
    currencyCode: string;
    currencySymbol: string;
    currencyLocale: string;
    flag: string;
    gateway: string;
    pricing: Record<string, { price: number; feeFlat: number; feePercentage: number }>;
    // F18/S12 slice 7 (display only): the cadences this country may start, and per-paid-tier term totals
    // for each enabled non-month cadence. Optional so an older/omitted projection renders month-only.
    billing?: {
      enabledIntervals: BillingInterval[];
      tiers: Record<string, Partial<Record<BillingInterval, { amountMajor: number; savingPct: number }>>>;
    };
  };
  countries: Array<{
    code: string;
    name: string;
    currencyCode: string;
    currencySymbol: string;
    currencyLocale: string;
    flag: string;
    gateway: string;
    pricing: Record<string, { price: number; feeFlat: number; feePercentage: number }>;
  }>;
}

export default function PricingPage() {
  // S10: pre-business surface (no business country) — global-default tier map, inert today. See TODO.
  const tierRequirements = preBusinessTierRequirements();
  const [country, setCountry] = useState<CountryCode>('NG');
  // F18/S12 slice 7: the chosen billing cadence for display. Defaults to monthly; a country where only
  // 'month' is enabled never shows a chooser, so this stays 'month' (inert, unchanged from today).
  const [billingInterval, setBillingInterval] = useState<BillingInterval>('month');
  const [projection, setProjection] = useState<PricingProjection | null>(null);
  const [loadError, setLoadError] = useState(false);
  const ownNumberOpen = useOwnNumberOpen();
  const customerFeeWords = useCustomerFeePublicFrom() !== null;
  const riderDispatchOn = useRiderDispatchOn();

  const requestVersion = useRef(0);
  useEffect(() => {
    fetchProjection(country);
    return () => { requestVersion.current += 1; };
  }, [country]);

  async function fetchProjection(cc: string) {
    const version = ++requestVersion.current;
    try {
      setLoadError(false);
      const res = await fetch(`/api/public/pricing?country=${cc}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: PricingProjection = await res.json();
      if (!data.trialDays || !data.country?.pricing) throw new Error('Malformed projection');
      if (version === requestVersion.current) setProjection(data);
    } catch {
      if (version !== requestVersion.current) return;
      setLoadError(true);
      setProjection(null);
    }
  }

  // Fail-closed: show pricing-unavailable state
  if (loadError) {
    return (
      <section className="py-32 text-center">
        <div className="mx-auto max-w-md px-4">
          <h1 className="text-2xl font-bold text-gray-900">Pricing temporarily unavailable</h1>
          <p className="mt-3 text-gray-600">We&apos;re having trouble loading pricing information. Please try again in a moment.</p>
          <button onClick={() => fetchProjection(country)} className="mt-6 rounded-full bg-brand px-6 py-3 text-sm font-bold text-white hover:bg-brand-600 transition">
            Try Again
          </button>
        </div>
      </section>
    );
  }

  if (!projection || projection.country.code !== country) {
    return (
      <section className="py-32 text-center">
        <div className="mx-auto max-w-md px-4">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-brand border-t-transparent" />
          <p className="mt-4 text-sm text-gray-500">Loading pricing...</p>
        </div>
      </section>
    );
  }

  const { trialDays, tierFees, categoryFees, byoFeePolicy } = projection;
  const countryPricing = projection.country.pricing;
  const countryList = projection.countries;

  // F18/S12 slice 7 (server decides; the browser only displays): the enabled cadences for this country and
  // the per-cadence term totals. Defaults to month-only when the projection omits billing, so the page is
  // unchanged (minus the removed teaser) until a country is enabled. A cadence the server did not enable is
  // never selectable, so the display can never show a cadence checkout would refuse.
  const billing = projection.country.billing;
  const enabledIntervals: BillingInterval[] = billing?.enabledIntervals ?? ['month'];
  const activeInterval: BillingInterval = enabledIntervals.includes(billingInterval) ? billingInterval : 'month';
  const intervalLabel = (iv: BillingInterval) => (iv === 'month' ? 'Pay monthly' : iv === 'quarter' ? 'Pay quarterly' : 'Pay yearly');

  // Plan prices use the currency symbol set for the country in admin (e.g. "CA$" for Canada). The country's
  // own locale writes CAD as a bare "$", which reads as US dollars on a page where visitors switch between
  // the US and Canada. Same number format as formatCurrency; only the symbol part is swapped. Falls back to
  // formatCurrency when the projection carries no symbol/locale/code. Display only: amounts are unchanged.
  const { currencyCode, currencyLocale, currencySymbol } = projection.country;
  function displayPrice(amount: number): string {
    if (!currencySymbol || !currencyCode || !currencyLocale) return formatCurrency(amount, country);
    try {
      const hasCents = amount % 1 !== 0;
      return new Intl.NumberFormat(currencyLocale, {
        style: 'currency',
        currency: currencyCode,
        minimumFractionDigits: hasCents ? 2 : 0,
        maximumFractionDigits: hasCents ? 2 : 0,
      }).formatToParts(amount).map(part => (part.type === 'currency' ? currencySymbol : part.value)).join('');
    } catch {
      return formatCurrency(amount, country);
    }
  }

  // The price string, cadence note, saving and renewal for one paid tier at the active cadence. Month is the
  // existing monthly price (unchanged); a non-month cadence shows the server-computed term total (which equals
  // what checkout charges), "You save X%", and the renewal date if the shop paid today.
  function cadenceDisplay(tier: 'growth' | 'business'): { price: string; note: string; saving: string | null; renews: string | null } {
    const entry = activeInterval !== 'month' ? billing?.tiers?.[tier]?.[activeInterval] : undefined;
    if (!entry) {
      return { price: displayPrice(countryPricing[tier].price), note: '/month', saving: null, renews: null };
    }
    const note = activeInterval === 'quarter' ? '/quarter' : '/year';
    const saving = entry.savingPct > 0 ? `You save ${entry.savingPct}%` : null;
    const renews = `Renews ${billingPeriodEndFrom(new Date(), activeInterval).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`;
    return { price: displayPrice(entry.amountMajor), note, saving, renews };
  }
  const growthCadence = cadenceDisplay('growth');
  const businessCadence = cadenceDisplay('business');

  return (
    <>
      {/* Hero */}
      <section className="bg-gradient-to-b from-brand-50/50 to-white py-16 lg:py-20">
        <div className="mx-auto max-w-6xl px-4 text-center">
          <p className="text-xs font-bold uppercase tracking-widest text-brand">Pricing</p>
          <h1 className="mt-3 text-4xl font-extrabold text-gray-900 lg:text-5xl">
            Simple, transparent pricing
          </h1>
          <p className="mx-auto mt-4 max-w-2xl text-lg text-gray-600">
            Try every Pro and Premium feature free for {trialDays} days. Starter has no monthly fee: a {tierFees.free.feePercentage}% Waaiio fee applies to each paid transaction from day one, and payment gateway fees are paid by your business. Category rates and custom agreements may differ. Free reservations don&apos;t count.
          </p>

          {/* Country picker */}
          <div className="mt-8 flex flex-wrap items-center justify-center gap-2">
            {countryList.map((c) => (
              <button
                key={c.code}
                onClick={() => setCountry(c.code as CountryCode)}
                className={`flex items-center gap-1.5 rounded-full border px-4 py-2 text-sm font-medium transition ${
                  country === c.code
                    ? 'border-brand bg-brand-50 text-brand'
                    : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300'
                }`}
              >
                <span>{c.flag}</span>
                <span>{c.name}</span>
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Pricing Cards */}
      <section className="bg-white py-16">
        <AnimatedSection>
          <div className="mx-auto max-w-6xl px-4">
            {/* F18/S12 slice 7: cadence chooser shown only where the server enables more than monthly.
                Q2=A — only enabled cadences appear; no "coming soon" teaser. Month-only countries (the
                inert default) show the plain monthly label, unchanged. */}
            {enabledIntervals.length > 1 ? (
              <div className="mb-8 flex flex-wrap items-center justify-center gap-2" role="group" aria-label="Billing cadence">
                {enabledIntervals.map((iv) => (
                  <button
                    key={iv}
                    type="button"
                    aria-pressed={activeInterval === iv}
                    onClick={() => setBillingInterval(iv)}
                    className={`rounded-full border px-4 py-2 text-sm font-medium transition ${
                      activeInterval === iv
                        ? 'border-brand bg-brand-50 text-brand'
                        : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300'
                    }`}
                  >
                    {intervalLabel(iv)}
                  </button>
                ))}
              </div>
            ) : (
              <div className="mb-8 flex items-center justify-center gap-3">
                <span className="text-sm font-medium text-gray-900">Monthly billing</span>
              </div>
            )}

            {/* F18/S12 slice 7 (F5 + F4): on a prepaid cadence, note that credit still arrives monthly, and
                surface the cancel-refund rule before sign-up. The cancel-refund wording is owned by slice 6;
                reconcile the exact string with slice 6's approved copy before enablement. */}
            {activeInterval !== 'month' && (
              <div className="mx-auto mb-8 -mt-4 max-w-2xl space-y-1 text-center text-xs text-gray-500">
                <p>Your included messaging and booking credit still arrives month by month, not all at once.</p>
                <p>
                  Cancel anytime: we refund the unused whole months at the discounted monthly rate you paid
                  (the current month is used in full). After 180 days, your plan instead runs to its paid end
                  date with no cash refund.
                </p>
              </div>
            )}

            <div className="grid gap-8 lg:grid-cols-3">
              <div>
                <TierCard
                  tier="free"
                  name={TIER_FEATURES.free.marketingName}
                  price="Free"
                  priceNote="No monthly fee"
                  description={TIER_FEATURES.free.description}
                  features={TIER_FEATURES.free.highlights.filter(feature => !/activities|bookings/i.test(feature))}
                  trialDays={trialDays}
                  cta={{ label: 'Start Free Trial', href: '/get-started' }}
                  country={country}
                />
                <p className="mt-3 rounded-lg bg-gray-50 px-4 py-3 text-center text-xs text-gray-500">
                  {tierFees.free.feePercentage}% Waaiio fee per paid transaction from day one, plus payment gateway fees; category rates and custom agreements may differ. Free bookings (no deposit) are always free.
                </p>
              </div>
              <TierCard
                tier="growth"
                name={TIER_FEATURES.growth.marketingName}
                price={growthCadence.price}
                priceNote={growthCadence.note}
                saving={growthCadence.saving}
                renews={growthCadence.renews}
                description={TIER_FEATURES.growth.description}
                highlight
                features={TIER_FEATURES.growth.highlights.filter(feature => !/activities|bookings/i.test(feature))}
                trialDays={trialDays}
                cta={{ label: 'Get Started', href: '/get-started?plan=growth', gold: true }}
                country={country}
              />
              <TierCard
                tier="business"
                name={TIER_FEATURES.business.marketingName}
                price={businessCadence.price}
                priceNote={businessCadence.note}
                saving={businessCadence.saving}
                renews={businessCadence.renews}
                description={TIER_FEATURES.business.description}
                features={TIER_FEATURES.business.highlights.filter(feature => !/activities|bookings/i.test(feature))}
                trialDays={trialDays}
                cta={{ label: 'Get Started', href: '/get-started?plan=business' }}
                country={country}
              />
            </div>
          </div>
        </AnimatedSection>
      </section>

      {/* Feature Comparison Table */}
      <section className="border-t border-gray-100 bg-white py-16">
        <AnimatedSection delay={0.1}>
          <div className="mx-auto max-w-5xl px-4">
            <h2 className="text-center text-2xl font-bold text-gray-900">Compare plans</h2>
            <p className="mt-2 text-center text-gray-600">
              See what&apos;s included in each plan at a glance
            </p>

            <div className="mt-10 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-gray-200">
                    <th className="py-3 pr-2 text-left font-medium text-gray-500 sm:pr-4">Feature</th>
                    {(['free', 'growth', 'business'] as SubscriptionTier[]).map(tier => (
                      <th key={tier} className="px-1 py-3 text-center font-semibold text-gray-900 sm:px-4">
                        {TIER_FEATURES[tier].marketingName}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {/* Limits section */}
                  <tr className="bg-gray-50">
                    <td colSpan={4} className="px-0 py-2 text-xs font-bold uppercase tracking-wider text-gray-500">
                      Limits &amp; Pricing
                    </td>
                  </tr>
                  <CompareRow
                    label="Monthly bookings"
                    values={(['free', 'growth', 'business'] as const).map(tier => TIER_TRANSACTION_LIMITS[tier].bookings < 0 ? 'Unlimited' : `Up to ${TIER_TRANSACTION_LIMITS[tier].bookings.toLocaleString('en-US')}`)}
                  />
                  <CompareRow
                    label="Standard platform fee"
                    values={[
                      `${tierFees.free.feePercentage}%`,
                      `${tierFees.growth.feePercentage}%`,
                      `${tierFees.business.feePercentage}%`,
                    ]}
                  />
                  <CompareRow
                    label="Broadcasts / month"
                    values={['\u2014', '10 (500 recipients)', 'Unlimited']}
                  />
                  <CompareRow
                    label="Direct bank transfer"
                    values={[false, true, true]}
                  />
                  <CompareRow
                    label="Whitelabel branding"
                    values={[false, false, 'By arrangement']}
                  />

                  {/* Capabilities section */}
                  <tr className="bg-gray-50">
                    <td colSpan={4} className="px-0 py-2 text-xs font-bold uppercase tracking-wider text-gray-500">
                      Capabilities
                    </td>
                  </tr>
                  {visibleCapabilities(CAPABILITIES, riderDispatchOn).map(cap => {
                    const req = tierRequirements[cap.id];
                    const tierRank: Record<string, number> = { free: 0, growth: 1, business: 2 };
                    return (
                      <CompareRow
                        key={cap.id}
                        label={`${cap.icon} ${cap.label}`}
                        values={(['free', 'growth', 'business'] as SubscriptionTier[]).map(
                          t => tierRank[t] >= tierRank[req]
                        )}
                      />
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </AnimatedSection>
      </section>

      {/* Category Fee Structure */}
      {Object.keys(categoryFees).length > 0 && (
        <section className="border-t border-gray-100 bg-white py-16">
          <AnimatedSection delay={0.1}>
            <div className="mx-auto max-w-4xl px-4">
              <h2 className="text-center text-2xl font-bold text-gray-900">Transaction fees by category</h2>
              <p className="mt-2 text-center text-gray-600">
                Platform fees vary by transaction type. {byoFeePolicy}.
              </p>
              <div className="mt-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {Object.entries(categoryFees).map(([key, { label, feePercentage }]) => (
                  <div key={key} className="rounded-xl border border-gray-200 p-4 text-center">
                    <p className="text-xs font-medium text-gray-500">{label}</p>
                    <p className="mt-1 text-xl font-bold text-gray-900">{feePercentage}%</p>
                  </div>
                ))}
              </div>
            </div>
          </AnimatedSection>
        </section>
      )}

      {/* How Messages Are Billed */}
      <section className="bg-white py-16">
        <AnimatedSection delay={0.1}>
          <div className="mx-auto max-w-4xl px-4">
            <h2 className="text-center text-2xl font-bold text-gray-900">
              How billing works
            </h2>
            <p className="mt-2 text-center text-gray-600">
              Transparent, pay-as-you-go pricing on top of your chosen plan
            </p>

            <div className="mt-12 grid gap-8 sm:grid-cols-3">
              <BillingStep
                number="1"
                title="Choose a plan"
                desc="Pick Starter (free), Pro, or Premium based on your volume needs. Each plan has different per-transaction rates."
              />
              <BillingStep
                number="2"
                title="Customers transact"
                desc="When customers book, pay, order, or buy tickets through your WhatsApp bot, a small platform fee is applied to each transaction."
              />
              <BillingStep
                number="3"
                title="How you receive payments"
                desc="Connected merchants receive payments through their provider with the supported fee split. Payments collected through Waaiio are settled afterward by Waaiio through an admin-controlled process with payment confirmation. Timing depends on the payment route."
              />
            </div>
          </div>
        </AnimatedSection>
      </section>

      {/* Best for Business Feature Cards */}
      <section className="bg-gray-50 py-16">
        <AnimatedSection>
          <div className="mx-auto max-w-6xl px-4">
            <h2 className="text-center text-2xl font-bold text-gray-900">
              Best for everyone
            </h2>
            <p className="mt-2 text-center text-gray-600">
              Features that make Waaiio the go-to WhatsApp automation platform
            </p>

            <div className="mt-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
              {[
                { icon: '&#x1F4AC;', title: 'WhatsApp Native', desc: 'Customers interact on the app they use daily. No downloads, no links, no friction.' },
                { icon: '&#x1F3ED;', title: '89+ Business Types', desc: 'Churches, mosques, salons, clinics, schools, shops, NGOs, events — pre-built flows for every category.' },
                { icon: '&#x1F30D;', title: `${countryList.length} ${countryList.length === 1 ? 'Country' : 'Countries'}`, desc: `${countryList.map((c) => c.name).join(', ')} with localized pricing and payment gateways.` },
                { icon: '&#x1F916;', title: 'AI Intelligence', desc: 'Smart intent detection, auto-upsell, multi-language support including Pidgin.' },
              ].map((f) => (
                <div key={f.title} className="rounded-2xl border border-gray-100 bg-white p-6">
                  <span className="text-3xl" dangerouslySetInnerHTML={{ __html: f.icon }} />
                  <h3 className="mt-3 text-sm font-semibold text-gray-900">{f.title}</h3>
                  <p className="mt-1 text-sm text-gray-600">{f.desc}</p>
                </div>
              ))}
            </div>
          </div>
        </AnimatedSection>
      </section>

      {/* Pricing FAQ */}
      <section className="bg-gray-50 py-16">
        <AnimatedSection>
          <div className="mx-auto max-w-3xl px-4">
            <h2 className="text-center text-2xl font-bold text-gray-900">
              Pricing FAQ
            </h2>

            <div className="mt-10 space-y-0">
              <PricingFaqItem
                question="Can I switch plans later?"
                answer="Absolutely. You can upgrade or downgrade at any time from your dashboard settings. Changes take effect immediately."
              />
              <PricingFaqItem
                question={`What happens after my ${trialDays}-day trial?`}
                answer={`After ${trialDays} days, Pro and Premium features switch off unless you choose a paid plan. Your bot keeps working on Starter with no interruption. The per-transaction fee is the same before and after the trial (Starter: ${tierFees.free.feePercentage}%; category rates and custom agreements may differ).`}
              />
              <PricingFaqItem
                question="Are there any hidden fees?"
                answer={`No. You pay your plan subscription (if any) plus the per-transaction fees shown. Payment gateway fees (Paystack/Stripe/Square) are separate and are paid by your business. ${MESSAGING_CREDIT_CHARGES}${ownNumberOpen ? ` ${META_BILLS_YOU}` : ''}${customerFeeWords ? ` ${CUSTOMER_FEE_HIDDEN_FEES_ADDITION}` : ''}`}
              />
              <PricingFaqItem
                question="Do I need a separate payment gateway account?"
                answer="You can connect an eligible payment provider, or use Waaiio collection where available. Connected payments settle through your provider; Waaiio-collected payments are settled afterward by Waaiio."
              />
              <PricingFaqItem
                question="What counts as a 'transaction'?"
                answer="Any booking, payment, order, or ticket sale processed through your WhatsApp bot. Free reservations (no deposit) don't count as paid transactions."
              />
              <PricingFaqItem
                question="Is there a setup fee?"
                answer="No. Setup is free. Our onboarding wizard walks you through everything in under 5 minutes."
              />
              <PricingFaqItem
                question="Can I cancel at any time?"
                answer="Yes. All plans are month-to-month with no lock-in contracts. Cancel from your dashboard and your bot simply stops at the end of the billing period."
              />
              {ownNumberOpen && <PricingFaqItem
                question="Does my own WhatsApp number cost extra?"
                answer="Waaiio adds no WhatsApp message fee. Meta bills your own card for WhatsApp messages. Your Waaiio plan and transaction fees still apply."
              />}
            </div>
          </div>
        </AnimatedSection>
      </section>

      {/* Final CTA */}
      <section className="bg-white py-16">
        <AnimatedSection>
          <div className="mx-auto max-w-4xl px-4 text-center">
            <div className="rounded-3xl bg-gradient-to-br from-brand-900 via-brand to-brand-700 p-10 lg:p-14">
              <h2 className="text-2xl font-bold text-white lg:text-3xl">
                Start automating today
              </h2>
              <p className="mx-auto mt-3 max-w-lg text-brand-200">
                {trialDays}-day free trial. No credit card. No setup fees. No risk.
              </p>
              <Link
                href="/get-started"
                className="mt-6 inline-block rounded-full bg-accent px-8 py-4 text-sm font-bold text-gray-900 shadow-lg shadow-accent/25 transition hover:bg-accent-400"
              >
                Get Started Free
              </Link>
            </div>
          </div>
        </AnimatedSection>
      </section>
    </>
  );
}

/* ─── Local Components ─── */

function TierCard({
  name,
  price,
  priceNote,
  saving,
  renews,
  description,
  features,
  highlight,
  cta,
  trialDays,
}: {
  name: string;
  price: string;
  priceNote: string;
  saving?: string | null;
  renews?: string | null;
  description: string;
  features: string[];
  highlight?: boolean;
  cta: { label: string; href: string; gold?: boolean };
  tier: SubscriptionTier;
  country: CountryCode;
  trialDays: number;
}) {
  // Replace any hardcoded "30-day" in highlight strings with authoritative trialDays
  const safeFeatures = features.map(f => f.replace(/\b30-day\b/g, `${trialDays}-day`));

  return (
    <motion.div
      whileHover={{ y: -8, boxShadow: '0 25px 50px -12px rgba(0,0,0,0.15)' }}
      transition={{ type: 'spring', stiffness: 300, damping: 20 }}
    >
      <div
        className={`relative flex flex-col rounded-2xl border p-8 h-full ${
          highlight
            ? 'border-brand bg-white ring-2 ring-brand shadow-xl shadow-brand-100/50'
            : 'border-gray-200 bg-white'
        }`}
      >
        {highlight && (
          <span className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full bg-brand px-4 py-1 text-xs font-bold text-white">
            Most Popular
          </span>
        )}
        <h3 className="text-lg font-bold text-gray-900">{name}</h3>
        <p className="mt-1 text-sm text-gray-500">{description}</p>
        <div className="mt-6">
          <span className="text-4xl font-extrabold text-gray-900">{price}</span>
          <span className="text-sm text-gray-500">{priceNote}</span>
        </div>
        {(saving || renews) && (
          <div className="mt-2 space-y-0.5">
            {saving && <p className="text-sm font-semibold text-green-700">{saving}</p>}
            {renews && <p className="text-xs text-gray-500">{renews}</p>}
          </div>
        )}
        <ul className="mt-8 space-y-3 flex-1">
          {safeFeatures.map((f) => (
            <li key={f} className="flex items-start gap-2 text-sm text-gray-600">
              <svg
                className="mt-0.5 h-4 w-4 flex-shrink-0 text-brand"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
              </svg>
              {f}
            </li>
          ))}
        </ul>
        <div className="mt-8">
          <Link
            href={cta.href}
            className={`block rounded-full px-4 py-3.5 text-center text-sm font-bold transition ${
              cta.gold
                ? 'bg-accent text-gray-900 hover:bg-accent-400 shadow-lg shadow-accent/20'
                : highlight
                  ? 'bg-brand text-white hover:bg-brand-500'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
            }`}
          >
            {cta.label}
          </Link>
        </div>
      </div>
    </motion.div>
  );
}

function BillingStep({ number, title, desc }: { number: string; title: string; desc: string }) {
  return (
    <div className="text-center">
      <span className="inline-flex h-10 w-10 items-center justify-center rounded-full bg-brand text-sm font-bold text-white">
        {number}
      </span>
      <h3 className="mt-3 text-sm font-semibold text-gray-900">{title}</h3>
      <p className="mt-2 text-sm leading-relaxed text-gray-600">{desc}</p>
    </div>
  );
}

function CompareRow({ label, values }: { label: string; values: (boolean | string)[] }) {
  return (
    <tr>
      <td className="py-2.5 pr-2 text-gray-700 sm:pr-4">{label}</td>
      {values.map((v, i) => (
        <td key={i} className="px-1 py-2.5 text-center sm:px-4">
          {typeof v === 'boolean' ? (
            v ? (
              <svg aria-hidden="true" className="mx-auto h-5 w-5 text-brand" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
              </svg>
            ) : (
              <span className="text-gray-300">&mdash;</span>
            )
          ) : (
            <span className="text-gray-600">{v}</span>
          )}
        </td>
      ))}
    </tr>
  );
}

function PricingFaqItem({ question, answer }: { question: string; answer: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-b border-gray-200 py-4">
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center justify-between gap-4 text-left"
      >
        <h3 className="text-sm font-semibold text-gray-900">{question}</h3>
        <motion.svg
          className="h-4 w-4 shrink-0 text-gray-400"
          animate={{ rotate: open ? 180 : 0 }}
          transition={{ duration: 0.2 }}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </motion.svg>
      </button>
      <div className={`grid transition-all duration-200 ${open ? 'mt-2 grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'}`}>
        <div className="overflow-hidden">
          <p className="text-sm leading-relaxed text-gray-600">{answer}</p>
        </div>
      </div>
    </div>
  );
}
