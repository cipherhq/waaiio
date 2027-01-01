import { describe, expect, it } from 'vitest';
import { computeLayout, CARD_WIDTH, CARD_HEIGHT } from './layout';
import type { EditableFlow } from './order';

// Per-node default placement (#1566 F10): deterministic, derived from the
// existing order metadata, never overlapping stored cards, never mutating.

const flow = (extra: Partial<EditableFlow> = {}): EditableFlow => ({
  id: 'flow', tenant_id: 'business', status: 'draft', name: 'Test', greeting: 'Hi', fallback_message: 'Sorry',
  entry_keyword: 'GO', language: 'en', timezone: 'UTC', currency: 'NGN', tables: [], start_node: 'a',
  nodes: [
    { id: 'a', type: 'message', text: 'One', next: 'b' },
    { id: 'b', type: 'message', text: 'Two', next: null },
    { id: 'c', type: 'menu', text: 'Pick', options: [{ label: 'Go', next: 'a' }] },
  ],
  ...extra,
} as EditableFlow);

describe('computeLayout', () => {
  it('is deterministic and covers every node for a legacy flow with no stored layout', () => {
    const first = computeLayout(flow());
    const second = computeLayout(flow());
    expect(first).toEqual(second);
    expect(Object.keys(first).sort()).toEqual(['a', 'b', 'c']);
  });
  it('keeps stored positions untouched and places only the missing nodes, without overlap', () => {
    const stored = { a: { x: 0, y: CARD_HEIGHT + 72 } }; // exactly where the default grid would start
    const positions = computeLayout(flow({ editor_layout: { version: 1, positions: stored } }));
    expect(positions.a).toEqual(stored.a);
    for (const id of ['b', 'c']) {
      const position = positions[id];
      // No placed card may sit on the stored one or on each other.
      for (const [otherId, other] of Object.entries(positions)) {
        if (otherId === id) continue;
        const apart = Math.abs(other.x - position.x) >= CARD_WIDTH || Math.abs(other.y - position.y) >= CARD_HEIGHT;
        expect(apart).toBe(true);
      }
    }
  });
  it('drops a stored position for a node that no longer exists and never mutates the draft', () => {
    const draft = flow({ editor_layout: { version: 1, positions: { gone: { x: 5, y: 5 }, a: { x: 700, y: 700 } } } });
    const before = structuredClone(draft);
    const positions = computeLayout(draft);
    expect(positions.gone).toBeUndefined();
    expect(positions.a).toEqual({ x: 700, y: 700 });
    expect(draft).toEqual(before);
  });
});

describe('rebuilds regenerate canvas positions (#1566 S7)', () => {
  const layout = { version: 1 as const, positions: { a: { x: 500, y: 500 } } };
  it('a template rebuild drops the stored layout, like editor_order', async () => {
    const { planFlow, abilitiesFor, customAbility } = await import('./abilities');
    const plan = planFlow('blank', [abilitiesFor('blank').find(item => item.key === 'artists')!, customAbility('custom_1', 'Artists', 'list')]);
    const built = plan.build(flow({ editor_layout: layout }));
    expect(built.editor_layout).toBeUndefined();
  });
  it('an Ace plan rebuild drops the stored layout, like editor_order', async () => {
    const { acePlanToFlowPlan } = await import('./ace-plan');
    const plan = acePlanToFlowPlan({ name: 'Retreat', menu_text: 'Pick one', sections: [{ kind: 'message', label: 'Info', text: 'Hello' }] });
    const built = plan.build(flow({ editor_layout: layout }));
    expect(built.editor_layout).toBeUndefined();
    expect(built.editor_order).toBeUndefined();
  });
});
