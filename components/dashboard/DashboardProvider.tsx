'use client';

import { createContext, useContext, useCallback, useEffect, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import type { CapabilityId } from '@/lib/capabilities/types';
import { CAPABILITY_TIER_REQUIREMENTS, type CapabilityTierRequirements } from '@/shared/capabilities';
import { loadCountries } from '@/lib/countries';
import { allowDashboardNavigation } from './dirty-navigation';

export interface Business {
  id: string;
  owner_id: string;
  name: string;
  slug: string;
  description: string | null;
  category: string;
  flow_type: string;
  subscription_tier: string;
  address: string;
  city: string;
  state?: string | null;
  neighborhood: string;
  phone: string;
  email: string | null;
  status: string;
  /** Admin messaging suspension (loaded by LEGACY_BUSINESS_FIELDS). */
  messaging_suspended?: boolean | null;
  operating_hours: Record<string, { open: string; close: string }> | null;
  deposit_per_guest: number;
  rating_avg: number;
  rating_count: number;
  total_bookings: number;
  logo_url: string | null;
  cover_photo_url: string | null;
  bot_code: string | null;
  wa_method: 'shared' | 'transfer' | 'coexist' | null;
  assigned_channel_id: string | null;
  whatsapp_channel_id: string | null;
  is_whitelabel: boolean;
  verification_level: string | null;
  timezone: string;
  trial_ends_at: string;
  /** Pro/Premium feature-trial end, set at sign-up (M525). */
  feature_trial_ends_at: string | null;
  country_code: string | null;
  payment_gateway: string | null;
  whatsapp_catalog_id: string | null;
  payout_mode: string;
  recurring_enabled: boolean;
  metadata: Record<string, unknown>;
  created_at: string;
  /** Effective capabilities — currently allowed by tier/trial/overrides. Used by Sidebar and bot. */
  capabilities: CapabilityId[];
  /** Selected capabilities — is_enabled=true (effective + paused). Omitted by legacy admin impersonation. */
  selectedCapabilities?: CapabilityId[];
  /** Paused capabilities — selected but tier/trial-blocked. Omitted by legacy admin impersonation. */
  pausedCapabilities?: Array<{ capability: CapabilityId; reason: string }>;
  /** Explicitly disabled capabilities — is_enabled=false. Omitted by legacy admin impersonation. */
  disabledCapabilities?: CapabilityId[];
  /** Admin overrides — bypasses tier requirements for specific capabilities. */
  capabilityOverrides: CapabilityId[];
}

export interface BusinessSummary {
  id: string;
  name: string;
  category: string;
  logo_url: string | null;
}

interface DashboardContextType {
  business: Business;
  userId: string;
  allBusinesses: BusinessSummary[];
  switchingBusiness: boolean;
  switchBusiness: (businessId: string) => Promise<void>;
  isReseller: boolean;
  isImpersonating: boolean;
  /**
   * S10: the capability→required-tier map already resolved on the server for this business's
   * country (inert until an Owner save sets plan_features; otherwise the built-in constant).
   * Display readers use this instead of CAPABILITY_TIER_REQUIREMENTS so shown tiers follow the
   * same per-country resolution the enforcement gates use.
   */
  tierRequirements: CapabilityTierRequirements;
}

const DashboardContext = createContext<DashboardContextType | null>(null);

export function DashboardProvider({
  business,
  userId,
  allBusinesses = [],
  isReseller = false,
  isImpersonating = false,
  tierRequirements = CAPABILITY_TIER_REQUIREMENTS,
  children,
}: {
  business: Business;
  userId: string;
  allBusinesses?: BusinessSummary[];
  isReseller?: boolean;
  isImpersonating?: boolean;
  tierRequirements?: CapabilityTierRequirements;
  children: ReactNode;
}) {
  const router = useRouter();
  const [switchingBusiness, setSwitchingBusiness] = useState(false);

  useEffect(() => {
    loadCountries();
  }, []);

  const switchBusiness = useCallback(async (businessId: string) => {
    if (businessId === business.id) return;
    if (!allowDashboardNavigation()) return;
    setSwitchingBusiness(true);
    try {
      const res = await fetch('/api/dashboard/switch-business', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessId }),
      });
      if (res.ok) {
        // Navigate to dashboard root and refresh server data
        router.push('/dashboard');
        router.refresh();
      }
    } catch {
      // Silently fail — user can retry
    } finally {
      setSwitchingBusiness(false);
    }
  }, [business.id, router]);

  return (
    <DashboardContext.Provider value={{ business, userId, allBusinesses, switchingBusiness, switchBusiness, isReseller, isImpersonating, tierRequirements }}>
      {children}
    </DashboardContext.Provider>
  );
}

export function useBusiness() {
  const ctx = useContext(DashboardContext);
  if (!ctx) throw new Error('useBusiness must be used within DashboardProvider');
  return ctx.business;
}

export function useDashboard() {
  const ctx = useContext(DashboardContext);
  if (!ctx) throw new Error('useDashboard must be used within DashboardProvider');
  return ctx;
}

/**
 * S10: the server-resolved, per-country capability→required-tier map for this business.
 * Inert until an Owner save sets plan_features (otherwise the built-in constant). Display
 * readers use this so shown tiers match the enforcement gates' per-country resolution.
 */
export function useTierRequirements() {
  const ctx = useContext(DashboardContext);
  if (!ctx) throw new Error('useTierRequirements must be used within DashboardProvider');
  return ctx.tierRequirements;
}

/** Check if the business has a specific capability enabled */
export function useCapabilities() {
  const business = useBusiness();
  const hasCapability = useCallback(
    (cap: CapabilityId) => business.capabilities.includes(cap),
    [business.capabilities],
  );
  return { capabilities: business.capabilities, hasCapability };
}

/** Check if the current user is a reseller */
export function useIsReseller() {
  const ctx = useContext(DashboardContext);
  if (!ctx) throw new Error('useIsReseller must be used within DashboardProvider');
  return ctx.isReseller;
}

/** Redirect to capabilities page if business lacks a required capability */
export function useRequireCapability(...caps: CapabilityId[]) {
  const { hasCapability } = useCapabilities();
  const router = useRouter();
  const missing = caps.find(cap => !hasCapability(cap));
  useEffect(() => {
    if (missing) {
      router.replace(`/dashboard/capabilities?upgrade=${missing}`);
    }
  }, [missing, router]);
  return !missing;
}
