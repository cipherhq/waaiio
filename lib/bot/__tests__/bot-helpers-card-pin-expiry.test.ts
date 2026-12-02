import { describe, expect, it } from 'vitest';
import { getActiveSession, getActiveSessionForBusiness } from '@/lib/bot/bot-helpers';

/** Records every query: [method, ...args] per call of from(). The look-up finds no unexpired chat. */
function recordingDb() {
  const queries: Array<Array<[string, ...unknown[]]>> = [];
  const db = {
    from: () => {
      const calls: Array<[string, ...unknown[]]> = [];
      queries.push(calls);
      const c: Record<string, unknown> = {};
      for (const k of ['select', 'update', 'eq', 'neq', 'in', 'lt', 'gte', 'order', 'limit']) {
        c[k] = (...args: unknown[]) => { calls.push([k, ...args]); return c; };
      }
      c.single = async () => ({ data: null, error: null });
      c.then = (resolve: (v: unknown) => void) => resolve({ data: null, error: null });
      return c;
    },
  };
  return { db: db as never, queries };
}
const PIN_STEPS = ['save_card_pin', 'verify_card_pin', 'replace_card_pin'];

for (const [name, run] of [
  ['getActiveSession', (db: never) => getActiveSession(db, '2348000')],
  ['getActiveSessionForBusiness', (db: never) => getActiveSessionForBusiness(db, '2348000', 'b1')],
] as const) {
  describe(`${name}: expired chats of the phone`, () => {
    it('closes every expired chat except a card PIN step updated in the last 24 hours', async () => {
      const { db, queries } = recordingDb();
      const before = Date.now();
      expect(await run(db)).toBeNull();
      const updates = queries.filter(calls => calls.some(([k]) => k === 'update'));
      expect(updates).toHaveLength(2);
      const [others, pins] = updates;
      for (const calls of updates) {
        expect(calls).toContainEqual(['update', { is_active: false }]);
        expect(calls).toContainEqual(['eq', 'whatsapp_number', '2348000']);
        expect(calls).toContainEqual(['eq', 'is_active', true]);
        expect(calls.some(([k, col]) => k === 'lt' && col === 'expires_at')).toBe(true);
      }
      // Other chats: any step but a card PIN step.
      expect(others.filter(([k]) => k === 'neq')).toEqual(PIN_STEPS.map(step => ['neq', 'current_step', step]));
      // Card PIN steps: only those last updated over 24 hours ago.
      expect(pins).toContainEqual(['in', 'current_step', PIN_STEPS]);
      const since = pins.find(([k, col]) => k === 'lt' && col === 'updated_at');
      expect(since).toBeTruthy();
      const age = before - Date.parse(since![2] as string);
      expect(age).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000 - 5000);
      expect(age).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 5000);
    });
  });
}
