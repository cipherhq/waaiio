import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * businesses.metadata is one JSON object shared by many screens and server jobs
 * (WhatsApp alert switches, the onboarding checklist, booking settings, ...).
 * A screen that saved the whole object from its own page-load copy silently
 * undid every newer key. Saves go through mergeBusinessMetadata instead, which
 * changes only the keys it is given.
 */

/**
 * Top-level metadata keys the owner's own dashboard screens save. Anything not
 * listed (for example onboarding_checklist, set by its own route) cannot be
 * written through /api/business/metadata.
 */
export const OWNER_EDITABLE_METADATA_KEYS = [
  // Settings → Notifications
  'notification_preferences',
  // Settings → Features: queue
  'queue_avg_service_minutes', 'queue_notify_staff', 'queue_paused',
  // Settings → Features: ordering
  'ordering_quick_add', 'ordering_browse_by_category', 'logistics_mode', 'custom_order_mode', 'custom_order_config',
  // Settings → Features: ordering, web shop page /s/<slug> (#1201; missing = on)
  'web_shop_enabled',
  // Settings → Features: customer protection
  'customer_daily_reply_limit',
  // Settings → Business: time format and booking settings
  'time_format',
  'slot_interval_minutes', 'max_advance_days', 'max_party_size', 'date_range_days', 'prepay_mode', 'reminder_hours',
  'max_ticket_quantity', 'special_requests_enabled', 'special_request_options', 'pre_booking_questions',
  // Settings → Payments: bank transfer switch, checkout, shipping
  'bank_transfer_enabled',
  'require_terms_before_payment', 'terms_text', 'max_payment_amount',
  'shipping_mode', 'default_shipping_fee', 'min_order_amount',
  // Waitlist page
  'waitlist_auto_notify',
  // Referrals page
  'referral_reward_type', 'referral_reward_amount', 'referral_reward_description',
  // Loyalty page
  'loyalty_earning_enabled', 'loyalty_points_mode', 'loyalty_points_per_visit', 'loyalty_points_per_currency',
  'loyalty_reward_threshold', 'loyalty_reward_description',
  // Dashboard first-login tour: when it was shown (lib/dashboard-tour.ts)
  'dashboard_tour',
  // Dashboard: the owner closed the "the payment fee is off" notice (M706, S30). Safe here, unlike
  // the switch itself: this key can only hide a notice, never turn a fee on or off.
  'customer_fee_notice_dismissed',
] as const;

export type OwnerEditableMetadataKey = typeof OWNER_EDITABLE_METADATA_KEYS[number];

export interface MetadataPatch {
  /** Keys to set to these values. */
  set?: Record<string, unknown>;
  /** Keys to remove. */
  unset?: string[];
}

const MERGE_ATTEMPTS = 3;

export class BusinessMetadataConflictError extends Error {
  constructor() { super('business_metadata_update_conflict'); }
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

/**
 * Re-reads the current metadata, applies only the patch's keys, and writes it
 * back guarded by updated_at (moved by the update_businesses_updated_at trigger
 * on every update). If another write landed in between, it re-reads and tries
 * again, so a concurrent write is merged, never overwritten. Same pattern as
 * the onboarding checklist route and mergeBookingMetadata.
 *
 * `patch` may be a function of the current metadata (for toggles).
 * Returns the metadata as written, or null when the business does not exist.
 */
export async function mergeBusinessMetadata(
  db: SupabaseClient,
  businessId: string,
  patch: MetadataPatch | ((current: Record<string, unknown>) => MetadataPatch),
  /** Recheck a caller's direct ownership and non-suspended status on each CAS attempt. */
  ownerScope?: { ownerId: string },
): Promise<Record<string, unknown> | null> {
  for (let attempt = 0; attempt < MERGE_ATTEMPTS; attempt++) {
    let read = db.from('businesses').select('metadata, updated_at').eq('id', businessId);
    if (ownerScope) read = read.eq('owner_id', ownerScope.ownerId).neq('status', 'suspended');
    const { data: business, error } = await read.maybeSingle();
    if (error) throw error;
    if (!business) return null;
    const current = asObject(business.metadata);
    const { set = {}, unset = [] } = typeof patch === 'function' ? patch(current) : patch;
    const next = { ...current, ...set };
    for (const key of unset) delete next[key];
    let write = db.from('businesses').update({ metadata: next })
      .eq('id', businessId).eq('updated_at', business.updated_at);
    if (ownerScope) write = write.eq('owner_id', ownerScope.ownerId).neq('status', 'suspended');
    const { data: updated, error: updateError } = await write.select('id');
    if (updateError) throw updateError;
    if (Array.isArray(updated) && updated.length > 0) return next;
  }
  throw new BusinessMetadataConflictError();
}
