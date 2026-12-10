'use client';

/**
 * Rider dispatch step 1 (F1–F4, F7; Owner decision 2026-12-08 "New Delivery riders page"): the shop's riders
 * and delivery settings, gated in the sidebar by the `delivery` capability. While rider dispatch is switched off
 * (or for anyone but the owner) the section renders nothing and the page sends the user back to the dashboard.
 */
import { useRouter } from 'next/navigation';
import { useBusiness } from '@/components/dashboard/DashboardProvider';
import { RidersSection } from '@/components/dashboard/delivery/RidersSection';

export default function RidersPage() {
  const business = useBusiness();
  const router = useRouter();
  return (
    <div className="space-y-6">
      <RidersSection businessId={business.id} timeZone={business.timezone} countryCode={business.country_code} onUnavailable={() => router.replace('/dashboard')} />
    </div>
  );
}
