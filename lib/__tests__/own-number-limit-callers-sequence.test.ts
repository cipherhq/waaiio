/**
 * Own-number S4 part C, AC7 — caller: processEnrollmentStep (lib/bot/automation/sequence-service.ts:130).
 *
 * processEnrollmentStep has no caller in this repository today; it is tested directly. It runs for real on
 * the in-memory database; checkConversationLimit is the REAL guard on the scenario database
 * (helpers/own-number-limit-callers.ts). Over the limit: shared sends nothing and does not advance, own
 * number sends and advances, own number with a failed read sends nothing. The client it passes to the guard
 * is the client it was given.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';
import type { LimitState } from './helpers/own-number-limit-callers';

const m = vi.hoisted(() => ({ scenario: 'shared', seen: [] as unknown[], reads: [] as string[][] }) as LimitState);
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({ conversation_limits: { free: 200, growth: 1000, business: 5000 } }),
}));
vi.mock('@/lib/bot/conversation-guard', async (io) => (await import('./helpers/own-number-limit-callers')).limitGuardMock(io, m));

import type { SupabaseClient } from '@supabase/supabase-js';
import { processEnrollmentStep } from '@/lib/bot/automation/sequence-service';
import { checkConversationLimit } from '@/lib/bot/conversation-guard';
import { OVER_LIMIT_CASES } from './helpers/own-number-limit-callers';

const BIZ = 'biz-seq';
let db: MemoryDb;
const enrollment = () => ({
  id: 'enr-1', sequence_id: 'seq-1', business_id: BIZ, customer_phone: '+2348031111111', current_step: 0,
  next_send_at: new Date().toISOString(), status: 'active' as const, context: { customer_name: 'Ada' },
});

beforeEach(() => {
  vi.clearAllMocks();
  m.seen = []; m.reads = [];
  db = createMemoryDb({
    bot_sequence_steps: [
      { id: 's1', sequence_id: 'seq-1', step_order: 1, delay_minutes: 0, message_type: 'text', message_content: 'Hi {customer_name}', image_url: null, condition: null },
      { id: 's2', sequence_id: 'seq-1', step_order: 2, delay_minutes: 60, message_type: 'text', message_content: 'Again', image_url: null, condition: null },
    ],
    bot_sequence_enrollments: [{ ...enrollment() }],
  });
});

describe('own-number limit through processEnrollmentStep (AC7)', () => {
  it.each(OVER_LIMIT_CASES)('over the limit, %s shop: sends=%s', async (scenario, sends) => {
    m.scenario = scenario;
    const sendMessage = vi.fn(async () => {});
    const client = db as unknown as SupabaseClient;
    await processEnrollmentStep(client, enrollment(), sendMessage);
    const row = db.tables.bot_sequence_enrollments[0];
    if (sends) {
      expect(sendMessage).toHaveBeenCalledWith('2348031111111', 'Hi Ada');
      expect(row.current_step).toBe(1);
    } else {
      expect(sendMessage).not.toHaveBeenCalled();
      expect(row.current_step).toBe(0);
    }
    expect(m.reads[0]).toContain('svc_own_number_in_use');
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledTimes(1);
    expect(m.seen[0]).toBe(client);
  });
});
