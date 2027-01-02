import { describe, expect, it } from 'vitest';
import { computeLayout, cardHeight, CARD_WIDTH, CARD_HEIGHT } from './layout';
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

describe('default layout leaves room for tall menu cards (Codex P2 on #1797)', () => {
  const menu = (id: string) => ({ id, type: 'menu' as const, text: 'Pick', options: Array.from({ length: 10 }, (_, i) => ({ label: `Button ${i + 1}`, next: '' })) });
  const noOverlap = (draft: EditableFlow, positions: Record<string, { x: number; y: number }>) => {
    const heightOf = (id: string) => cardHeight(draft.nodes.find(node => node.id === id));
    const ids = Object.keys(positions);
    for (const a of ids) for (const b of ids) {
      if (a >= b) continue;
      const [p, q] = [positions[a], positions[b]];
      const apart = Math.abs(p.x - q.x) >= CARD_WIDTH || p.y + heightOf(a) <= q.y || q.y + heightOf(b) <= p.y;
      expect(apart, `${a} and ${b} overlap`).toBe(true);
    }
  };
  it('a 10-button menu card is far taller than a plain card', () => {
    expect(cardHeight(menu('m'))).toBeGreaterThan(CARD_HEIGHT + 200);
    expect(cardHeight({ id: 'x', type: 'message', text: 'Hi', next: null })).toBe(CARD_HEIGHT);
  });
  it('starts each row below the tallest menu of the row above', () => {
    const draft = flow({ start_node: 'm1', nodes: [menu('m1'), menu('m2'), menu('m3'), menu('m4')] });
    const positions = computeLayout(draft);
    const rowOne = Math.min(...['m1', 'm2', 'm3', 'm4'].map(id => positions[id].y));
    const secondRow = Object.values(positions).filter(position => position.y > rowOne);
    expect(secondRow).toHaveLength(1);
    expect(secondRow[0].y).toBeGreaterThanOrEqual(rowOne + cardHeight(menu('m1')));
    noOverlap(draft, positions);
  });
  it('places default cards clear of a stored menu card\'s full height', () => {
    const steps = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, type: 'message' as const, text: `Step ${i}`, next: null }));
    const draft = flow({ start_node: 's0', nodes: [...steps, menu('m')], editor_layout: { version: 1, positions: { m: { x: 0, y: CARD_HEIGHT + 72 } } } });
    const positions = computeLayout(draft);
    expect(positions.m).toEqual({ x: 0, y: CARD_HEIGHT + 72 });
    noOverlap(draft, positions);
  });
});

describe('step ids that are object property names (Graphify P2 on #1797)', () => {
  it('gives steps named constructor and __proto__ their own positions, and keeps stored ones', () => {
    const nodes = ['constructor', '__proto__', 'toString'].map(id => ({ id, type: 'message' as const, text: id, next: null }));
    const positions = computeLayout(flow({ start_node: 'constructor', nodes }));
    for (const id of ['constructor', '__proto__', 'toString']) {
      expect(Object.hasOwn(positions, id), id).toBe(true);
      expect(positions[id]).toEqual({ x: expect.any(Number), y: expect.any(Number) });
    }
    const stored = JSON.parse('{"version":1,"positions":{"__proto__":{"x":11,"y":22}}}');
    const withStored = computeLayout(flow({ start_node: 'constructor', nodes, editor_layout: stored }));
    expect(withStored.__proto__).toEqual({ x: 11, y: 22 });
    expect(Object.hasOwn(withStored, '__proto__')).toBe(true);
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
