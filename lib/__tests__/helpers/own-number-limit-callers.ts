/**
 * Own-number S4 part C, AC7: a conversation-guard module mock for caller tests. checkConversationLimit records
 * the client the caller passed, then runs the REAL guard against the scenario database
 * (own-number-limit-db.ts), so the caller sees the real answer for a shop far over its limit.
 * Everything else in the module stays real.
 *
 *   vi.mock('@/lib/bot/conversation-guard', async (io) =>
 *     (await import('./helpers/own-number-limit-callers')).limitGuardMock(io, lim));
 */
import { vi } from 'vitest';
import { scenarioDb, type LimitScenario } from './own-number-limit-db';

export interface LimitState { scenario: LimitScenario; seen: unknown[]; reads: string[][] }

export function limitState(): LimitState {
  return { scenario: 'shared', seen: [], reads: [] };
}

export async function limitGuardMock(importOriginal: <T>() => Promise<T>, state: LimitState) {
  const real = await importOriginal<typeof import('@/lib/bot/conversation-guard')>();
  return {
    ...real,
    checkConversationLimit: vi.fn(async (client: unknown, id: string, tier?: string) => {
      state.seen.push(client);
      const { client: db, reads } = scenarioDb(id, state.scenario);
      state.reads.push(reads);
      return real.checkConversationLimit(db, id, tier);
    }),
  };
}

/** The three over-limit scenarios and whether the caller must go on to send. */
export const OVER_LIMIT_CASES = [
  ['shared', false],
  ['own', true],
  ['own_read_fails', false],
] as const;
