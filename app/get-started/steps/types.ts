import type React from 'react';
import type { User } from '@supabase/supabase-js';
import type {
  BusinessCategoryKey,
  SubscriptionTier,
  CountryCode,
} from '@/lib/constants';
import type { CapabilityId } from '@/lib/capabilities/types';
import type { CountryRow } from '@/lib/countries';
import type { BillingInterval } from '@/lib/payments/billingInterval';

/** F18/S12 slice 7: per-paid-tier term totals for each enabled non-month cadence (display only). */
export type BillingTierCadences = Record<string, Partial<Record<BillingInterval, { amountMajor: number; savingPct: number }>>>;

export type WizardStep = 'auth' | 'category' | 'features' | 'plan' | 'details' | 'alerts' | 'success';
export type AuthSubStep = 'phone' | 'otp';
export type AuthMode = 'phone' | 'email';
export type WhatsAppMethod = 'shared' | 'transfer' | 'coexist';
export type ConnectSubStep = 'choose' | 'warnings' | 'setup' | 'phone_select';

export interface FbConnectionData {
  waba_id: string;
  phone_number_id: string;
  connection_id: string;
  display_name?: string;
  phone_number?: string;
}

export interface DiscoveredWaba {
  waba_id: string;
  waba_name: string;
  phones: Array<{
    id: string;
    display_phone_number: string;
    verified_name: string;
    quality_rating: string;
  }>;
}

export interface StepAuthProps {
  email: string;
  setEmail: (v: string) => void;
  password: string;
  setPassword: (v: string) => void;
  authLoading: boolean;
  emailSent: boolean;
  setEmailSent: (v: boolean) => void;
  handleEmailSignup: (e: React.FormEvent) => void;
  setAuthLoading: (v: boolean) => void;
  /** Staging only: when set, the form asks for the staging invite code. */
  inviteCode?: string;
  setInviteCode?: (v: string) => void;
  /** #1175 F1: the sign-in bot checks for this press, in route mode. */
  botChecks?: React.ReactNode;
  /** False until every check has passed (and while route mode is being decided). */
  checksReady?: boolean;
}

export interface StepCategoryProps {
  selectedCountry: CountryCode;
  setSelectedCountry: (v: CountryCode) => void;
  countryList: CountryRow[];
  setCity: (v: string) => void;
  selectedGroup: string | null;
  setSelectedGroup: (v: string | null) => void;
  category: BusinessCategoryKey | '';
  setCategory: (v: BusinessCategoryKey | '') => void;
  setSelectedCapabilities: React.Dispatch<React.SetStateAction<CapabilityId[]>>;
  setSelectedPlan: (v: SubscriptionTier) => void;
  setStep: (v: WizardStep) => void;
  /** #682: Whether category_templates have loaded from the DB */
  isCategoryConfigLoaded: boolean;
}

export interface StepFeaturesProps {
  selectedCapabilities: CapabilityId[];
  setSelectedCapabilities: React.Dispatch<React.SetStateAction<CapabilityId[]>>;
  selectedPlan: SubscriptionTier;
  setSelectedPlan: (v: SubscriptionTier) => void;
  selectedCountry: CountryCode;
  category: BusinessCategoryKey | '';
  requiredPlan: 'free' | 'growth' | 'business';
  localTiers: ReturnType<typeof import('@/lib/constants').getPricingTiers>;
  setStep: (v: WizardStep) => void;
}

export interface StepPlanProps {
  selectedPlan: SubscriptionTier;
  setSelectedPlan: (v: SubscriptionTier) => void;
  selectedCapabilities: CapabilityId[];
  setSelectedCapabilities: React.Dispatch<React.SetStateAction<CapabilityId[]>>;
  selectedCountry: CountryCode;
  requiredPlan: 'free' | 'growth' | 'business';
  localTiers: ReturnType<typeof import('@/lib/constants').getPricingTiers>;
  setStep: (v: WizardStep) => void;
  // F18/S12 slice 7 (display only): the cadence the shop will pay on, the cadences the server enables for
  // this country (month-only by default → no chooser, unchanged flow), and per-tier term totals to show.
  // Optional with month-only defaults in the component, so a standalone render stays the inert monthly flow.
  billingInterval?: BillingInterval;
  setBillingInterval?: (v: BillingInterval) => void;
  enabledIntervals?: BillingInterval[];
  billingTiers?: BillingTierCadences | null;
}

export interface StepDetailsProps {
  firstName: string;
  setFirstName: (v: string) => void;
  lastName: string;
  setLastName: (v: string) => void;
  name: string;
  handleNameChange: (v: string) => void;
  nameCheckStatus: 'idle' | 'checking' | 'available' | 'taken';
  customBotCode: string;
  handleBotCodeChange: (v: string) => void;
  botCodeStatus: 'idle' | 'checking' | 'available' | 'taken';
  suggestedBotCode: string;
  address: string;
  setAddress: (v: string) => void;
  city: string;
  setCity: (v: string) => void;
  state: string;
  setState: (v: string) => void;
  zipCode: string;
  setZipCode: (v: string) => void;
  businessPhone: string;
  setBusinessPhone: (v: string) => void;
  selectedCountry: CountryCode;
  /** US/Canada business time zone; unused where the country has one zone. */
  timezone: string;
  setTimezone: (v: string) => void;
  selectedPlan: SubscriptionTier;
  waMethod: WhatsAppMethod;
  setWaMethod: (v: WhatsAppMethod) => void;
  ownNumberOpen: boolean;
  ownPhone: string;
  setOwnPhone: (v: string) => void;
  fbConnecting: boolean;
  setFbConnecting: (v: boolean) => void;
  fbConnected: boolean;
  setFbConnected: (v: boolean) => void;
  fbSdkReady: boolean;
  fbConnectionData: FbConnectionData | null;
  setFbConnectionData: React.Dispatch<React.SetStateAction<FbConnectionData | null>>;
  discoveredWabas: DiscoveredWaba[];
  setDiscoveredWabas: (v: DiscoveredWaba[]) => void;
  agreedToTerms: boolean;
  setAgreedToTerms: (v: boolean) => void;
  agreedToDataProcessing: boolean;
  setAgreedToDataProcessing: (v: boolean) => void;
  loading: boolean;
  error: string;
  category: BusinessCategoryKey | '';
  categoryInfo: ReturnType<typeof import('@/lib/categoryConfig').getCategoryByKey>;
  localTiers: ReturnType<typeof import('@/lib/constants').getPricingTiers>;
  launchWhatsAppSignup: () => void;
  handleRegister: (e: React.FormEvent | React.MouseEvent) => void;
  setStep: (v: WizardStep) => void;
}

export interface StepSuccessProps {
  loading: boolean;
  countryCode?: CountryCode;
  successData: { bot_code: string; business_id: string } | null;
  waMethod: WhatsAppMethod;
  ownNumberOpen: boolean;
  waLink: string;
  /** Permanent /m/{uuid} link for QR codes; waLink may be the short /m/{BOT_CODE} text link. */
  qrLink?: string;
  selectedCapabilities: CapabilityId[];
  category: BusinessCategoryKey | '';
  error: string;
  setStep: (v: WizardStep) => void;
  setError: (v: string) => void;
  fbConnectionData: FbConnectionData | null;
}
