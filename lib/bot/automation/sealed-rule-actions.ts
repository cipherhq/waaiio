import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import {
  advanceRuleAction,
  readFrozenRuleActions,
  readRuleActionManifest,
  sealRuleActions,
  type FrozenRuleAction,
} from '@/lib/payments/terminal-effects';
import { blocksReminder } from '@/lib/customer-suspension';
import { ruleOptOutState } from './opt-out-state';
import {
  CUSTOMER_MESSAGE_ACTIONS,
  evaluateConditions,
  executeRuleAction,
  type BotRule,
  type RuleCondition,
  type RuleContext,
} from './rules-engine';
import type { MetaCloudService } from '@/lib/channels/meta-cloud';
import { logger } from '@/lib/logger';
import { RULE_PRIORITY_RUNS_HIGHEST_FIRST } from './rule-priority';

const EXTERNAL_ACTIONS = new Set(['send_message', 'send_template', 'notify_owner']);
const TERMINAL_ACTION_STATES = new Set(['completed', 'failed', 'indeterminate']);

/** Supported internal categories for financial authorization. */
type FinancialCategory = 'utility' | 'marketing' | 'authentication';

/** Normalize Meta's uppercase category to internal lowercase. */
export function normalizeMetaCategory(metaCategory: string): FinancialCategory | null {
  const upper = metaCategory.toUpperCase();
  if (upper === 'UTILITY') return 'utility';
  if (upper === 'MARKETING') return 'marketing';
  if (upper === 'AUTHENTICATION') return 'authentication';
  return null;
}

/**
 * Resolve a template's approved category from the sender's actual WABA via Meta API.
 * Uses the already-resolved MetaCloudService from the ResolvedChannel (decrypted
 * credentials, correct WABA). No independent channel query — the caller provides
 * the exact cloud instance that will send the template.
 *
 * Fail closed: returns null if cloud unavailable, template not found on this WABA,
 * template not APPROVED, or category unrecognized.
 */
/**
 * Attempt a paginated template lookup against the WABA.
 * Returns the normalized category if found and APPROVED, null if definitively not found.
 * Throws on transient API errors so the caller can distinguish and retry.
 */
async function lookupTemplateCategory(
  cloud: MetaCloudService,
  templateName: string,
): Promise<FinancialCategory | null> {
  let after: string | undefined;
  const MAX_PAGES = 10;
  for (let page = 0; page < MAX_PAGES; page++) {
    // Let API errors propagate — caller handles retry vs definitive failure
    const result = await cloud.getTemplates({ fields: 'name,status,category', after });
    const match = result.data.find(t => t.name === templateName && t.status === 'APPROVED');
    if (match) return normalizeMetaCategory(match.category);
    if (!result.paging?.next || !result.paging?.cursors?.after) break;
    after = result.paging.cursors.after;
  }
  return null; // Exhausted all pages — template not found or not APPROVED
}

const LOOKUP_RETRIES = 2;
const LOOKUP_RETRY_DELAY_MS = 1500;

/**
 * Resolve a template's approved category from the sender's actual WABA via Meta API.
 *
 * Retries transient Meta API errors (timeout, 5xx) up to LOOKUP_RETRIES times with
 * backoff. This handles the common case where Meta's control-plane is momentarily
 * unavailable but recovers quickly.
 *
 * Returns null (definitive not-found) only after all retries succeed without finding
 * the template. Throws only if all retries are exhausted on API errors, so the caller
 * can distinguish "definitely not approved" from "couldn't reach Meta."
 */
export async function resolveTemplateCategory(
  cloud: MetaCloudService | undefined | null,
  templateName: string,
): Promise<FinancialCategory | null> {
  if (!cloud) return null;
  let lastError: unknown;
  for (let attempt = 0; attempt <= LOOKUP_RETRIES; attempt++) {
    try {
      return await lookupTemplateCategory(cloud, templateName);
    } catch (err) {
      lastError = err;
      if (attempt < LOOKUP_RETRIES) {
        await new Promise(r => setTimeout(r, LOOKUP_RETRY_DELAY_MS * (attempt + 1)));
      }
    }
  }
  // All retries exhausted on API errors — throw so caller knows this is transient,
  // not a definitive "template does not exist" (which returns null).
  throw lastError;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function fingerprint(actionType: string, payload: unknown): string {
  return createHash('sha256').update(`${actionType}|${canonicalJson(payload)}`).digest('hex');
}

async function executeFrozenAction(
  supabase: SupabaseClient,
  paymentId: string,
  businessId: string,
  row: FrozenRuleAction,
  context: RuleContext,
  sender?: MessageSender,
  cloud?: MetaCloudService,
  categoryResolver: (c: MetaCloudService | undefined | null, t: string) => Promise<FinancialCategory | null> = resolveTemplateCategory,
): Promise<void> {
  if (row.status === 'sending') {
    // The provider boundary was crossed by a prior worker. Reconcile to the
    // conservative terminal state without re-emitting.
    const reconciled = await advanceRuleAction(supabase, paymentId, row.rule_id, 'indeterminate');
    if (!reconciled.ok) throw new Error(`rule_action_reconcile_failed:${row.rule_id}:${reconciled.error}`);
    return;
  }
  if (TERMINAL_ACTION_STATES.has(row.status)) return;

  const payload = row.action_payload || {};
  // #1103: settle a suspended customer's message as failed before the sending
  // fence, so the skip is recorded as pre-emission rather than indeterminate.
  const customerPhone = context.customer_phone?.replace(/^\+/, '');
  if (customerPhone && CUSTOMER_MESSAGE_ACTIONS.has(row.action_type) && await blocksReminder(supabase, customerPhone)) {
    const failed = await advanceRuleAction(supabase, paymentId, row.rule_id, 'failed');
    if (!failed.ok) throw new Error(`rule_action_fail_transition_failed:${row.rule_id}:${failed.error}`);
    return;
  }
  // #1396: a number that sent STOP to this shop, or an unreadable opt-out state,
  // is settled as failed before the sending fence too (pre-emission, never indeterminate).
  if (customerPhone && CUSTOMER_MESSAGE_ACTIONS.has(row.action_type)
    && await ruleOptOutState(supabase, customerPhone, businessId) !== 'none') {
    const failed = await advanceRuleAction(supabase, paymentId, row.rule_id, 'failed');
    if (!failed.ok) throw new Error(`rule_action_fail_transition_failed:${row.rule_id}:${failed.error}`);
    return;
  }
  const frozenRule: BotRule = {
    id: row.rule_id,
    name: typeof payload.__rule_name === 'string' ? payload.__rule_name : 'Automation rule',
    trigger_event: 'sealed_payment_action',
    conditions: [],
    action_type: row.action_type,
    action_payload: payload,
    priority: 0,
  };
  // Merchant-authored rule text: do NOT force a category. The inbound sender's
  // default applies for in-window replies; proactive sends without a category
  // are blocked by the financial gate (fail-closed) until the rules engine
  // supports explicit category classification for merchant-authored content.
  const sendMessage = sender
    ? async (phone: string, text: string) => { await sender.sendText({ to: phone, text }); }
    : undefined;
  // For send_template: resolve category BEFORE the sending fence.
  // resolveTemplateCategory retries transient Meta API errors (2 retries with backoff).
  // - Returns a category: lookup succeeded, proceed to emission
  // - Returns null: template definitively not APPROVED on this WABA → mark failed
  // - Throws: all retries exhausted on API errors → mark failed (retries were attempted)
  // Both null and throw mark the action as 'failed' (terminal, pre-emission).
  // The existing lifecycle has no pending→pending retry path, so inline retry inside
  // resolveTemplateCategory is the recovery mechanism for transient Meta failures.
  let preResolvedCategory: FinancialCategory | undefined;
  if (row.action_type === 'send_template' && payload.template_name) {
    try {
      const resolved = await categoryResolver(cloud, payload.template_name as string);
      if (!resolved) {
        // Template not APPROVED or category unrecognized — definitive rejection.
        const failed = await advanceRuleAction(supabase, paymentId, row.rule_id, 'failed');
        if (!failed.ok) throw new Error(`rule_action_fail_transition_failed:${row.rule_id}:${failed.error}`);
        return;
      }
      preResolvedCategory = resolved;
    } catch (lookupErr) {
      // All inline retries exhausted — Meta API persistently unavailable.
      // Mark failed (pre-emission terminal). No emission or financial reservation occurred.
      logger.withContext({ op: 'sealed-rule-actions.pre-fence-lookup', ruleId: row.rule_id })
        .error('[SEALED-RULES] Template category lookup failed after retries — marking failed');
      const failed = await advanceRuleAction(supabase, paymentId, row.rule_id, 'failed');
      if (!failed.ok) throw new Error(`rule_action_fail_transition_failed:${row.rule_id}:${failed.error}`);
      return;
    }
  }

  const sendTemplate = sender?.sendTemplate
    ? async (phone: string, templateName: string, templateParams: string[]) => {
      // Category was pre-resolved before the sending fence — safe to emit.
      const category = preResolvedCategory;
      if (!category) {
        throw new Error(`sealed_template_category_unresolved:${templateName}`);
      }
      await sender.sendTemplate!({ to: phone, templateName, templateParams, messageCategory: category });
    }
    : undefined;

  if (EXTERNAL_ACTIONS.has(row.action_type)) {
    const fenced = await advanceRuleAction(supabase, paymentId, row.rule_id, 'sending');
    if (!fenced.ok) {
      if (fenced.error === 'not_pending') return;
      throw new Error(`rule_action_fence_failed:${row.rule_id}:${fenced.error}`);
    }
    try {
      // The opt-out state was read before the fence (above); it is not read again after it.
      await executeRuleAction(supabase, businessId, frozenRule, context, sendMessage, sendTemplate, { optOutChecked: true });
      const completed = await advanceRuleAction(supabase, paymentId, row.rule_id, 'completed');
      if (!completed.ok) throw new Error(`rule_action_complete_failed:${row.rule_id}:${completed.error}`);
    } catch (error) {
      const marked = await advanceRuleAction(supabase, paymentId, row.rule_id, 'indeterminate');
      if (!marked.ok) throw new Error(`rule_action_indeterminate_failed:${row.rule_id}:${marked.error}`);
      // Indeterminate is the accepted terminal state after possible emission.
      void error;
    }
    return;
  }

  try {
    await executeRuleAction(supabase, businessId, frozenRule, context, sendMessage, sendTemplate);
    const completed = await advanceRuleAction(supabase, paymentId, row.rule_id, 'completed');
    if (!completed.ok) throw new Error(`rule_action_complete_failed:${row.rule_id}:${completed.error}`);
  } catch (error) {
    const failed = await advanceRuleAction(supabase, paymentId, row.rule_id, 'failed');
    if (!failed.ok) throw new Error(`rule_action_fail_transition_failed:${row.rule_id}:${failed.error}`);
    void error;
  }
}

/**
 * Discover once before the first successful seal, then execute only the frozen
 * winner rows. Existing seals, concurrent losers, and lost RPC responses never
 * cause a live bot_rules re-read.
 */
export async function runSealedRuleActions(params: {
  supabase: SupabaseClient;
  paymentId: string;
  businessId: string;
  event: string;
  context: RuleContext;
  sender?: MessageSender;
  /** Already-resolved MetaCloudService from the sender's channel (decrypted, correct WABA). */
  cloud?: MetaCloudService;
  /** @internal Test-only override for template category resolution. */
  _resolveTemplateCategory?: (cloud: MetaCloudService | undefined | null, templateName: string) => Promise<FinancialCategory | null>;
}): Promise<{ actionCount: number; terminalCount: number }> {
  const { supabase, paymentId, businessId, event, context, sender, cloud } = params;
  const categoryResolver = params._resolveTemplateCategory || resolveTemplateCategory;
  const existing = await readRuleActionManifest(supabase, paymentId);
  if (!existing.ok) throw new Error(`rule_manifest_lookup_failed:${existing.error}`);

  let actionCount = existing.actionCount;
  if (!existing.exists) {
    const { data: rules, error: rulesError } = await supabase
      .from('bot_rules')
      .select('id, name, trigger_event, conditions, action_type, action_payload, priority')
      .eq('business_id', businessId)
      .eq('trigger_event', event)
      .eq('is_active', true)
      .order('priority', { ascending: !RULE_PRIORITY_RUNS_HIGHEST_FIRST });
    if (rulesError) throw new Error(`rule_discovery_failed:${rulesError.message}`);

    const matched = ((rules || []) as BotRule[]).filter(rule => {
      if (!Array.isArray(rule.conditions)) throw new Error(`invalid_rule_conditions:${rule.id}`);
      return evaluateConditions(rule.conditions as RuleCondition[], context);
    });
    const candidates = matched.map(rule => {
      const payload = { ...(rule.action_payload || {}), __rule_name: rule.name };
      return {
        rule_id: rule.id,
        action_type: rule.action_type,
        action_payload: payload,
        action_fingerprint: fingerprint(rule.action_type, payload),
      };
    });
    const sealed = await sealRuleActions(supabase, paymentId, candidates);
    if (!sealed.ok) throw new Error('rule_seal_failed');
    actionCount = sealed.actionCount;
  }

  const frozen = await readFrozenRuleActions(supabase, paymentId);
  if (!frozen.ok) throw new Error(`frozen_rule_read_failed:${frozen.error}`);
  if (actionCount === undefined || frozen.rows.length !== actionCount) {
    throw new Error(`frozen_rule_count_mismatch:${actionCount ?? 'unknown'}:${frozen.rows.length}`);
  }

  for (const row of frozen.rows) {
    await executeFrozenAction(supabase, paymentId, businessId, row, context, sender, cloud, categoryResolver);
  }

  const finalRows = await readFrozenRuleActions(supabase, paymentId);
  if (!finalRows.ok) throw new Error(`frozen_rule_final_read_failed:${finalRows.error}`);
  const terminalCount = finalRows.rows.filter(row => TERMINAL_ACTION_STATES.has(row.status)).length;
  if (finalRows.rows.length !== actionCount || terminalCount !== actionCount) {
    throw new Error(`rule_actions_not_terminal:${terminalCount}:${actionCount}`);
  }
  return { actionCount, terminalCount };
}
