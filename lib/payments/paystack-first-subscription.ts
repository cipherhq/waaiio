import type { SupabaseClient } from '@supabase/supabase-js';
import { runOnboardingVerify } from '@/lib/onboarding/verify-subscription';

/**
 * First paid Paystack Pro/Premium charge, activated from the signed `charge.success` webhook.
 *
 * Before this, only the signed-in browser callback (`/api/onboarding/verify`) activated a
 * first subscription charge, so a payer who paid on another device or closed the tab was
 * charged but stayed on Starter. This runs the exact same authority, `runOnboardingVerify`:
 * it re-verifies the reference with Paystack, recomputes the plan price for the business's
 * country, checks the business owner, records one `subscription_payments` row and activates
 * through `activate_paid_subscription`. Both paths converge on the same evidence row (unique
 * per subscription and period) and the same allowance source_ref, so either order, a repeat,
 * or both at once give one active subscription and one included-allowance grant.
 *
 * The caller only routes a charge here when it carries `whatsapp_subscription` metadata and
 * matched no existing payment or subscription (role F): renewals (role C) never reach it.
 */
export type FirstSubscriptionOutcome =
  | { kind: 'activated' }
  /** Worth Paystack retrying: provider not confirmed yet, or a server/config failure. */
  | { kind: 'retry'; status: number; message: string }
  /** Will not succeed on retry: left for reconciliation; the browser verify still works. */
  | { kind: 'refused'; status: number; message: string };

function metadataString(metadata: Record<string, unknown>, key: string): string | null {
  const value = metadata[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export async function activateFirstPaystackSubscription(
  service: SupabaseClient,
  reference: string,
  data: Record<string, unknown>,
): Promise<FirstSubscriptionOutcome> {
  const metadata = (data.metadata ?? {}) as Record<string, unknown>;
  if (metadata.type !== 'whatsapp_subscription') {
    return { kind: 'refused', status: 400, message: 'not a subscription charge' };
  }
  // A Stripe checkout reference would take the Stripe branch of the shared verify.
  if (!reference || reference.startsWith('cs_')) {
    return { kind: 'refused', status: 400, message: 'not a Paystack reference' };
  }

  // user_id is set by the server at initialize (app/api/onboarding/subscribe/route.ts). It is
  // only a claim here: the shared verify refuses unless that user owns the business named in
  // the provider-verified metadata.
  const userId = metadataString(metadata, 'user_id');
  if (!userId || !metadataString(metadata, 'business_id') || !metadataString(metadata, 'plan')) {
    return { kind: 'refused', status: 400, message: 'subscription metadata incomplete' };
  }

  // Price-lock record from initialize: the signed charge must match it. The shared verify then
  // re-checks the provider-verified amount against the server-recomputed country price.
  const lockedAmount = metadata.expected_amount_minor;
  if (lockedAmount !== undefined && lockedAmount !== null && Number(lockedAmount) !== Number(data.amount)) {
    return { kind: 'refused', status: 400, message: 'charge amount differs from the initialize price lock' };
  }

  const response = await runOnboardingVerify({ userId, ownerClient: service }, { reference });
  if (response.status === 200) return { kind: 'activated' };

  let message = '';
  try {
    const body = (await response.json()) as { message?: unknown };
    message = typeof body.message === 'string' ? body.message : '';
  } catch {
    message = '';
  }
  if (response.status >= 500 || response.status === 402) {
    return { kind: 'retry', status: response.status, message };
  }
  return { kind: 'refused', status: response.status, message };
}
