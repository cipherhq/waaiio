/**
 * Flow-editor branch rules: evaluateBranchConditions must read the shape the
 * editor saves ({ field, operator, value, targetStepId }) as well as the older
 * nested shape, skip malformed rules, and only return a valid target.
 */
import { describe, it, expect } from 'vitest';
import { evaluateBranchConditions } from '@/lib/bot/step-overrides';

const editor = (field: string, operator: string, value: unknown, targetStepId = 'target') =>
  ({ field, operator, value, targetStepId });
const legacy = (field: string, op: string, value: unknown, next_step = 'target') =>
  ({ condition: { field, op, value }, next_step });

describe('evaluateBranchConditions: both saved shapes, every operator', () => {
  const cases: Array<[string, unknown, unknown, boolean]> = [
    ['eq', 'vip', 'vip', true], ['eq', 'vip', 'regular', false], ['eq', 3, '3', true],
    ['neq', 'vip', 'regular', true], ['neq', 'vip', 'vip', false],
    ['gt', 5, '3', true], ['gt', 3, '3', false],
    ['gte', 3, '3', true], ['gte', 2, '3', false],
    ['lt', 2, '3', true], ['lt', 3, '3', false],
    ['lte', 3, '3', true], ['lte', 4, '3', false],
    ['contains', 'Gluten Free please', 'gluten', true], ['contains', 'none', 'gluten', false],
    ['not_contains', 'none', 'gluten', true], ['not_contains', 'gluten', 'GLUTEN', false],
  ];
  for (const [op, actual, value, expected] of cases) {
    it(`editor shape: ${op} ${JSON.stringify(actual)} vs ${JSON.stringify(value)} → ${expected}`, () => {
      expect(evaluateBranchConditions([editor('f', op, value)], { f: actual })).toBe(expected ? 'target' : null);
    });
    it(`legacy shape: ${op} ${JSON.stringify(actual)} vs ${JSON.stringify(value)} → ${expected}`, () => {
      expect(evaluateBranchConditions([legacy('f', op, value)], { f: actual })).toBe(expected ? 'target' : null);
    });
  }

  it('returns the first matching rule, mixing shapes', () => {
    const rules = [editor('f', 'eq', 'no', 'a'), legacy('f', 'eq', 'yes', 'b'), editor('f', 'eq', 'yes', 'c')];
    expect(evaluateBranchConditions(rules, { f: 'yes' })).toBe('b');
  });
});

describe('evaluateBranchConditions: malformed and incomplete rules never throw', () => {
  const malformed: unknown[] = [
    null, undefined, 42, 'eq', [], {},
    { condition: null, next_step: 'target' },
    { condition: 'x', next_step: 'target' },
    { field: 'f', value: 'yes', targetStepId: 'target' }, // no operator
    { field: 'f', operator: 'regex', value: 'yes', targetStepId: 'target' }, // unknown operator
    { field: 123, operator: 'eq', value: 'yes', targetStepId: 'target' },
    { field: 'f', operator: 'eq', value: 'yes', targetStepId: 7 },
    { condition: { field: 'f', op: 'eq', value: 'yes' } }, // no next_step
  ];
  for (const rule of malformed) {
    it(`skips ${JSON.stringify(rule) ?? String(rule)}`, () => {
      expect(() => evaluateBranchConditions([rule], { f: 'yes' })).not.toThrow();
      expect(evaluateBranchConditions([rule], { f: 'yes' })).toBeNull();
    });
  }

  it('a malformed rule does not stop a later valid rule', () => {
    expect(evaluateBranchConditions([null, { foo: 1 }, editor('f', 'eq', 'yes')], { f: 'yes' })).toBe('target');
  });

  it('ignores an empty or blank field or target (the editor default row)', () => {
    expect(evaluateBranchConditions([editor('', 'eq', '')], { '': '' })).toBeNull();
    expect(evaluateBranchConditions([editor('  ', 'eq', 'yes')], { '  ': 'yes' })).toBeNull();
    expect(evaluateBranchConditions([editor('f', 'eq', 'yes', '')], { f: 'yes' })).toBeNull();
    expect(evaluateBranchConditions([legacy('f', 'eq', 'yes', '  ')], { f: 'yes' })).toBeNull();
  });

  it('a non-array conditions value returns null', () => {
    expect(evaluateBranchConditions(null, { f: 'yes' })).toBeNull();
    expect(evaluateBranchConditions({ field: 'f' }, { f: 'yes' })).toBeNull();
    expect(evaluateBranchConditions('[]', { f: 'yes' })).toBeNull();
  });
});

describe('evaluateBranchConditions: session values and target checks', () => {
  it('skips a rule whose session field is missing or null', () => {
    expect(evaluateBranchConditions([editor('f', 'neq', 'yes')], {})).toBeNull();
    expect(evaluateBranchConditions([editor('f', 'neq', 'yes')], { f: null })).toBeNull();
    expect(evaluateBranchConditions([editor('f', 'not_contains', 'x')], { f: undefined })).toBeNull();
  });

  it('does not throw on null or missing session data', () => {
    expect(evaluateBranchConditions([editor('f', 'eq', 'yes')], null as never)).toBeNull();
    expect(evaluateBranchConditions([editor('f', 'eq', 'yes')], undefined as never)).toBeNull();
  });

  it('skips an unknown target and moves on to the next matching rule', () => {
    const valid = (id: string) => id === 'real_step';
    expect(evaluateBranchConditions([editor('f', 'eq', 'yes', 'ghost_step')], { f: 'yes' }, valid)).toBeNull();
    expect(evaluateBranchConditions(
      [editor('f', 'eq', 'yes', 'ghost_step'), legacy('f', 'eq', 'yes', 'real_step')], { f: 'yes' }, valid,
    )).toBe('real_step');
  });
});
