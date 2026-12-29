/**
 * POST /api/admin/platform-settings/commercial — the `starter_dormancy` key (quiet-shop pause, F19).
 *
 * Proves, on the real route handler with the admin session, step-up and database mocked:
 *  - a well-formed value spends the same commercial_config step-up as every other commercial key,
 *    then saves through svc_save_commercial_config;
 *  - a malformed value is refused (400) by the shared validator BEFORE the step-up code is spent,
 *    and nothing is saved;
 *  - the database's own refusal text ("starter_dormancy: ...") reaches the admin as a 400.
 * Plus the shared validator's rules (the TypeScript mirror of private.starter_dormancy_problem).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { starterDormancyProblem } from '@/shared/starter-dormancy';

const rpcMock = vi.fn();
const consumeStepUpMock = vi.fn(async () => {});

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({ rpc: rpcMock, from: () => { throw new Error('unexpected table read'); } }),
}));
vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: vi.fn(async () => ({ userId: 'admin-uid-1', email: 'admin@example.test', role: 'admin', aal: 'aal2' })),
}));
vi.mock('@/lib/admin-step-up', () => ({
  consumeStepUp: (...args: unknown[]) => consumeStepUpMock(...(args as [])),
  StepUpError: class StepUpError extends Error {},
}));
vi.mock('@/lib/admin-cors', () => ({ adminCorsHeaders: () => ({}) }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

async function save(value: unknown) {
  const { POST } = await import('@/app/api/admin/platform-settings/commercial/route');
  const req = { json: async () => ({ key: 'starter_dormancy', value, stepUpId: 'su-1' }), headers: { get: () => null } };
  const res = await POST(req as unknown as import('next/server').NextRequest);
  return { status: res.status, json: await res.json() };
}

describe('commercial route: starter_dormancy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rpcMock.mockResolvedValue({ data: 'version-2', error: null });
  });

  it('saves a well-formed value through the step-up-protected versioned writer', async () => {
    const value = { by_country: { ZZ: { enabled: true, months: 3 } } };
    const { status, json } = await save(value);
    expect(status).toBe(200);
    expect(json.versionId).toBe('version-2');
    expect(consumeStepUpMock).toHaveBeenCalledTimes(1);
    expect(consumeStepUpMock.mock.calls[0]).toEqual([
      expect.objectContaining({ userId: 'admin-uid-1' }), 'su-1', 'commercial_config', 'starter_dormancy',
      expect.objectContaining({ key: 'starter_dormancy', value }),
    ]);
    expect(rpcMock).toHaveBeenCalledWith('svc_save_commercial_config', expect.objectContaining({
      p_actor_user_id: 'admin-uid-1', p_key: 'starter_dormancy', p_value: value,
    }));
  });

  it.each([
    ['months as text', { by_country: { ZZ: { enabled: true, months: '3' } } }, 'whole number'],
    ['months zero', { by_country: { ZZ: { enabled: true, months: 0 } } }, 'between'],
    ['fractional months', { by_country: { ZZ: { months: 1.5 } } }, 'whole number'],
    ['enabled as text', { by_country: { ZZ: { enabled: 'yes' } } }, 'true or false'],
    ['a bad country code', { by_country: { Nigeria: { enabled: true } } }, 'invalid country'],
    ['an unknown key', { by_country: { ZZ: { enabled: true, pause: 1 } } }, 'unknown key'],
  ])('refuses %s before the step-up code is spent', async (_label, value, reason) => {
    const { status, json } = await save(value);
    expect(status).toBe(400);
    expect(json.error).toMatch(/^starter_dormancy: /);
    expect(json.error).toContain(reason);
    expect(consumeStepUpMock).not.toHaveBeenCalled();
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("passes the database's own refusal through as a 400", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { code: 'P0001', message: 'starter_dormancy: by_country[ZZ]: months must be a whole number' } });
    const { status, json } = await save({ by_country: { ZZ: { enabled: true } } });
    expect(status).toBe(400);
    expect(json.error).toContain('starter_dormancy:');
  });
});

describe('starterDormancyProblem — mirror of private.starter_dormancy_problem', () => {
  it('accepts the shapes M713 reads', () => {
    expect(starterDormancyProblem({})).toBeNull();
    expect(starterDormancyProblem({ enabled: false })).toBeNull();
    expect(starterDormancyProblem({ enabled: true, months: 2 })).toBeNull();
    expect(starterDormancyProblem({ by_country: {} })).toBeNull();
    expect(starterDormancyProblem({ by_country: { ZZ: { enabled: true, months: 120 } } })).toBeNull();
    expect(starterDormancyProblem({ by_country: { ZZ: { enabled: false } } })).toBeNull();
  });
  it('refuses a non-object, a bad by_country, or an out-of-range month', () => {
    expect(starterDormancyProblem(null)).toContain('must be an object');
    expect(starterDormancyProblem([])).toContain('must be an object');
    expect(starterDormancyProblem({ by_country: [] })).toContain('by_country must be an object');
    expect(starterDormancyProblem({ by_country: { ZZ: true } })).toContain('must be an object');
    expect(starterDormancyProblem({ months: 121 })).toContain('between');
    expect(starterDormancyProblem({ enabled: null })).toContain('true or false');
    expect(starterDormancyProblem({ by_country: { ZZ: { by_country: {} } } })).toContain('unknown key');
  });
});
