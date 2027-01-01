import { isSelfServiceCapabilityId } from '@/lib/capabilities/types';
import type { CapabilityId } from '@/lib/capabilities/types';
import type { FlowType } from '@/lib/constants';

/**
 * Get the first flow step based on flow type.
 */
export function getFirstStep(flowType: FlowType): string {
  switch (flowType) {
    // select_location skips itself (and fills the one location) unless 2+ active locations (#1731)
    case 'scheduling': return 'select_location';
    case 'payment': return 'select_category';
    case 'ordering': return 'browse_catalog';
    case 'ticketing': return 'select_event';
    case 'queue': return 'queue_start';
    case 'reservation': return 'select_apartment';
    case 'table_reservation': return 'select_table';
    default: return 'select_service';
  }
}

/**
 * Determine the first step based on capabilities.
 * - Single capability → go directly to that flow's first step
 * - Multiple capabilities → show capability selection menu
 * - Fallback to flow_type if no capabilities loaded
 */
/**
 * CAS-004: Extract the user-facing capability subset.
 * Single source of truth — used by getFirstStepFromCapabilities,
 * capability-selection, and semantic mismatch detection.
 *
 * Contextual capabilities (for example Instant Win promo verification) are
 * intentionally excluded from a mixed business's primary menu. They remain
 * reachable through their dedicated inbound trigger/handler, and a business
 * whose only capability is contextual still falls back to that capability's
 * first step via getFirstStepFromCapabilities().
 */
export function getUserFacingCapabilities(capabilities: CapabilityId[]): CapabilityId[] {
  const nonUserFacing = new Set(['reminders', 'feedback', 'loyalty', 'referral', 'reports', 'staff', 'whatsapp_sign', 'survey', 'poll', 'broadcast', 'recurring', 'auto_reply', 'membership', 'estimates', 'packages', 'multi_location', 'promo_verification', 'custom_flow', 'delivery']);
  if (capabilities.includes('scheduling') || capabilities.includes('table_reservation')) {
    nonUserFacing.add('payment');
    nonUserFacing.add('invoice');
  }
  return capabilities.filter(c => isSelfServiceCapabilityId(c) && !nonUserFacing.has(c));
}

export function getFirstStepFromCapabilities(capabilities: CapabilityId[], flowType: FlowType): string {
  const publicCapabilities = capabilities.filter(isSelfServiceCapabilityId);
  if (publicCapabilities.length === 0) {
    return getFirstStep(flowType);
  }

  const userFacing = getUserFacingCapabilities(publicCapabilities);

  if (userFacing.length <= 1) {
    return capabilityToFirstStep(userFacing[0] || publicCapabilities[0]);
  }

  // Multiple user-facing capabilities — route to capability selection
  return 'select_capability';
}

/**
 * Map a capability ID to its first flow step.
 */
export function capabilityToFirstStep(cap: CapabilityId): string {
  switch (cap) {
    case 'appointment': return 'select_appointment';
    case 'scheduling': return 'select_location'; // skipped unless 2+ active locations (#1731)
    case 'table_reservation': return 'select_table'; // Dedicated seating flow
    case 'giving': return 'select_category';
    case 'payment': return 'select_category';
    case 'ordering': return 'browse_catalog';
    case 'ticketing': return 'select_event';
    case 'crowdfunding': return 'select_campaign';
    case 'reservation': return 'select_apartment';
    case 'reminders': return 'select_service'; // reminders piggyback on scheduling
    case 'queue': return 'queue_start';
    case 'reports': return 'select_service'; // reports are dashboard-only, no bot flow
    case 'chat': return 'chat_start';
    case 'waitlist': return 'waitlist_join';
    case 'feedback': return 'select_service'; // feedback is post-completion
    case 'loyalty': return 'loyalty_menu';
    case 'referral': return 'select_service'; // referral is post-completion
    case 'staff': return 'select_service'; // staff enhances scheduling
    case 'estimates': return 'select_service'; // quotes initiated from dashboard, falls through to scheduling
    case 'packages': return 'select_service'; // purchased at point of booking, falls through to scheduling
    case 'class_booking': return 'select_service'; // uses scheduling flow with is_class=true
    case 'multi_location': return 'select_location'; // location selection is the first scheduling step (#1731)
    case 'genuine_check': return 'greeting'; // Inert until the approved Verify customer routing PR.
    case 'promo_verification': return 'promo_entry'; // Dedicated contextual entry step
    default: return 'select_service';
  }
}
