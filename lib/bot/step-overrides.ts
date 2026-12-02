import type { SupabaseClient } from '@supabase/supabase-js';

export interface StepOverride {
  action: 'default' | 'skip' | 'require' | 'custom';
  customPrompt: string | null;
  customOptions: unknown | null;
  branchConditions: BranchCondition[] | null;
}

type BranchOperator = 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'not_contains';

/**
 * A saved branch rule in `bot_step_overrides.branch_conditions`.
 * The flow editor (app/dashboard/flow-editor) saves the flat shape. The nested
 * shape is the older one this module was first written for; both are accepted.
 */
export type BranchCondition =
  | { field: string; operator: BranchOperator; value: string | number; targetStepId: string }
  | { condition: { field: string; op: BranchOperator; value: string | number }; next_step: string };

const BRANCH_OPERATORS = new Set<string>(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'not_contains']);

/** Read one saved rule in either shape. Returns null for anything malformed. */
function normalizeBranch(raw: unknown): { field: string; op: BranchOperator; value: unknown; target: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const nested = r.condition && typeof r.condition === 'object' ? r.condition as Record<string, unknown> : null;
  const field = nested ? nested.field : r.field;
  const op = nested ? nested.op : r.operator;
  const value = nested ? nested.value : r.value;
  const target = nested ? r.next_step : r.targetStepId;
  if (typeof field !== 'string' || !field.trim()) return null;
  if (typeof target !== 'string' || !target.trim()) return null;
  if (typeof op !== 'string' || !BRANCH_OPERATORS.has(op)) return null;
  return { field, op: op as BranchOperator, value, target };
}

type OverrideMap = Map<string, StepOverride>;

const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const cache = new Map<string, { data: OverrideMap; ts: number }>();

/**
 * Load step overrides for a business + flow type.
 * Cached for 5 minutes.
 */
export async function loadOverrides(
  supabase: SupabaseClient,
  businessId: string,
  flowType: string,
): Promise<OverrideMap> {
  const cacheKey = `${businessId}:${flowType}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL) return cached.data;

  const { data } = await supabase
    .from('bot_step_overrides')
    .select('step_id, action, custom_prompt, custom_options, branch_conditions')
    .eq('business_id', businessId)
    .eq('flow_type', flowType);

  const map: OverrideMap = new Map();
  if (data) {
    for (const row of data) {
      map.set(row.step_id, {
        action: row.action as StepOverride['action'],
        customPrompt: row.custom_prompt || null,
        customOptions: row.custom_options || null,
        branchConditions: (row.branch_conditions as BranchCondition[]) || null,
      });
    }
  }

  cache.set(cacheKey, { data: map, ts: Date.now() });

  // Prune cache if too large
  if (cache.size > 500) {
    const cutoff = Date.now() - CACHE_TTL;
    for (const [k, v] of cache) {
      if (v.ts < cutoff) cache.delete(k);
    }
  }

  return map;
}

/**
 * Evaluate branch conditions against session data.
 * Returns the target step of the first matching rule, or null so the caller
 * falls through to the step's own next(). Malformed rules, rules with an empty
 * field or target, and rules whose target fails `isValidTarget` are skipped.
 */
export function evaluateBranchConditions(
  conditions: unknown,
  sessionData: Record<string, unknown>,
  isValidTarget: (stepId: string) => boolean = () => true,
): string | null {
  if (!Array.isArray(conditions)) return null;
  for (const raw of conditions) {
    const branch = normalizeBranch(raw);
    if (!branch) continue;
    const { field, op, value, target } = branch;
    const actual = sessionData?.[field];
    if (actual === undefined || actual === null) continue;

    let matches = false;
    switch (op) {
      case 'eq':
        matches = String(actual) === String(value);
        break;
      case 'neq':
        matches = String(actual) !== String(value);
        break;
      case 'gt':
        matches = Number(actual) > Number(value);
        break;
      case 'gte':
        matches = Number(actual) >= Number(value);
        break;
      case 'lt':
        matches = Number(actual) < Number(value);
        break;
      case 'lte':
        matches = Number(actual) <= Number(value);
        break;
      case 'contains':
        matches = String(actual).toLowerCase().includes(String(value).toLowerCase());
        break;
      case 'not_contains':
        matches = !String(actual).toLowerCase().includes(String(value).toLowerCase());
        break;
    }

    if (matches && isValidTarget(target)) return target;
  }
  return null;
}
