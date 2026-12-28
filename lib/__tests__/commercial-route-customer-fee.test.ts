/**
 * POST /api/admin/platform-settings/commercial — the `customer_fee` key (F6, F54, S27).
 *
 * Proves, on the real route handler with the admin session, step-up and database mocked:
 *  - THE SIGNER RULE (Owner decision 2026-12-25): a new or changed reading is refused unless it names
 *    the admin saving it (from the verified session, never the request) and is dated today (UTC);
 *    nothing is spent or saved when it is refused.
 *  - an unchanged reading keeps its signature, so another admin can close a country.
 *  - the shared validator refuses a malformed value before the step-up code is spent.
 *  - every change needs a reason (F6).
 *  - the save is pinned to the version the check was made on, and a stale expectedVersionId is 409.
 *  - the database's own refusal text ("customer_fee: ...") reaches the admin as a 400.
 *
 * Synthetic values only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const rpcMock = vi.fn();
const latestMock = vi.fn();
const consumeStepUpMock = vi.fn(async () => {});

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: rpcMock,
    from: (table: string) => {
      if (table !== 'platform_config_versions') throw new Error(`unexpected table ${table}`);
      const chain = {
        select: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: () => latestMock(),
      };
      return chain;
    },
  }),
}));

vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: vi.fn(async () => ({
    userId: 'admin-uid-1',
    email: 'Signer@Example.test',
    role: 'admin',
    aal: 'aal2',
  })),
}));

vi.mock('@/lib/admin-step-up', () => ({
  consumeStepUp: (...args: unknown[]) => consumeStepUpMock(...(args as [])),
  StepUpError: class StepUpError extends Error {},
}));

vi.mock('@/lib/admin-cors', () => ({ adminCorsHeaders: () => ({}) }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

function makeRequest(body: Record<string, unknown>) {
  return { json: async () => body, headers: { get: () => null } } as unknown as import('next/server').NextRequest;
}

async function callRoute(body: Record<string, unknown>) {
  const { POST } = await import('@/app/api/admin/platform-settings/commercial/route');
  const res = await POST(makeRequest(body));
  return { status: res.status, json: await res.json() };
}

const NOW = new Date('2026-06-15T10:00:00Z');
const TODAY = '2026-06-15';

const reading = (patch: Record<string, unknown> = {}) => ({
  verdict: 'allowed',
  date_read: '2026-06-01',
  sources: ['https://example.invalid/rules'],
  reason: 'Synthetic reading for tests.',
  written_by: 'Test Writer',
  owner_signed_by: 'signer@example.test',
  owner_signed_at: TODAY,
  review_by: '2027-05-01',
  document: 'test-reading.md',
  bank_transfer_sentence_allowed: false,
  ...patch,
});
const country = (patch: Record<string, unknown> = {}) => ({
  open: false,
  price: { percentage: 2, flat_minor: 5000, flat_waived_below_minor: 100000, cap_minor: 80000 },
  rounding_unit_minor: 100,
  example_sale_minor: 100000,
  routes: { platform: false, platform_split: false, byo: false },
  reading: reading(),
  ...patch,
});
const save = (value: unknown, extra: Record<string, unknown> = {}) =>
  callRoute({ key: 'customer_fee', value, description: 'Synthetic change', stepUpId: 'su-1', ...extra });

describe('commercial route: customer_fee', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    rpcMock.mockResolvedValue({ data: 'version-2', error: null });
    latestMock.mockResolvedValue({ data: { id: 'version-1', config_snapshot: { trial_days: 14 } }, error: null });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('saves a new reading signed by the saving admin today, pinned to the version it was checked on', async () => {
    const value = { by_country: { ZZ: country() } };
    const { status, json } = await save(value);
    expect(status).toBe(200);
    expect(json.versionId).toBe('version-2');
    expect(consumeStepUpMock).toHaveBeenCalledTimes(1);
    expect(rpcMock).toHaveBeenCalledWith('svc_save_commercial_config', {
      p_actor_user_id: 'admin-uid-1',
      p_key: 'customer_fee',
      p_value: value,
      p_description: 'Synthetic change',
      p_expected_version_id: 'version-1',
    });
  });

  it('REFUSES a reading that names another person as signer, before the code is spent or anything is saved', async () => {
    const { status, json } = await save({ by_country: { ZZ: country({ reading: reading({ owner_signed_by: 'owner@example.test' }) }) } });
    expect(status).toBe(400);
    expect(json.code).toBe('signer_mismatch');
    expect(json.error).toContain('must name you (signer@example.test)');
    expect(consumeStepUpMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('REFUSES a reading back-dated or post-dated by a day', async () => {
    for (const day of ['2026-06-14', '2026-06-16']) {
      const { status, json } = await save({ by_country: { ZZ: country({ reading: reading({ owner_signed_at: day }) }) } });
      expect(status).toBe(400);
      expect(json.error).toContain('signed today (2026-06-15');
    }
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('the signer comes from the verified session: a signer field in the request body changes nothing', async () => {
    const { status } = await save(
      { by_country: { ZZ: country({ reading: reading({ owner_signed_by: 'owner@example.test' }) }) } },
      { signerEmail: 'owner@example.test', email: 'owner@example.test' },
    );
    expect(status).toBe(400);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('lets any admin close a country whose reading is unchanged, keeping the Owner\'s signature', async () => {
    const ownerReading = reading({ owner_signed_by: 'owner@example.test', owner_signed_at: '2026-01-02', date_read: '2026-01-01', review_by: '2026-12-01' });
    latestMock.mockResolvedValue({
      data: { id: 'version-1', config_snapshot: { customer_fee: { by_country: { ZZ: country({ open: true, routes: { platform: true }, reading: ownerReading }) } } } },
      error: null,
    });
    const { status } = await save({ by_country: { ZZ: country({ open: false, routes: { platform: false }, reading: ownerReading }) } });
    expect(status).toBe(200);
    expect(rpcMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a malformed value with the shared validator before the code is spent', async () => {
    const { status, json } = await save({ by_country: { ZZ: country({ open: true, reading: reading({ verdict: 'unclear' }) }) } });
    expect(status).toBe(400);
    expect(json.code).toBe('validation_error');
    expect(json.error).toBe('customer_fee: by_country[ZZ]: a country cannot be open unless its reading says allowed');
    expect(consumeStepUpMock).not.toHaveBeenCalled();
    expect(latestMock).not.toHaveBeenCalled();
  });

  it('every change needs a reason (F6)', async () => {
    for (const description of [undefined, '', '   ']) {
      const { status, json } = await save({ stop: true }, { description });
      expect(status).toBe(400);
      expect(json.error).toContain('say why');
    }
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('a stale expectedVersionId is a conflict, not a save against the wrong predecessor', async () => {
    const { status, json } = await save({ stop: true }, { expectedVersionId: 'version-0' });
    expect(status).toBe(409);
    expect(json.code).toBe('version_conflict');
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('a failed read of the latest version stops the save', async () => {
    latestMock.mockResolvedValue({ data: null, error: { message: 'boom' } });
    const { status } = await save({ stop: true });
    expect(status).toBe(500);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('the database\'s own refusal reaches the admin as a 400 with its text', async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'customer_fee: by_country[ZZ]: reading: sources must list at least one rule that was read' } });
    const { status, json } = await save({ by_country: { ZZ: country() } });
    expect(status).toBe(400);
    expect(json.error).toContain('sources must list');
  });

  it('other commercial keys are untouched by these checks', async () => {
    const { status } = await callRoute({ key: 'trial_days', value: 14, stepUpId: 'su-1' });
    expect(status).toBe(200);
    expect(latestMock).not.toHaveBeenCalled();
    expect(rpcMock).toHaveBeenCalledWith('svc_save_commercial_config', expect.objectContaining({ p_expected_version_id: null }));
  });
});
