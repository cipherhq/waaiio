import type { CustomFlowAnswerType, CustomFlowHandoffCapability, CustomFlowNode } from '@/lib/bot/custom-flow/types';
import { readColumns, type DataColumn } from '@/lib/bot/custom-flow/data';
import { validateDefinition } from '@/lib/bot/custom-flow/definition';
import { readDraft } from './definition';
import { createTemplate } from './templates';
import type { FlowPlan } from './abilities';
import type { EditableFlow } from './order';
import type { StarterList } from './starters';

/**
 * Ace's Custom Flow plan (#1641 F13, S9). Ace returns a starter-shaped plan,
 * never raw nodes. It is turned into the same FlowPlan the start screen uses
 * (lists for the existing data `create_table` action, steps for the existing
 * `save` action), so FlowSetup's create() path, every server rule and the
 * stored format stay as they are. Lists are made empty (F14); a hand-over
 * never names a record (F15); no keyword is set here (F17).
 */
export const ACE_PLAN_MAX_SECTIONS = 9;
export const ACE_ASK_TYPES = ['text', 'yes_no', 'date', 'choice'] as const;
export type AceAskType = Extract<CustomFlowAnswerType, (typeof ACE_ASK_TYPES)[number]>;
export const ACE_HANDOFFS: readonly CustomFlowHandoffCapability[] = ['ticketing', 'giving', 'payment', 'chat'];

export type AcePlanSection =
  | { kind: 'list'; label: string; prompt: string; columns: { name: string; label: string }[]; reply: string; search: string[] }
  | { kind: 'message'; label: string; text: string }
  | { kind: 'ask'; label: string; question: string; answer_type: AceAskType; options: string[] }
  | { kind: 'handoff'; label: string; capability: CustomFlowHandoffCapability };

export interface AceFlowPlan {
  name: string;
  menu_text: string;
  sections: AcePlanSection[];
}

const NO_MATCH = 'Nothing matches that yet. Try another word.';
const COLUMN_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown, max: number, min = 1): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length >= min && t.length <= max ? t : null;
};
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));

/**
 * Strict reader for the model's output. Returns null when anything is out of
 * shape. `handoffs` = the hand-overs this shop may use (its effective
 * capabilities); a section naming any other is refused, not silently dropped,
 * so the preview never differs from what the merchant approved.
 */
export function readAcePlan(raw: unknown, handoffs: readonly string[]): AceFlowPlan | null {
  if (!isRecord(raw) || !keys(raw, ['name', 'menu_text', 'sections'])) return null;
  const name = str(raw.name, 120);
  const menuText = str(raw.menu_text, 1000);
  if (!name || !menuText || !Array.isArray(raw.sections) || raw.sections.length < 1 || raw.sections.length > ACE_PLAN_MAX_SECTIONS) return null;

  const labels = new Set<string>();
  const sections: AcePlanSection[] = [];
  for (const s of raw.sections) {
    if (!isRecord(s)) return null;
    const label = str(s.label, 24);
    if (!label || labels.has(label.toLowerCase())) return null;
    labels.add(label.toLowerCase());
    switch (s.kind) {
      case 'list': {
        if (!keys(s, ['kind', 'label', 'prompt', 'columns', 'reply', 'search'])) return null;
        const prompt = str(s.prompt, 300);
        const reply = str(s.reply, 1000);
        if (!prompt || !reply || !Array.isArray(s.columns) || s.columns.length < 1 || s.columns.length > 8
          || !Array.isArray(s.search) || s.search.length < 1 || s.search.length > 4) return null;
        const columns: { name: string; label: string }[] = [];
        for (const c of s.columns) {
          if (!isRecord(c) || !keys(c, ['name', 'label'])) return null;
          const cname = typeof c.name === 'string' && COLUMN_NAME.test(c.name) ? c.name : null;
          const clabel = str(c.label, 60);
          if (!cname || !clabel || columns.some(x => x.name === cname)) return null;
          columns.push({ name: cname, label: clabel });
        }
        const names = new Set(columns.map(c => c.name));
        const search = s.search.filter((f): f is string => typeof f === 'string');
        if (search.length !== s.search.length || !search.every(f => names.has(f)) || new Set(search).size !== search.length) return null;
        // Every {{placeholder}} in the reply must be one of this list's columns.
        const used = [...reply.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)].map(m => m[1]);
        if (!used.length || !used.every(u => names.has(u))) return null;
        sections.push({ kind: 'list', label, prompt, columns, reply, search });
        break;
      }
      case 'message': {
        if (!keys(s, ['kind', 'label', 'text'])) return null;
        // Empty is allowed: like a starter's info step, the merchant writes it before going live.
        const text = typeof s.text === 'string' && s.text.trim().length <= 1000 ? s.text.trim() : null;
        if (text === null || /\{\{/.test(text)) return null;
        sections.push({ kind: 'message', label, text });
        break;
      }
      case 'ask': {
        if (!keys(s, ['kind', 'label', 'question', 'answer_type', 'options'])) return null;
        const question = str(s.question, 1000);
        const type = (ACE_ASK_TYPES as readonly unknown[]).includes(s.answer_type) ? s.answer_type as AceAskType : null;
        if (!question || !type || !Array.isArray(s.options)) return null;
        const options = s.options.map(o => str(o, 24));
        if (options.some(o => o === null)) return null;
        if (type === 'choice') {
          const max = options.length <= 3 ? 20 : 24;
          if (options.length < 2 || options.length > 10 || options.some(o => o!.length > max)
            || new Set(options.map(o => o!.toLowerCase())).size !== options.length) return null;
        } else if (options.length) return null;
        sections.push({ kind: 'ask', label, question, answer_type: type, options: options as string[] });
        break;
      }
      case 'handoff': {
        if (!keys(s, ['kind', 'label', 'capability'])) return null;
        const capability = ACE_HANDOFFS.find(c => c === s.capability);
        if (!capability || !handoffs.includes(capability)) return null;
        sections.push({ kind: 'handoff', label, capability });
        break;
      }
      default:
        return null;
    }
  }
  return { name, menu_text: menuText, sections };
}

const toList = (section: Extract<AcePlanSection, { kind: 'list' }>, index: number): StarterList => ({
  key: `ace_${index + 1}`,
  name: section.label.slice(0, 80),
  label: section.label,
  prompt: section.prompt,
  columns: section.columns.map((c): DataColumn => ({ name: c.name, label: c.label, type: 'text', required: true })),
  reply: section.reply,
  search: [...section.search],
});

/** The plan as a FlowPlan for FlowSetup's existing create() path. Section labels are unique, so list names are too. */
export function acePlanToFlowPlan(plan: AceFlowPlan): FlowPlan {
  const lists = plan.sections.flatMap((s, i) => (s.kind === 'list' ? [toList(s, i)] : []));
  function build(base: EditableFlow): EditableFlow {
    // Editor metadata is regenerated after a rebuild, as in abilities.build (#1566 S7).
    const { editor_order: _ignored, editor_layout: _ignoredLayout, ...rest } = base;
    const menuId = base.guided?.menu_id ?? 'main_menu';
    const nodes: CustomFlowNode[] = plan.sections.map((s, i): CustomFlowNode => {
      const n = i + 1;
      switch (s.kind) {
        case 'list': {
          const list = toList(s, i);
          return { id: `lookup_${list.key}`, type: 'lookup', table: list.name, search_fields: [...list.search], prompt: list.prompt, reply: list.reply, no_match: NO_MATCH, next: menuId };
        }
        case 'message':
          return { id: `info_ace_${n}`, type: 'message', text: s.text, next: menuId };
        case 'ask':
          return { id: `ask_ace_${n}`, type: 'ask', answer_type: s.answer_type, question: s.question, ...(s.answer_type === 'choice' ? { options: [...s.options] } : {}), next: menuId };
        case 'handoff':
          return { id: `handoff_ace_${n}`, type: 'handoff', capability: s.capability };
      }
    });
    return {
      ...rest,
      start_node: menuId,
      tables: lists.map(l => l.name),
      nodes: [{ id: menuId, type: 'menu', text: plan.menu_text, options: plan.sections.map((s, i) => ({ label: s.label, next: nodes[i].id })) }, ...nodes],
    };
  }
  return { unchanged: false, lists, build };
}

/** An empty fixed message is allowed in a draft, as in the starters: the merchant writes it before going live. */
const EMPTY_MESSAGE = /^Message node ".*" has no text\.$/;

/**
 * Server check that the plan builds into a flow the existing actions accept:
 * every list passes the data route's column rules, the steps pass the save
 * route's reader, and the whole flow passes the publish validator (except an
 * empty fixed message, which the merchant fills in).
 */
export function acePlanBuilds(plan: AceFlowPlan, businessId: string): boolean {
  try {
    const flowPlan = acePlanToFlowPlan(plan);
    for (const list of flowPlan.lists) readColumns(list.columns);
    const id = '00000000-0000-4000-8000-000000000000';
    // The setup form's default business details (['name']) give the flow its greeting.
    const { definition } = createTemplate({ id, businessId, template: 'blank', name: plan.name, keyword: '', language: 'en', timezone: 'UTC', currency: 'NGN', bindings: ['name'] });
    const draft = readDraft(flowPlan.build(definition), id, businessId);
    return validateDefinition(draft).every(error => EMPTY_MESSAGE.test(error));
  } catch {
    return false;
  }
}
