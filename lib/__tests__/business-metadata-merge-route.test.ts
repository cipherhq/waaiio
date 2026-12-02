/**
 * businesses.metadata saves change only their own keys (reviewer-b finding on PR #1198).
 *
 * Handler-level tests: the real POST /api/business/metadata handler, the real
 * authenticateRequest ownership check, the real mergeBusinessMetadata
 * compare-and-swap, and the real queue toggle-pause handler. Stubbed: the
 * Supabase session lookup and the service client (an in-memory businesses
 * table whose updated_at moves on every update, like the
 * update_businesses_updated_at trigger).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const BIZ = '33333333-3333-4333-8333-333333333333';

type Row = { id: string; owner_id: string; name: string; metadata: Record<string, unknown> | null; updated_at: string };

const { state } = vi.hoisted(() => ({
  state: {
    userId: null as string | null,
    rows: [] as Row[],
    clock: 0,
    updates: 0,
    /** Runs after each metadata read of the merge, before its write: a concurrent writer. */
    afterRead: null as null | ((row: Row) => void),
  },
}));

function tick() { state.clock += 1; return `2026-11-29T10:00:${String(state.clock).padStart(2, '0')}.000000+00:00`; }

function makeService() {
  return {
    from(table: string) {
      if (table !== 'businesses') throw new Error(`unexpected table ${table}`);
      const filters: Record<string, unknown> = {};
      let selected = '';
      let patch: Record<string, unknown> | null = null;
      const matches = () => state.rows.filter(r => Object.entries(filters).every(([k, v]) => (r as Record<string, unknown>)[k] === v));
      const chain: any = {
        select(cols: string) {
          selected = cols;
          if (patch) {
            const hit = matches();
            for (const r of hit) { Object.assign(r, structuredClone(patch)); r.updated_at = tick(); state.updates += 1; }
            return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null });
          }
          return chain;
        },
        update(values: Record<string, unknown>) { patch = values; return chain; },
        eq(col: string, val: unknown) { filters[col] = val; return chain; },
        maybeSingle() {
          const row = matches()[0];
          const data = row ? structuredClone(row) : null;
          if (row && selected.includes('updated_at') && state.afterRead) {
            const hook = state.afterRead; state.afterRead = null; hook(row);
          }
          return Promise.resolve({ data, error: null });
        },
      };
      chain.single = chain.maybeSingle;
      return chain;
    },
  };
}

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => makeService() }));
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({
    auth: { getUser: async () => ({ data: { user: state.userId ? { id: state.userId, email: 'owner@example.test' } : null } }) },
  }),
}));

import { POST } from '@/app/api/business/metadata/route';
import { POST as togglePause } from '@/app/api/queue/toggle-pause/route';

function req(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest('https://app.example.test/api/business/metadata', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://app.example.test', 'x-forwarded-for': `10.0.0.${state.clock % 250}`, ...headers },
    body: JSON.stringify(body),
  });
}

const stored = () => state.rows[0].metadata as Record<string, unknown>;

beforeEach(() => {
  state.userId = OWNER;
  state.clock = 0;
  state.updates = 0;
  state.afterRead = null;
  state.rows = [{
    id: BIZ, owner_id: OWNER, name: 'Citadel', updated_at: tick(),
    metadata: {
      notification_preferences: { new_order: { whatsapp: true, email: true } },
      onboarding_checklist: { skipped: { address: '2026-11-28T09:00:00Z' } },
      time_format: '12hr',
      customer_daily_reply_limit: 50,
    },
  }];
});

describe('POST /api/business/metadata', () => {
  it('sets only the given keys and keeps every other key', async () => {
    const res = await POST(req({ business_id: BIZ, set: { time_format: '24hr' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ saved: true });
    expect(stored()).toEqual({
      notification_preferences: { new_order: { whatsapp: true, email: true } },
      onboarding_checklist: { skipped: { address: '2026-11-28T09:00:00Z' } },
      time_format: '24hr',
      customer_daily_reply_limit: 50,
    });
  });

  it('removes only the keys in unset', async () => {
    const res = await POST(req({ business_id: BIZ, unset: ['customer_daily_reply_limit'] }));
    expect(res.status).toBe(200);
    expect(stored()).not.toHaveProperty('customer_daily_reply_limit');
    expect(stored().onboarding_checklist).toEqual({ skipped: { address: '2026-11-28T09:00:00Z' } });
    expect(stored().time_format).toBe('12hr');
  });

  it('keeps a write that landed after the page loaded (concurrent write is merged, not overwritten)', async () => {
    // Another device turns a WhatsApp alert off and skips a checklist item between this save's read and write.
    state.afterRead = (row) => {
      row.metadata = {
        ...row.metadata,
        notification_preferences: { new_order: { whatsapp: false, email: true } },
        onboarding_checklist: { skipped: { address: '2026-11-28T09:00:00Z', plan: '2026-11-29T10:00:00Z' } },
      };
      row.updated_at = tick();
    };
    const res = await POST(req({ business_id: BIZ, set: { time_format: '24hr' } }));
    expect(res.status).toBe(200);
    expect(stored()).toEqual({
      notification_preferences: { new_order: { whatsapp: false, email: true } },
      onboarding_checklist: { skipped: { address: '2026-11-28T09:00:00Z', plan: '2026-11-29T10:00:00Z' } },
      time_format: '24hr',
      customer_daily_reply_limit: 50,
    });
    expect(state.updates).toBe(1);
  });

  it('fails without writing when every attempt conflicts', async () => {
    const bump = (row: Row) => { row.updated_at = tick(); state.afterRead = bump; };
    state.afterRead = bump;
    const before = structuredClone(stored());
    const res = await POST(req({ business_id: BIZ, set: { time_format: '24hr' } }));
    expect(res.status).toBe(503);
    expect(state.updates).toBe(0);
    expect(stored()).toEqual(before);
  });

  it('rejects a business the user does not own (403) and writes nothing', async () => {
    state.userId = OTHER;
    const res = await POST(req({ business_id: BIZ, set: { time_format: '24hr' } }));
    expect(res.status).toBe(403);
    expect(state.updates).toBe(0);
    expect(stored().time_format).toBe('12hr');
  });

  it('rejects a signed-out request (401)', async () => {
    state.userId = null;
    const res = await POST(req({ business_id: BIZ, set: { time_format: '24hr' } }));
    expect(res.status).toBe(401);
    expect(state.updates).toBe(0);
  });

  it.each([
    ['a server-managed key', { set: { onboarding_checklist: {} } }],
    ['an unknown key in unset', { unset: ['onboarding_checklist'] }],
    ['an array instead of an object', { set: ['time_format'] }],
    ['an empty patch', {}],
    ['the same key set and unset', { set: { time_format: '24hr' }, unset: ['time_format'] }],
    ['a non-string in unset', { unset: [1] }],
  ])('rejects %s (400) and writes nothing', async (_label, patch) => {
    const res = await POST(req({ business_id: BIZ, ...patch }));
    expect(res.status).toBe(400);
    expect(state.updates).toBe(0);
  });

  it('rejects a cross-origin request (403)', async () => {
    const res = await POST(req({ business_id: BIZ, set: { time_format: '24hr' } }, { origin: 'https://evil.example.test' }));
    expect(res.status).toBe(403);
    expect(state.updates).toBe(0);
  });

  it('rejects a missing or malformed business id (400)', async () => {
    const res = await POST(req({ business_id: 'not-a-uuid', set: { time_format: '24hr' } }));
    expect(res.status).toBe(400);
    expect(state.updates).toBe(0);
  });
});

describe('POST /api/queue/toggle-pause', () => {
  function toggleReq() {
    return new NextRequest('https://app.example.test/api/queue/toggle-pause', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ businessId: BIZ }),
    });
  }

  it('changes only queue_paused and keeps a concurrent write', async () => {
    state.afterRead = (row) => {
      row.metadata = { ...row.metadata, notification_preferences: { new_order: { whatsapp: false, email: true } } };
      row.updated_at = tick();
    };
    const res = await togglePause(toggleReq());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, paused: true });
    expect(stored()).toEqual({
      notification_preferences: { new_order: { whatsapp: false, email: true } },
      onboarding_checklist: { skipped: { address: '2026-11-28T09:00:00Z' } },
      time_format: '12hr',
      customer_daily_reply_limit: 50,
      queue_paused: true,
    });
  });

  it('rejects a business the user does not own (403)', async () => {
    state.userId = OTHER;
    const res = await togglePause(toggleReq());
    expect(res.status).toBe(403);
    expect(state.updates).toBe(0);
  });
});
