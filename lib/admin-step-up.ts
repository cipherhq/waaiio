/**
 * Operation-bound, single-use, concurrency-safe admin step-up authorization.
 *
 * SEC-005 Layer 4: Sensitive admin operations require fresh MFA confirmation
 * bound to the exact operation, target, and parameters.
 *
 * Flow:
 *  1. PREPARE — Server records admin, session, action, target, params; creates
 *     a pending grant and verified factor; returns stepUpId (challengeId empty).
 *  2. VERIFY — Admin submits TOTP code; server challenges and verifies on one TLS connection; marks
 *     step-up as verified. The step-up is now consumable for exactly 5 minutes.
 *  3. CONSUME — At the mutation boundary, the route handler atomically consumes
 *     the step-up. If already consumed, expired, or mismatched, the mutation
 *     is rejected.
 *
 * Concurrency safety: consumption uses UPDATE ... WHERE consumed_at IS NULL
 * RETURNING id, which is atomic under PostgreSQL's MVCC. Two concurrent
 * consumers of the same step-up: exactly one gets the row, the other gets
 * zero rows and is rejected.
 */

import { createHash } from 'crypto';
import type { PlatformAdmin } from './admin-auth';
import { logAdminAudit } from '@/lib/admin-audit';
import { verifyTotpOnSingleConnection } from '@/lib/admin-mfa-transport';
import {
  isFreshPasskeyTap, PASSKEY_WAIVABLE_ACTIONS, passkeyChallengeId, passkeySessionStatus, TOTP_ONLY_ACTIONS,
} from '@/lib/admin-passkey';

export type StepUpAction =
  | 'payout_approve'
  | 'payout_reject'
  | 'payout_generate'
  | 'provider_config'
  | 'team_grant'
  | 'team_revoke'
  | 'impersonate'
  | 'refund'
  | 'reseller_payout_approve'
  | 'reseller_payout_reject'
  | 'reseller_payout_mark_paid'
  | 'reseller_payout_generate'
  | 'commercial_config'
  | 'messaging_config'
  | 'messaging_suspension'
  | 'business_status'
  | 'payout_confirm_settlement'
  | 'payout_force_settle'
  | 'channel_change_execute'
  | 'passkey_approve'
  | 'passkey_remove'
  | 'customer_suspension'
  | 'admin_broadcast'
  | 'subscription_admin_action'
  // #1175 F16, F17, S21 (M560)
  | 'signin_pause_clear'
  | 'mfa_factor_remove'
  | 'two_step_rollout'
  // Refund and payout fix (M572): consumed inside their database functions; never passkey-waivable
  | 'payout_record_sent'
  | 'payout_cancel_unsent'
  | 'refund_record_outside'
  | 'refund_outside_close'
  | 'refund_debt_approve'
  | 'payout_release_withheld'
  | 'debt_writeoff_prepare'
  | 'debt_writeoff_approve'
  // Deciding a customer refund request (M588): consumed by the route, never passkey-waivable
  | 'refund_request_decide'
  | 'subscription_cancel_refund'
  // Fair-use replies (M598): consumed inside their database functions; never passkey-waivable
  | 'reply_topup'
  | 'reply_rate_set'
  | 'reply_rate_remove'
  // Waaiio Delivery (M603): consumed inside their database functions; never passkey-waivable
  | 'delivery_tariff_create'
  | 'delivery_setting_change'
  | 'delivery_rider_bank_approve'
  | 'delivery_rider_adjust'
  | 'delivery_rider_approve'
  // Waaiio Delivery refund of the delivery part (M609 X8 = B): consumed inside its database function; never passkey-waivable
  | 'delivery_refund'
  // Waaiio Delivery desk (M617): consumed inside private.wdj_desk; never passkey-waivable
  | 'delivery_desk_action'
  // Late payment part 4 (M622): consumed inside their database functions; never passkey-waivable
  | 'late_payment_hand_close'
  | 'late_payment_reclassify'
  | 'late_payment_custody_correct'
  // Titan DVA staging certification: consumed in M664, never passkey-waivable.
  | 'titan_dva_test_configure'
  | 'titan_dva_shop_enrollment'
  | 'titan_dva_test_rollout'
  | 'titan_dva_refund_reserve'
  | 'titan_dva_test_authorize_held_recovery'
  | 'titan_dva_test_reconcile_held'
  | 'titan_dva_test_repair_confirmation'
  // Waaiio Verify enterprise groups (#1385 ES5, M682): both grant or end access across
  // businesses. EQ1 A leaves no third action, because only the brand's own owner activates a link.
  | 'genuine_group_member_invite'
  | 'genuine_group_close'
  // Waaiio Delivery stops and Owner report (M688): consumed inside private.wds_clear / private.wdo_settings_set; never passkey-waivable
  | 'delivery_stop_clear'
  | 'delivery_report_settings'
  // Agent pay (#1614 F14, M712 + M715): consumed inside agent_private.admin_* functions; never passkey-waivable
  | 'agent_manage'
  | 'agent_payout_generate'
  | 'agent_payout_mark_paid';

const STEP_UP_MAX_AGE_SECONDS = 300; // 5 minutes

/**
 * Canonical hash of operation parameters.
 * Ensures that the step-up is bound to the exact values the admin confirmed.
 *
 * Uses recursive stable serialization — NOT JSON.stringify with a replacer
 * array, which silently drops nested object keys that aren't in the array.
 */
export function hashOperationParams(params: Record<string, unknown>): string {
  return createHash('sha256').update(stableStringify(params)).digest('hex');
}

/**
 * Recursively serialize a value with sorted object keys at every nesting level.
 * Produces a deterministic string for any JSON-compatible value tree.
 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export interface StepUpPrepareResult {
  stepUpId: string;
  factorId: string;
  challengeId: string;
  /** How the admin confirms: authenticator code, or a fresh passkey tap. */
  method: 'totp' | 'passkey';
  /** Trusted passkey session and a no-money-out action: nothing to confirm. */
  notRequired?: true;
}

/**
 * Prepare a step-up authorization for a sensitive operation.
 *
 * Selects the verified factor using the admin bearer token and records the
 * pending operation. The challenge is created only when the code is submitted.
 */
export async function prepareStepUp(
  admin: PlatformAdmin,
  actionType: StepUpAction,
  targetId: string | null,
  params: Record<string, unknown>,
): Promise<StepUpPrepareResult> {
  const { createServiceClient } = await import('@/lib/supabase/service');
  const supabase = createServiceClient();
  // Session ID comes from the same cryptographically verified admin access token.
  const sessionId = admin.sessionId;
  if (!sessionId) {
    throw new StepUpError('Cannot determine session identity');
  }

  const paramsHash = hashOperationParams(params);

  // Passkey sessions (Owner decision 2026-11-12). The mutation routes enforce
  // the same rule independently; this only tells the UI what to ask for.
  if (!TOTP_ONLY_ACTIONS.has(actionType)) {
    const passkey = await passkeySessionStatus(admin);
    if (passkey.withinWindow && PASSKEY_WAIVABLE_ACTIONS.has(actionType)) {
      return { stepUpId: '', factorId: '', challengeId: '', method: 'passkey', notRequired: true };
    }
    if (passkey.trusted) {
      // factor_id NULL marks a passkey grant; the TOTP verify path rejects it.
      const { data: grant, error: grantError } = await supabase
        .from('admin_step_up_authorizations')
        .insert({
          admin_user_id: admin.userId,
          session_id: sessionId,
          action_type: actionType,
          target_id: targetId,
          params_hash: paramsHash,
          challenge_id: null,
          factor_id: null,
          expires_at: new Date(Date.now() + STEP_UP_MAX_AGE_SECONDS * 1000).toISOString(),
        })
        .select('id')
        .single();
      if (grantError || !grant) throw new StepUpError('Failed to create step-up authorization');
      return { stepUpId: grant.id, factorId: '', challengeId: '', method: 'passkey' };
    }
  }

  // C0: Use official GET /auth/v1/user endpoint (SDK's mfa.listFactors() uses this).
  // GET /auth/v1/factors does NOT exist in GoTrue — runtime blocker.
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) throw new StepUpError('Missing Supabase configuration');

  const userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: {
      'Authorization': `Bearer ${admin.bearerToken}`,
      'apikey': anonKey,
    },
  });

  if (!userRes.ok) throw new StepUpError('Failed to get user MFA factors');
  const userData = await userRes.json();

  const totpFactor = (userData.factors ?? [])
    .find((f: { factor_type: string; status: string }) => f.factor_type === 'totp' && f.status === 'verified');

  if (!totpFactor) {
    throw new StepUpError('No verified TOTP factor enrolled');
  }

  // Insert the pending step-up authorization
  const { data: stepUp, error: insertError } = await supabase
    .from('admin_step_up_authorizations')
    .insert({
      admin_user_id: admin.userId,
      session_id: sessionId,
      action_type: actionType,
      target_id: targetId,
      params_hash: paramsHash,
      challenge_id: null,
      factor_id: totpFactor.id,
      expires_at: new Date(Date.now() + STEP_UP_MAX_AGE_SECONDS * 1000).toISOString(),
    })
    .select('id')
    .single();

  if (insertError || !stepUp) {
    throw new StepUpError('Failed to create step-up authorization');
  }

  return {
    stepUpId: stepUp.id,
    factorId: totpFactor.id,
    challengeId: '',
    method: 'totp',
  };
}

/**
 * Verify a passkey step-up. The browser taps the passkey through Supabase
 * Auth (which refreshes the session's mfa/webauthn amr timestamp) and then
 * calls this with the refreshed access token. The tap must be later than the
 * grant, and each tap verifies at most one grant (unique challenge_id, M538).
 */
export async function verifyPasskeyStepUp(admin: PlatformAdmin, stepUpId: string): Promise<void> {
  const { createServiceClient } = await import('@/lib/supabase/service');
  const supabase = createServiceClient();
  const sessionId = admin.sessionId;
  if (!sessionId) throw new StepUpError('Cannot determine session identity');

  const { data: stepUp, error } = await supabase
    .from('admin_step_up_authorizations')
    .select('id, admin_user_id, session_id, action_type, challenge_id, factor_id, verified_at, consumed_at, expires_at, created_at')
    .eq('id', stepUpId)
    .single();

  if (error || !stepUp) throw new StepUpError('Step-up authorization not found');
  if (stepUp.admin_user_id !== admin.userId) throw new StepUpError('Step-up belongs to a different admin');
  if (stepUp.session_id !== sessionId) throw new StepUpError('Step-up belongs to a different session');
  if (stepUp.verified_at) throw new StepUpError('Step-up already verified');
  if (stepUp.consumed_at) throw new StepUpError('Step-up already consumed');
  if (new Date(stepUp.expires_at) < new Date()) throw new StepUpError('Step-up expired', true);
  if (stepUp.factor_id || TOTP_ONLY_ACTIONS.has(stepUp.action_type as StepUpAction)) {
    throw new StepUpError('This operation needs your authenticator code.', true);
  }

  const passkey = await passkeySessionStatus(admin);
  if (!passkey.trusted || !isFreshPasskeyTap(passkey.verifiedAt, stepUp.created_at)) {
    throw new StepUpError('Tap your passkey to confirm this operation.');
  }

  const { data: marked, error: updateError } = await supabase
    .from('admin_step_up_authorizations')
    .update({ challenge_id: passkeyChallengeId(sessionId, passkey.verifiedAt!), verified_at: new Date().toISOString() })
    .eq('id', stepUpId)
    .eq('admin_user_id', admin.userId)
    .eq('session_id', sessionId)
    .is('factor_id', null)
    .is('challenge_id', null)
    .is('verified_at', null)
    .is('consumed_at', null)
    .gt('expires_at', new Date().toISOString())
    .select('id')
    .maybeSingle();

  if (updateError?.code === '23505') {
    throw new StepUpError('That passkey tap was already used. Tap your passkey again.');
  }
  if (updateError || !marked) throw new StepUpError('Step-up verification is no longer pending. Cancel and restart this operation.', true);
}

/**
 * Verify a step-up authorization with a TOTP code.
 *
 * Verifies the MFA challenge via GoTrue API and marks the step-up as verified.
 */
export async function verifyStepUp(
  admin: PlatformAdmin,
  stepUpId: string,
  code: string,
): Promise<{ access_token: string; refresh_token: string }> {
  const { createServiceClient } = await import('@/lib/supabase/service');
  const supabase = createServiceClient();

  // Session ID comes from the same cryptographically verified admin access token.
  const sessionId = admin.sessionId;
  if (!sessionId) throw new StepUpError('Cannot determine session identity');

  // Load the pending step-up
  const { data: stepUp, error } = await supabase
    .from('admin_step_up_authorizations')
    .select('id, admin_user_id, session_id, challenge_id, factor_id, verified_at, consumed_at, expires_at')
    .eq('id', stepUpId)
    .single();

  if (error || !stepUp) throw new StepUpError('Step-up authorization not found');
  if (stepUp.admin_user_id !== admin.userId) throw new StepUpError('Step-up belongs to a different admin');
  // SEC-005: Verify the same session that prepared the step-up is verifying it
  if (stepUp.session_id !== sessionId) throw new StepUpError('Step-up belongs to a different session');
  if (stepUp.verified_at) throw new StepUpError('Step-up already verified');
  if (stepUp.consumed_at) throw new StepUpError('Step-up already consumed');
  if (new Date(stepUp.expires_at) < new Date()) throw new StepUpError('Step-up expired');

  // Always verify against the exact factor that created this challenge.
  // Re-enumerating factors can select another factor if their order changes.
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) throw new StepUpError('Missing Supabase configuration');
  if (!stepUp.factor_id) throw new StepUpError('Step-up challenge has no factor identity');

  if (stepUp.challenge_id) throw new StepUpError('Cancel and restart this operation with a fresh code.', true);

  let challengeId: string;
  let verifiedSession: { access_token: string; refresh_token: string };
  try {
    verifiedSession = await verifyTotpOnSingleConnection({
      supabaseUrl, anonKey, bearerToken: admin.bearerToken,
      factorId: stepUp.factor_id, code,
      bindChallenge: async id => {
        // One attempt per prepared grant. Concurrent callers cannot rotate or
        // replace an already bound challenge, including after an MFA failure.
        const { data: bound, error: bindError } = await supabase
          .from('admin_step_up_authorizations')
          .update({ challenge_id: id })
          .eq('id', stepUpId)
          .eq('admin_user_id', admin.userId)
          .eq('session_id', sessionId)
          .eq('factor_id', stepUp.factor_id)
          .is('challenge_id', null)
          .is('verified_at', null)
          .is('consumed_at', null)
          .gt('expires_at', new Date().toISOString())
          .select('id')
          .maybeSingle();
        if (bindError || !bound) throw new Error('Step-up is no longer pending');
        challengeId = id;
      },
    });
  } catch {
    throw new StepUpError('MFA verification failed. Cancel and restart this operation with a fresh code.', true);
  }

  // The verification transition is conditional on *all* pending-state
  // predicates. Checking only the error is insufficient: UPDATE of zero rows
  // is not an authorization success (and races must not re-verify an old grant).
  const { data: marked, error: updateError } = await supabase
    .from('admin_step_up_authorizations')
    .update({ verified_at: new Date().toISOString() })
    .eq('id', stepUpId)
    .eq('admin_user_id', admin.userId)
    .eq('session_id', sessionId)
    .eq('challenge_id', challengeId!)
    .eq('factor_id', stepUp.factor_id)
    .is('verified_at', null)
    .is('consumed_at', null)
    .gt('expires_at', new Date().toISOString())
    .select('id')
    .maybeSingle();

  if (updateError || !marked) throw new StepUpError('Step-up verification is no longer pending. Cancel and restart this operation.', true);

  return { access_token: verifiedSession.access_token, refresh_token: verifiedSession.refresh_token };
}

/**
 * Atomically consume a verified step-up authorization at the mutation boundary.
 *
 * This is the concurrency-safe gate. The UPDATE ... WHERE consumed_at IS NULL
 * ensures exactly-once consumption under concurrent requests.
 *
 * @param admin - The authenticated admin (must match step-up owner)
 * @param stepUpId - The step-up authorization ID
 * @param actionType - Must match the action the step-up was created for
 * @param targetId - Must match the target
 * @param params - Must hash to the same value as preparation
 * @returns true if consumed successfully
 * @throws StepUpError if the step-up is invalid, expired, mismatched, or already consumed
 */
export async function consumeStepUp(
  admin: PlatformAdmin,
  stepUpId: string,
  actionType: StepUpAction,
  targetId: string | null,
  params: Record<string, unknown>,
): Promise<boolean> {
  const { createServiceClient } = await import('@/lib/supabase/service');
  const supabase = createServiceClient();
  // Session ID comes from the same cryptographically verified admin access token.
  const sessionId = admin.sessionId;
  if (!sessionId) throw new StepUpError('Cannot determine session identity');

  const paramsHash = hashOperationParams(params);

  // Atomic consumption: all predicates — including target_id — are checked
  // in the same UPDATE. If any predicate fails, zero rows are updated and
  // the step-up is NOT consumed. No post-hoc rollback needed.
  let query = supabase
    .from('admin_step_up_authorizations')
    .update({ consumed_at: new Date().toISOString() })
    .eq('id', stepUpId)
    .eq('admin_user_id', admin.userId)
    .eq('session_id', sessionId)
    .eq('action_type', actionType)
    .eq('params_hash', paramsHash)
    .not('verified_at', 'is', null)
    .is('consumed_at', null)
    .gt('expires_at', new Date().toISOString());

  // Handle null target_id atomically within the same query
  if (targetId === null) {
    query = query.is('target_id', null);
  } else {
    query = query.eq('target_id', targetId);
  }

  const { data, error } = await query.select('id');

  if (error) throw new StepUpError('Step-up consumption query failed');

  if (!data || data.length === 0) {
    throw new StepUpError('Step-up authorization invalid, expired, already used, or does not match this operation');
  }

  // Log the step-up consumption
  logAdminAudit({
    actorId: admin.userId,
    action: 'step_up_consumed',
    entityType: actionType,
    entityId: targetId ?? null,
    details: { step_up_id: stepUpId, action_type: actionType },
    ipAddress: 'server',
  });

  return true;
}

/**
 * Gate for financial actions that move no money out. A trusted passkey
 * session within its 12-hour window skips step-up (audited); every other
 * session must present a consumable step-up exactly as before.
 * Money-out routes must call consumeStepUp directly, never this.
 */
export async function consumeStepUpOrPasskeyWaiver(
  admin: PlatformAdmin,
  stepUpId: string | null | undefined,
  actionType: StepUpAction,
  targetId: string | null,
  params: Record<string, unknown>,
): Promise<'consumed' | 'waived'> {
  if (PASSKEY_WAIVABLE_ACTIONS.has(actionType) && (await passkeySessionStatus(admin)).withinWindow) {
    logAdminAudit({
      actorId: admin.userId,
      action: 'step_up_waived_passkey',
      entityType: actionType,
      entityId: targetId ?? null,
      details: { action_type: actionType, session_id: admin.sessionId ?? null },
      ipAddress: 'server',
    });
    return 'waived';
  }
  if (!stepUpId) throw new StepUpError('Step-up authorization required');
  await consumeStepUp(admin, stepUpId, actionType, targetId, params);
  return 'consumed';
}

export class StepUpError extends Error {
  constructor(message: string, public readonly restartRequired = false) {
    super(message);
    this.name = 'StepUpError';
  }
}
