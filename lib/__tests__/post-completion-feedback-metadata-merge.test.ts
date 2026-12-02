/**
 * The Reviews (feedback) step that runs after a booking completes must MERGE its
 * marker into bookings.metadata, never replace it. Replacing erased pre-booking
 * answers (custom_answers), a table booking's duration_minutes, the price/promo
 * record (scheduling_authority_604) and the table offer (table_offer).
 *
 * Runs the real handlePostCompletion against a stateful fake bookings table whose
 * updated_at moves on every update, like the update_bookings_updated_at trigger.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockGetCaps = vi.fn();
const mockDriveInternalEffect = vi.fn(async (_sb: unknown, _pid: string, _key: string, _token: string, fn: () => Promise<void>) => {
  try { await fn(); return { ok: true }; } catch (e) { return { ok: false, error: String(e) }; }
});

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), withContext: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })) },
}));
vi.mock('@/lib/errors', () => ({ safeLogErrorContext: () => ({}) }));
vi.mock('@/lib/capabilities/service', () => ({ getEnabledCapabilities: (...a: unknown[]) => mockGetCaps(...a) }));
vi.mock('@/lib/pdf/receipt-generator', () => ({ generateReceiptPdf: vi.fn() }));
vi.mock('@/lib/bot/automation/sequence-service', () => ({ triggerSequences: vi.fn() }));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn() }));
vi.mock('@/lib/bot/customer-intelligence', () => ({ calculateLtvTier: vi.fn(() => 'new') }));
vi.mock('@/lib/payments/terminal-effects', () => ({
  driveInternalEffect: (...a: Parameters<typeof mockDriveInternalEffect>) => mockDriveInternalEffect(...a),
  driveExternalEffect: vi.fn(async () => ({ ok: true })),
  skipOptionalEffect: vi.fn(async () => ({ ok: true })),
}));
vi.mock('@/lib/constants', () => ({ PRICING_TIERS: { free: { whitelabel: false }, growth: { whitelabel: false } } }));

type Row = { id: string; metadata: Record<string, unknown> | null; updated_at: string };

/** Generic no-op chain for tables this test does not inspect. */
function chain(data: unknown = null): any {
  const c: any = {};
  for (const m of ['select', 'eq', 'neq', 'not', 'is', 'in', 'order', 'limit', 'update', 'insert', 'upsert', 'or']) c[m] = vi.fn(() => c);
  c.single = vi.fn().mockResolvedValue({ data, error: null });
  c.maybeSingle = vi.fn().mockResolvedValue({ data, error: null });
  c.then = (resolve: any) => resolve({ data: data == null ? [] : [data], error: null });
  return c;
}

function makeDb(rows: Row[], opts: { beforeFirstUpdate?: (rows: Row[]) => void } = {}) {
  let clock = 0;
  const tick = () => `2026-11-28T10:00:00.${String(++clock).padStart(6, '0')}+00:00`;
  const ordersUpdates: unknown[] = [];
  let updateCalls = 0;
  let hookFired = false;

  /** Simulates another writer committing a change (moves updated_at, like the trigger). */
  const externalWrite = (id: string, patch: Record<string, unknown>) => {
    const r = rows.find(x => x.id === id)!;
    r.metadata = { ...(r.metadata ?? {}), ...patch };
    r.updated_at = tick();
  };

  const bookings = () => {
    const filters: Array<[string, unknown]> = [];
    let patch: Record<string, unknown> | null = null;
    const match = () => rows.filter(r => filters.every(([k, v]) => (r as any)[k] === v));
    const q: any = {
      select: vi.fn(() => q),
      eq: vi.fn((k: string, v: unknown) => { filters.push([k, v]); return q; }),
      update: vi.fn((p: Record<string, unknown>) => { patch = p; return q; }),
      maybeSingle: vi.fn(async () => {
        const m = match();
        return { data: m[0] ? { metadata: m[0].metadata, updated_at: m[0].updated_at } : null, error: null };
      }),
      then: (resolve: any) => {
        if (!patch) return resolve({ data: match(), error: null });
        updateCalls++;
        if (!hookFired && opts.beforeFirstUpdate) { hookFired = true; opts.beforeFirstUpdate(rows); }
        const m = match();
        for (const r of m) { Object.assign(r, patch); r.updated_at = tick(); }
        return resolve({ data: m.map(r => ({ id: r.id })), error: null });
      },
    };
    return q;
  };

  const supabase = {
    from: vi.fn((table: string) => {
      if (table === 'bookings') return bookings();
      if (table === 'businesses') return chain({ name: 'Biz', country_code: 'NG', subscription_tier: 'growth', metadata: {}, logo_url: null });
      if (table === 'orders') {
        const c = chain(null);
        c.update = vi.fn((p: unknown) => { ordersUpdates.push(p); return c; });
        return c;
      }
      return chain(null);
    }),
    rpc: vi.fn(async () => ({ data: { applied: false }, error: null })),
    storage: { from: vi.fn(() => ({ upload: vi.fn(), createSignedUrl: vi.fn() })) },
  } as any;

  return { supabase, rows, externalWrite, ordersUpdates, updateCalls: () => updateCalls };
}

const SAVED_META = {
  custom_answers: { q1: 'Peanut allergy', q2: 'Window seat' },
  duration_minutes: 120,
  scheduling_authority_604: { request: { expected_terms: { source: 'bot' } } },
  table_offer: { package_id: 'pkg-1', minimum_spend: 50000 },
};

function baseParams(supabase: unknown, extra: Record<string, unknown> = {}) {
  return {
    supabase: supabase as any,
    businessId: 'biz-1',
    customerPhone: '+2348000000000',
    customerName: 'Ada',
    serviceType: 'booking',
    referenceId: 'bk-1',
    referenceCode: 'BW-1234',
    skipAutomation: true,
    ...extra,
  };
}

describe('post-completion Reviews marker merges into bookings.metadata', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCaps.mockResolvedValue(['feedback']);
  });

  it('keeps pre-booking answers, table duration, price record and table offer (bot / status path)', async () => {
    const db = makeDb([{ id: 'bk-1', metadata: structuredClone(SAVED_META), updated_at: '2026-11-28T09:00:00.000000+00:00' }]);
    const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
    await handlePostCompletion(baseParams(db.supabase));

    const meta = db.rows[0].metadata!;
    expect(meta.custom_answers).toEqual(SAVED_META.custom_answers);
    expect(meta.duration_minutes).toBe(120);
    expect(meta.scheduling_authority_604).toEqual(SAVED_META.scheduling_authority_604);
    expect(meta.table_offer).toEqual(SAVED_META.table_offer);
    // Regression: the Reviews marker itself is still written.
    expect(meta.feedback_requested).toBe(false);
    expect(typeof meta.completed_at).toBe('string');
    expect(Number.isNaN(Date.parse(meta.completed_at as string))).toBe(false);
  });

  it('keeps the saved details on the paid-booking path (feedback_marker internal effect)', async () => {
    const db = makeDb([{ id: 'bk-1', metadata: structuredClone(SAVED_META), updated_at: '2026-11-28T09:00:00.000000+00:00' }]);
    const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
    await handlePostCompletion(baseParams(db.supabase, { paymentId: 'pay-1', claimToken: 'claim-1' }));

    const keys = mockDriveInternalEffect.mock.calls.map(c => c[2]);
    expect(keys).toContain('feedback_marker');
    const feedbackCall = mockDriveInternalEffect.mock.results[keys.indexOf('feedback_marker')];
    await expect(feedbackCall.value).resolves.toEqual({ ok: true });

    const meta = db.rows[0].metadata!;
    expect(meta.custom_answers).toEqual(SAVED_META.custom_answers);
    expect(meta.duration_minutes).toBe(120);
    expect(meta.feedback_requested).toBe(false);
    expect(typeof meta.completed_at).toBe('string');
  });

  it('does not lose a write that lands between the read and the update', async () => {
    const db = makeDb(
      [{ id: 'bk-1', metadata: structuredClone(SAVED_META), updated_at: '2026-11-28T09:00:00.000000+00:00' }],
      { beforeFirstUpdate: () => db.externalWrite('bk-1', { concurrent_key: 'kept' }) },
    );
    const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
    await handlePostCompletion(baseParams(db.supabase));

    const meta = db.rows[0].metadata!;
    expect(meta.concurrent_key).toBe('kept');
    expect(meta.custom_answers).toEqual(SAVED_META.custom_answers);
    expect(meta.feedback_requested).toBe(false);
    expect(db.updateCalls()).toBe(2); // first attempt rejected by the updated_at guard, second lands
  });

  it('still writes the Reviews marker when the booking has no saved details', async () => {
    const db = makeDb([{ id: 'bk-1', metadata: null, updated_at: '2026-11-28T09:00:00.000000+00:00' }]);
    const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
    await handlePostCompletion(baseParams(db.supabase));

    expect(db.rows[0].metadata).toEqual({ feedback_requested: false, completed_at: expect.any(String) });
  });

  it('leaves bookings.metadata untouched when Reviews is off', async () => {
    mockGetCaps.mockResolvedValue([]);
    const db = makeDb([{ id: 'bk-1', metadata: structuredClone(SAVED_META), updated_at: '2026-11-28T09:00:00.000000+00:00' }]);
    const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
    await handlePostCompletion(baseParams(db.supabase));

    expect(db.rows[0].metadata).toEqual(SAVED_META);
    expect(db.updateCalls()).toBe(0);
  });

  it('does nothing to bookings when the reference is not a booking row (queue entry id)', async () => {
    const db = makeDb([{ id: 'bk-1', metadata: structuredClone(SAVED_META), updated_at: '2026-11-28T09:00:00.000000+00:00' }]);
    const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
    await handlePostCompletion(baseParams(db.supabase, { serviceType: 'queue', referenceId: 'queue-entry-9' }));

    expect(db.rows[0].metadata).toEqual(SAVED_META);
    expect(db.updateCalls()).toBe(0);
  });

  it('leaves the order path unchanged (same single update to orders)', async () => {
    const db = makeDb([]);
    const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
    await handlePostCompletion(baseParams(db.supabase, { serviceType: 'order', referenceId: 'ord-1' }));

    expect(db.ordersUpdates).toEqual([{ metadata: { feedback_requested: false, completed_at: expect.any(String) } }]);
  });
});
