import { LEGACY_BUSINESS_FIELDS } from '@/lib/supabase/business-projection';
import { redirect } from 'next/navigation';
import { cookies } from 'next/headers';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { DashboardProvider } from '@/components/dashboard/DashboardProvider';
import { Sidebar } from '@/components/dashboard/Sidebar';
import { ImpersonationBanner } from '@/components/dashboard/ImpersonationBanner';
import { AlertBanner } from '@/components/dashboard/AlertBanner';
import { TwoStepReminder } from '@/components/dashboard/TwoStepReminder';
import { shouldShowTwoStepReminder } from '@/lib/auth/two-step-reminder';
import { FloatingHelp } from '@/components/dashboard/FloatingHelp';
import { DashboardTour } from '@/components/dashboard/DashboardTour';
import { Copilot } from '@/components/dashboard/Copilot';
import { NotificationBell } from '@/components/dashboard/NotificationBell';
import { IdleTimeout } from '@/components/dashboard/IdleTimeout';
import { CATEGORY_DEFAULT_CAPABILITIES, isSelfServiceCapabilityId } from '@/lib/capabilities/types';
import { withLegacyPublicCapabilities } from '@/lib/capabilities/legacy-defaults';
import { getEffectiveCapabilities } from '@/lib/capabilities/policy';
import { getResolvedTierRequirements } from '@/lib/capabilities/tier-requirements';
import { resolveFeatureTrialEndsAt } from '@/lib/trial-status';
import type { CapabilityId } from '@/lib/capabilities/types';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { getVerifyAccess } from '@/lib/genuine/service';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Dashboard',
};

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) redirect('/login?redirect=/dashboard');

  // Check if user is a reseller
  const { data: resellerRow } = await supabase
    .from('resellers')
    .select('id')
    .eq('user_id', user.id)
    .maybeSingle();
  const isReseller = !!resellerRow;

  // Check for impersonation cookies
  const cookieStore = await cookies();
  const impersonateBusinessId = cookieStore.get('impersonate_business_id')?.value;
  const impersonateAdminId = cookieStore.get('impersonate_admin_id')?.value;

  let isImpersonating = false;
  let impersonatedBusinessName = '';

  if (impersonateBusinessId && impersonateAdminId) {
    // Validate the admin is still valid using authoritative app_metadata
    const { verifyAdminRole } = await import('@/lib/admin-auth');
    const isAdmin = await verifyAdminRole(impersonateAdminId, { requiredRole: 'admin' });

    // Impersonation is admin-only — must match token issuance and validation endpoints
    if (isAdmin) {
      // Verify impersonation token exists and is valid (used, not expired)
      const { data: tokenRecord } = await supabase
        .from('admin_impersonation_tokens')
        .select('id, expires_at')
        .eq('admin_id', impersonateAdminId)
        .eq('business_id', impersonateBusinessId)
        .not('used_at', 'is', null) // Must have been used (validated)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!tokenRecord || new Date(tokenRecord.expires_at) < new Date()) {
        // Token expired or doesn't exist — clear cookies and proceed to normal flow
        const cs = await cookies();
        cs.delete('impersonate_business_id');
        cs.delete('impersonate_admin_id');
        // Fall through to normal business loading below
      } else {
      // Load the impersonated business
      const { data: impBiz } = await supabase
        .from('businesses')
        .select(LEGACY_BUSINESS_FIELDS)
        .eq('id', impersonateBusinessId)
        .maybeSingle();

      if (impBiz) {
        isImpersonating = true;
        impersonatedBusinessName = impBiz.name;

        // Use the impersonated business instead of the user's own business
        const { data: capRows } = await supabase
          .from('business_capabilities')
          .select('capability')
          .eq('business_id', impBiz.id)
          .eq('is_enabled', true)
          .order('sort_order', { ascending: true })
          .order('capability', { ascending: true });

        let capabilities: CapabilityId[];
        const publicRows = (capRows || []).filter(row => isSelfServiceCapabilityId(row.capability));
        if (publicRows.length > 0) {
          capabilities = publicRows.map(r => r.capability as CapabilityId);
        } else {
          capabilities = CATEGORY_DEFAULT_CAPABILITIES[impBiz.category] ||
            [impBiz.flow_type as CapabilityId] ||
            ['scheduling'];
          capabilities = capabilities.filter(isSelfServiceCapabilityId);
        }

        // capability_overrides is service-role-only (M419/M422 design);
        // admin impersonation already verified above.
        const serviceForOverrides = createServiceClient();
        const { data: overrideRows } = await serviceForOverrides
          .from('capability_overrides')
          .select('capability')
          .eq('business_id', impBiz.id);

        const capabilityOverrides: CapabilityId[] = (overrideRows || []).map(
          r => r.capability as CapabilityId,
        ).filter(isSelfServiceCapabilityId);

        const businessWithCaps = { ...impBiz, capabilities, capabilityOverrides };
        // S10: per-country tier map for the impersonated business (inert until plan_features is set).
        const tierRequirements = await getResolvedTierRequirements(impBiz.country_code, { useServiceClient: true });

        return (
          <DashboardProvider business={businessWithCaps} userId={user.id} isReseller={isReseller} isImpersonating tierRequirements={tierRequirements}>
            <div data-dashboard className="flex h-screen overflow-hidden bg-gray-50 dark:bg-gray-900">
              <a href="#main-content" className="skip-link">Skip to content</a>
              <Sidebar />
              <IdleTimeout />
              <main className="min-w-0 flex-1 overflow-y-auto">
                <ImpersonationBanner businessName={impersonatedBusinessName} />
                <AlertBanner />
                <div className="fixed right-4 top-4 z-40 md:right-6 md:top-4">
                  <NotificationBell />
                </div>
                <div id="main-content" className="mx-auto max-w-7xl px-4 pt-16 pb-6 md:pt-6 md:pb-6 sm:px-6 lg:px-8 dark:text-gray-100">
                  {children}
                </div>
              </main>
            </div>
          </DashboardProvider>
        );
      }
      } // end else (valid token)
    }
  }

  // Normal (non-impersonation) flow
  // Fetch ALL user's businesses for the switcher
  const { data: allUserBusinesses, error: bizError } = await supabase
    .from('businesses')
    .select(LEGACY_BUSINESS_FIELDS)
    .eq('owner_id', user.id)
    .in('status', ['active', 'pending'])
    .order('created_at', { ascending: false });

  // Check cookie for selected business
  const selectedBusinessId = cookieStore.get('waaiio_business_id')?.value;

  let business = null;
  if (selectedBusinessId && allUserBusinesses?.length) {
    // Use the cookie-selected business (already verified owner_id via query above)
    business = allUserBusinesses.find(b => b.id === selectedBusinessId) || null;
  }
  // Fallback to most recent business
  if (!business) {
    business = allUserBusinesses?.[0] || null;
  }

  if (!business) {
    logger.withContext({ op: 'dashboard.layout', userId: user.id, ...safeLogErrorContext(bizError) }).error('Dashboard: no business found for user');
    redirect('/get-started');
  }

  // Load all capability rows (enabled AND disabled) for policy resolution
  const { data: capRows, error: capError } = await supabase
    .from('business_capabilities')
    .select('capability, is_enabled, sort_order')
    .eq('business_id', business.id)
    .order('sort_order', { ascending: true })
    .order('capability', { ascending: true });

  // Load capability overrides via service client.
  // capability_overrides is service-role-only (M419/M422 design);
  // business ownership already verified above (owner_id = user.id).
  const serviceForOverrides = createServiceClient();
  const { data: overrideRows, error: overrideError } = await serviceForOverrides
    .from('capability_overrides')
    .select('capability')
    .eq('business_id', business.id);

  const capabilityOverrides: CapabilityId[] = (overrideRows || []).map(
    r => r.capability as CapabilityId,
  );

  let capabilities: CapabilityId[] = [];  // effective — backward-compatible
  let selectedCapabilities: CapabilityId[] = [];  // is_enabled=true (effective + paused)
  let pausedCapabilities: Array<{ capability: CapabilityId; reason: string }> = [];
  let disabledCapabilities: CapabilityId[] = [];

  // Feature-trial clock (set at sign-up, M525); independent of the messaging credit
  const featureTrialEndsAt = await resolveFeatureTrialEndsAt(supabase, business.id);

  // S10: per-country tier map (inert until an Owner save sets plan_features; else the built-in
  // constant). Resolved once here and used by both the enforcement policy below and the
  // DashboardProvider, so client display readers follow the same per-country resolution.
  const tierRequirements = await getResolvedTierRequirements(business.country_code, { useServiceClient: true });

  if (capError) {
    // DB read error — fail closed with empty capabilities rather than exposing defaults
    console.warn('[DASHBOARD] Capability read failed:', capError.message);
    capabilities = [];
  } else {
    const legacyDefaults = CATEGORY_DEFAULT_CAPABILITIES[business.category] ||
      [business.flow_type as CapabilityId] || ['scheduling'];
    const policyResult = getEffectiveCapabilities({
      configuredCapabilities: withLegacyPublicCapabilities(capRows || [], legacyDefaults),
      overrides: overrideError ? [] : capabilityOverrides,
      tier: business.subscription_tier,
      trialEndsAt: featureTrialEndsAt,
      tierRequirements,
    });
    // The real Verify dashboard is introduced in PR6, not a dead link here.
    capabilities = policyResult.effective.filter(isSelfServiceCapabilityId);
    selectedCapabilities = policyResult.selected.filter(isSelfServiceCapabilityId);
    pausedCapabilities = policyResult.paused.filter(row => isSelfServiceCapabilityId(row.capability));
    disabledCapabilities = policyResult.disabled.filter(isSelfServiceCapabilityId);
  }

  const businessWithCaps = {
    ...business,
    capabilities,              // effective — Sidebar gating, bot dispatch (backward-compatible)
    selectedCapabilities,      // is_enabled=true — capability management page initialization
    pausedCapabilities,        // selected but tier-blocked — upgrade prompts
    disabledCapabilities,      // explicitly disabled — capability management
    capabilityOverrides,
  };

  // Verify is a separate managed-contract projection, never a public capability.
  const verifyAccess = await getVerifyAccess(serviceForOverrides, business.id, user.id).catch(() => null);

  // Build lightweight list for business switcher
  const allBusinessesList = (allUserBusinesses || []).map(b => ({
    id: b.id,
    name: b.name,
    category: b.category,
    logo_url: b.logo_url,
  }));

  return (
    <DashboardProvider business={businessWithCaps} userId={user.id} allBusinesses={allBusinessesList} isReseller={isReseller} tierRequirements={tierRequirements}>
      <div data-dashboard className="flex h-screen overflow-hidden bg-gray-50 dark:bg-gray-900">
              <a href="#main-content" className="skip-link">Skip to content</a>
        <Sidebar verifyAccess={!!verifyAccess} showSupport />
        <div className="fixed right-4 top-0 z-40 flex h-14 items-center gap-2 md:static md:h-0 md:z-auto">
          <FloatingHelp />
          <Copilot />
        </div>
        <IdleTimeout />
        <main className="min-w-0 flex-1 overflow-y-auto">
          <AlertBanner />
          {/* #1175 F12: W8, the owner's own session only (never while impersonating). */}
          {shouldShowTwoStepReminder(user) && <TwoStepReminder />}
          <div id="main-content" className="relative mx-auto max-w-7xl px-4 pt-16 pb-6 md:pt-6 md:pb-6 sm:px-6 lg:px-8 dark:text-gray-100">
            <div className="mb-2 flex h-8 items-center justify-end md:absolute md:right-6 md:top-4 md:mb-0">
              <NotificationBell />
            </div>
            {children}
            <DashboardTour />
          </div>
        </main>
      </div>
    </DashboardProvider>
  );
}
