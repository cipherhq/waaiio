import { describe, expect, it } from 'vitest';
import { excessiveMessageChains, readDraft } from './definition';

const draft = (id: string) => ({ name: 'Test', greeting: '', fallback_message: '', nodes: [{ id, type: 'message', text: 'Hello', next: null }] });

describe('builder runtime identifier boundaries', () => {
  it('accepts the database maximum of 80 characters', () => {
    expect(readDraft(draft('a'.repeat(80)), 'flow', 'business').nodes[0].id).toHaveLength(80);
  });
  it('rejects identifiers too long for runtime sessions and logs', () => {
    expect(() => readDraft(draft('a'.repeat(81)), 'flow', 'business')).toThrow('invalid_definition');
  });
  it.each(['start', 'message', 'menu', 'lookup'])('rejects oversized %s references', kind => {
    const value: any = draft('a');
    const target = 'b'.repeat(81);
    if (kind === 'start') value.start_node = target;
    if (kind === 'message') value.nodes[0].next = target;
    if (kind === 'menu') value.nodes = [{ id: 'a', type: 'menu', text: 'Choose', options: [{ label: 'Go', next: target }] }];
    if (kind === 'lookup') value.nodes = [{ id: 'a', type: 'lookup', table: 'items', search_fields: ['name'], reply: 'Found', no_match: 'Missing', next: target }];
    expect(() => readDraft(value, 'flow', 'business')).toThrow('invalid_definition');
  });
});


describe('canvas editor_layout parsing (#1566 S1)', () => {
  const base = () => ({ name: 'Test', greeting: '', fallback_message: '', nodes: [
    { id: 'a', type: 'message', text: 'Hello', next: null },
    { id: 'b', type: 'message', text: 'Bye', next: null },
  ] });
  it('keeps the position of a step named __proto__ as an ordinary saved key (Graphify P2 on #1797)', () => {
    const value = JSON.parse('{"name":"Test","greeting":"","fallback_message":"","nodes":[{"id":"__proto__","type":"message","text":"Hi","next":null}],"editor_layout":{"version":1,"positions":{"__proto__":{"x":5,"y":6}}}}');
    const positions = readDraft(value, 'flow', 'business').editor_layout!.positions;
    expect(Object.hasOwn(positions, '__proto__')).toBe(true);
    expect(JSON.parse(JSON.stringify(positions))).toEqual(JSON.parse('{"__proto__":{"x":5,"y":6}}'));
  });
  it('preserves a valid layout unchanged and leaves a draft without the key untouched', () => {
    const layout = { version: 1, positions: { a: { x: 10, y: 20 }, b: { x: 384, y: 20 } } };
    expect(readDraft({ ...base(), editor_layout: layout }, 'flow', 'business').editor_layout).toEqual(layout);
    expect(readDraft(base(), 'flow', 'business').editor_layout).toBeUndefined();
  });
  it('prunes a position whose step no longer exists, keeping the rest', () => {
    const value = { ...base(), editor_layout: { version: 1, positions: { a: { x: 1, y: 2 }, deleted: { x: 9, y: 9 } } } };
    expect(readDraft(value, 'flow', 'business').editor_layout).toEqual({ version: 1, positions: { a: { x: 1, y: 2 } } });
  });
  it.each([
    ['wrong version', { version: 2, positions: {} }],
    ['non-object metadata', [1]],
    ['non-object positions', { version: 1, positions: [1] }],
    ['non-object entry', { version: 1, positions: { a: 5 } }],
    ['non-finite x', { version: 1, positions: { a: { x: Infinity, y: 0 } } }],
    ['NaN y', { version: 1, positions: { a: { x: 0, y: NaN } } }],
    ['string coordinate', { version: 1, positions: { a: { x: '0', y: 0 } } }],
  ])('rejects %s with invalid_layout_metadata', (_name, editor_layout) => {
    expect(() => readDraft({ ...base(), editor_layout }, 'flow', 'business')).toThrow('invalid_layout_metadata');
  });
});

describe('existing engine message hop limit', () => {
  it.each([
    [9, 'menu', false], [10, 'menu', true],
    [9, 'lookup', false], [10, 'lookup', true],
    [10, 'end', false], [11, 'end', true],
  ] as const)('%s messages followed by %s: excessive=%s', (count, exit, excessive) => {
    const nodes: any[] = Array.from({ length: count }, (_, i) => ({
      id: `m${i}`, type: 'message', text: 'Hello', next: i + 1 < count ? `m${i + 1}` : exit === 'end' ? null : exit,
    }));
    if (exit === 'menu') nodes.push({ id: exit, type: 'menu', text: 'Choose', options: [] });
    if (exit === 'lookup') nodes.push({ id: exit, type: 'lookup', table: 'items', search_fields: ['name'], reply: 'Found', no_match: 'Missing' });
    const definition = readDraft({ ...draft('a'), nodes }, 'flow', 'business');
    expect(excessiveMessageChains(definition).length > 0).toBe(excessive);
  });
});
