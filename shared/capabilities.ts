/**
 * Canonical Capability Catalog
 *
 * ONE authoritative source for capability IDs, labels, tiers, icons, and descriptions.
 * Consumed by both the root Next.js app and the Admin Vite app.
 *
 * Framework-neutral — no React, Next.js, or Vite imports.
 * Do NOT duplicate this data elsewhere.
 */

// ── Types ──

export type CapabilityId =
  | 'scheduling' | 'appointment' | 'payment' | 'ordering' | 'ticketing'
  | 'reservation' | 'table_reservation' | 'whatsapp_sign' | 'reminders'
  | 'crowdfunding' | 'reports' | 'queue' | 'feedback' | 'loyalty'
  | 'chat' | 'waitlist' | 'referral' | 'staff' | 'invoice' | 'survey'
  | 'poll' | 'giving' | 'broadcast' | 'recurring' | 'auto_reply'
  | 'membership' | 'estimates' | 'packages' | 'class_booking'
  | 'multi_location' | 'waiver' | 'promo_verification' | 'custom_flow' | 'delivery' | 'genuine_check';

export type AdminManagedCapabilityId = 'genuine_check';
export type SelfServiceCapabilityId = Exclude<CapabilityId, AdminManagedCapabilityId>;

export type SubscriptionTier = 'free' | 'growth' | 'business';

export interface CapabilityDefinition<Id extends CapabilityId = CapabilityId> {
  id: Id;
  label: string;
  description: string;
  icon: string;
}

// ── User-facing plan labels ──
// DB stores: free, growth, business
// Customers see: Free, Pro, Premium

export const PLAN_LABELS: Record<SubscriptionTier, string> = {
  free: 'Free',
  growth: 'Pro',
  business: 'Premium',
};

// ── Canonical capabilities ──

export const CAPABILITIES: CapabilityDefinition<SelfServiceCapabilityId>[] = [
  // ── FREE ──
  { id: 'appointment', label: 'Appointments', description: 'Customers pick a date, time, and staff member to book with you. You get notified instantly.', icon: '📅' },
  { id: 'scheduling', label: 'Services', description: 'Customers request services without choosing a specific time. You handle the scheduling.', icon: '🛎️' },
  { id: 'payment', label: 'Payments', description: 'Send payment links via WhatsApp. Customers tap and pay instantly. Works with Paystack, Stripe, and Flutterwave.', icon: '💳' },
  { id: 'ordering', label: 'Online Store', description: 'Customers browse your menu or catalog, add items to cart, and place orders — all on WhatsApp.', icon: '🛒' },
  { id: 'ticketing', label: 'Ticketing', description: 'Sell tickets to events with QR code check-in. Supports multiple ticket types (Regular, VIP, etc.).', icon: '🎟️' },
  { id: 'giving', label: 'Giving', description: 'Accept tithes, offerings, and donations via WhatsApp. Track donors and amounts automatically.', icon: '🙏' },
  { id: 'chat', label: 'Chat', description: 'Live two-way messaging. When the bot can\'t help, customers chat with your team directly.', icon: '💬' },
  { id: 'feedback', label: 'Reviews', description: 'Automatically ask customers for ratings after every booking or order. Track your star rating.', icon: '⭐' },
  { id: 'poll', label: 'Polls', description: 'Create quick polls and let customers vote via WhatsApp. See live results with visual charts.', icon: '🗳️' },

  // ── PRO (Growth) ──
  { id: 'reservation', label: 'Reservations', description: 'Property bookings with check-in/out dates. For hotels, Airbnb, shortlets, and car rentals.', icon: '🏘️' },
  { id: 'table_reservation', label: 'Tables & Sections', description: 'Let customers reserve tables, booths, VIP areas and sections, with date, time and party size.', icon: '🍽️' },
  { id: 'recurring', label: 'Subscriptions', description: 'Auto-charge customers weekly or monthly. They can manage their own subscriptions via WhatsApp.', icon: '🔄' },
  { id: 'broadcast', label: 'Broadcasts', description: 'Send promotions, updates, and announcements to all your customers at once via WhatsApp.', icon: '📢' },
  { id: 'membership', label: 'Loyalty Tiers', description: 'Create Bronze/Silver/Gold tiers. Customers auto-upgrade based on spending and get discounts.', icon: '🏅' },
  { id: 'survey', label: 'Surveys', description: 'Build custom surveys with multiple question types. Send via WhatsApp and track all responses.', icon: '📊' },
  { id: 'invoice', label: 'Invoices', description: 'Create professional invoices with line items. Send via WhatsApp with a one-click payment link.', icon: '🧾' },
  { id: 'auto_reply', label: 'Auto-Reply', description: 'Set business hours and an away message. Customers who message after hours get an instant reply.', icon: '🤖' },
  { id: 'loyalty', label: 'Loyalty', description: 'Points program for repeat customers. Earn points per visit, redeem for rewards or discounts.', icon: '🏆' },
  { id: 'referral', label: 'Referral', description: 'Customers share a link, new customer books, both get rewarded. Word-of-mouth on autopilot.', icon: '🤝' },
  { id: 'reminders', label: 'Reminders', description: 'Automatic booking and payment reminders sent via WhatsApp. Reduce no-shows by up to 60%.', icon: '🔔' },
  { id: 'delivery', label: 'Delivery riders', description: 'Send paid delivery orders to your own riders on WhatsApp. They accept the job, show a pickup code, and deliver.', icon: '🛵' },

  // ── PREMIUM (Business) ──
  { id: 'staff', label: 'Staff', description: 'Assign team members to services, set work schedules, auto-balance bookings. Staff get WhatsApp notifications.', icon: '👥' },
  { id: 'whatsapp_sign', label: 'E-Signatures', description: 'Send contracts for digital signature via WhatsApp. Customers review and sign from their phone.', icon: '✍️' },
  { id: 'reports', label: 'Documents', description: 'Upload and share documents with specific customers via WhatsApp. Phone verification for security.', icon: '📄' },
  { id: 'waitlist', label: 'Waitlist', description: 'When you\'re fully booked, customers join a waitlist. Auto-notified when a slot opens up.', icon: '📝' },
  { id: 'queue', label: 'Queue', description: 'Walk-in customers check in via WhatsApp, see their position, and get notified when it\'s their turn.', icon: '📋' },
  { id: 'crowdfunding', label: 'Campaigns', description: 'Run fundraising campaigns with goals and progress tracking. Track every donor and amount.', icon: '❤️' },
  { id: 'custom_flow', label: 'Custom Flows', description: 'Custom WhatsApp menus and lookups that read your own data tables.', icon: '🧩' },

  // ── NEW ──
  { id: 'estimates', label: 'Estimates & Quotes', description: 'Send price quotes to customers. They approve and it becomes a booking.', icon: '📋' },
  { id: 'packages', label: 'Session Packages', description: 'Sell multi-session bundles. Customers buy once, redeem over time.', icon: '🎫' },
  { id: 'class_booking', label: 'Class Booking', description: 'Group classes with capacity limits. Customers sign up for available slots.', icon: '👥' },
  { id: 'multi_location', label: 'Multi-Location', description: 'Manage multiple branches. Customers choose their preferred location.', icon: '📍' },
  { id: 'waiver', label: 'Waivers', description: 'Collect liability waivers and release forms before services. Customers sign digitally from their phone.', icon: '📋' },
  { id: 'promo_verification', label: 'Promotions', description: 'Run WhatsApp-based consumer promotions with unique codes on products, packaging, or scratch cards. Instant verification and prize claiming.', icon: '🎰' },
];

// Contract capabilities are deliberately outside the public plan catalog.
export const ADMIN_MANAGED_CAPABILITIES: CapabilityDefinition<AdminManagedCapabilityId>[] = [
  { id: 'genuine_check', label: 'Waaiio Verify', description: 'Genuine product checks by contract, enabled by a Waaiio admin after checking brand rights.', icon: '🛡️' },
];
export const ALL_CAPABILITIES: CapabilityDefinition[] = [...CAPABILITIES, ...ADMIN_MANAGED_CAPABILITIES];

// ── Tier requirements ──

export const CAPABILITY_TIER_REQUIREMENTS: Record<SelfServiceCapabilityId, SubscriptionTier> & Partial<Record<AdminManagedCapabilityId, never>> = {
  // FREE
  appointment: 'free',
  scheduling: 'free',
  payment: 'free',
  ordering: 'free',
  ticketing: 'free',
  giving: 'free',
  chat: 'free',
  feedback: 'free',
  poll: 'free',

  // PRO (Growth)
  reservation: 'growth',
  table_reservation: 'free',
  recurring: 'growth',
  broadcast: 'growth',
  membership: 'growth',
  survey: 'growth',
  invoice: 'growth',
  auto_reply: 'growth',
  loyalty: 'growth',
  referral: 'growth',
  reminders: 'growth',
  // Q1/X3: Pro, Premium and the feature trial (M599 dispatch_plan_ok).
  delivery: 'growth',

  // PREMIUM (Business)
  staff: 'business',
  whatsapp_sign: 'business',
  reports: 'business',
  waitlist: 'business',
  queue: 'business',
  crowdfunding: 'business',
  custom_flow: 'business',

  // NEW
  estimates: 'free',
  packages: 'growth',
  class_booking: 'growth',
  multi_location: 'growth',
  waiver: 'growth',
  promo_verification: 'growth',
};

// ── Lookup helpers ──

export const CAPABILITY_MAP: Record<CapabilityId, CapabilityDefinition> = Object.fromEntries(
  ALL_CAPABILITIES.map(c => [c.id, c])
) as Record<CapabilityId, CapabilityDefinition>;

export const CAPABILITY_IDS: SelfServiceCapabilityId[] = CAPABILITIES.map(c => c.id);
export const ALL_CAPABILITY_IDS: CapabilityId[] = ALL_CAPABILITIES.map(c => c.id);

export function isSelfServiceCapabilityId(id: unknown): id is SelfServiceCapabilityId {
  return typeof id === 'string' && CAPABILITY_IDS.some(capability => capability === id);
}

export function isAdminManagedCapabilityId(id: unknown): id is AdminManagedCapabilityId {
  return ADMIN_MANAGED_CAPABILITIES.some(capability => capability.id === id);
}

const TIER_RANK: Record<SubscriptionTier, number> = { free: 0, growth: 1, business: 2 };

export function tierMeetsRequirement(businessTier: SubscriptionTier, requiredTier: SubscriptionTier | undefined): boolean {
  return requiredTier !== undefined && TIER_RANK[businessTier] >= TIER_RANK[requiredTier];
}

// ── Per-country plan features (S10) ──
// An authorized commercial-config save may move a SELF-SERVICE capability (e.g. feedback, poll)
// to a different subscription tier, globally (`default`) and/or per country (`by_country`). This
// mirrors the SQL `plan_features` config key and `private.plan_feature_tier_for_country`; the
// server resolves the map and the browser only displays it. Admin-managed capabilities
// (genuine_check) can never be moved. With no config (the state on merge) resolution returns the
// built-in CAPABILITY_TIER_REQUIREMENTS unchanged — so this is inert until an Owner save sets a value.

export type CapabilityTierRequirements = typeof CAPABILITY_TIER_REQUIREMENTS;

export interface PlanFeaturesConfig {
  default?: Partial<Record<string, SubscriptionTier>>;
  by_country?: Record<string, Partial<Record<string, SubscriptionTier>>>;
}

const SUBSCRIPTION_TIERS: readonly SubscriptionTier[] = ['free', 'growth', 'business'];

function isSubscriptionTier(value: unknown): value is SubscriptionTier {
  return typeof value === 'string' && (SUBSCRIPTION_TIERS as readonly string[]).includes(value);
}

/**
 * The resolved capability tier-requirement map for a business's country: the built-in map with the
 * config's global `default` overrides applied, then its `by_country[country]` overrides. Only
 * self-service capabilities with a valid tier value are moved. The one shared TypeScript lookup.
 */
export function resolveCapabilityTierRequirements(
  country?: string | null,
  planFeatures?: PlanFeaturesConfig | null,
): CapabilityTierRequirements {
  const resolved = { ...CAPABILITY_TIER_REQUIREMENTS } as CapabilityTierRequirements;
  const apply = (block?: Partial<Record<string, SubscriptionTier>>): void => {
    if (!block) return;
    for (const [capId, tier] of Object.entries(block)) {
      if (isSelfServiceCapabilityId(capId) && isSubscriptionTier(tier)) resolved[capId] = tier;
    }
  };
  apply(planFeatures?.default);
  if (country) apply(planFeatures?.by_country?.[country]);
  return resolved;
}

/** The resolved required tier for one capability in one country. Admin-managed caps are unaffected. */
export function resolveRequiredTier(
  capId: CapabilityId,
  country?: string | null,
  planFeatures?: PlanFeaturesConfig | null,
): SubscriptionTier | undefined {
  if (!isSelfServiceCapabilityId(capId)) return undefined;
  return resolveCapabilityTierRequirements(country, planFeatures)[capId];
}

/**
 * S10: the tier map for pre-business / anonymous display surfaces (marketing pricing, onboarding),
 * which run on the client and have NO business country. Resolves the GLOBAL-DEFAULT map only.
 *
 * It is the single activation seam for those surfaces. Today it returns the built-in constant
 * (no plan_features is wired to the client), so these surfaces are inert.
 *
 * TODO(S10 activation): the Owner decides this surface's country-source — viewer geo vs
 * onboarding-selected country vs global-default — AND how the global `plan_features` block
 * reaches the client (e.g. a server-delivered prop). Until that decision, pass nothing here so
 * the built-in defaults show. Dashboard surfaces already use the server-resolved per-country map.
 */
export function preBusinessTierRequirements(
  planFeatures?: PlanFeaturesConfig | null,
): CapabilityTierRequirements {
  return resolveCapabilityTierRequirements(undefined, planFeatures);
}

// ── Dependencies ──

export const CAPABILITY_DEPENDENCIES: Partial<Record<CapabilityId, CapabilityId[]>> = {
  membership: ['loyalty'],
};
