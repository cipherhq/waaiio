/**
 * #1641 F31: the real platform-settings PUT/POST handlers check the
 * ace_drafts shape server side (400 invalid_ace_drafts, nothing written), and a
 * good save is written, audited and clears the 60 s settings cache.
 * Admin auth, audit and the service client are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ writes: [] as Array<{ op: string; row: Record<string, unknown> }>, audit: vi.fn(), invalidate: vi.fn() }));

vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ userId: 'admin-1', role: 'admin' }) }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async (e: unknown) => { h.audit(e); return {}; } }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: () => ({
      update: (row: Record<string, unknown>) => ({ eq: async () => { h.writes.push({ op: 'update', row }); return { error: null }; } }),
      insert: (row: Record<string, unknown>) => { h.writes.push({ op: 'insert', row }); return { select: () => ({ single: async () => ({ data: row, error: null }) }), then: (r: (v: unknown) => void) => r({ error: null }) }; },
    }),
  }),
}));
vi.mock('@/lib/ace/settings', async (orig) => ({ ...(await orig<typeof import('@/lib/ace/settings')>()), invalidateAceDraftsSettings: h.invalidate }));

import { POST, PUT } from '../route';

const good = {
  enabled: true,
  skills: { custom_flow: { enabled: true, plans: ['growth'], countries: ['NG'] }, broadcast_message: { enabled: false, plans: [], countries: [] } },
  monthly_limits: { free: 3, growth: 30, business: 100 },
};
const req = (method: string, body: unknown) => new NextRequest('http://localhost/api/admin/platform-settings', { method, body: JSON.stringify(body) });

beforeEach(() => { h.writes = []; h.audit.mockReset(); h.invalidate.mockReset(); });

describe('ace_drafts setting on the admin route', () => {
  it.each([
    ['a limit above 10000', { ...good, monthly_limits: { free: 3, growth: 30, business: 10001 } }],
    ['unlimited (-1)', { ...good, monthly_limits: { free: -1, growth: 30, business: 100 } }],
    ['an unknown skill', { ...good, skills: { refunds: { enabled: true, plans: [], countries: [] } } }],
    ['an extra key', { ...good, free_forever: true }],
    ['not an object', 'on'],
  ])('PUT and POST refuse %s with 400 invalid_ace_drafts and write nothing', async (_label, value) => {
    for (const [handler, method] of [[PUT, 'PUT'], [POST, 'POST']] as const) {
      const res = await handler(req(method, { key: 'ace_drafts', value }));
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('invalid_ace_drafts');
    }
    expect(h.writes).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.invalidate).not.toHaveBeenCalled();
  });

  it('a good PUT is written, audited and clears the settings cache', async () => {
    const res = await PUT(req('PUT', { key: 'ace_drafts', value: good }));
    expect(res.status).toBe(200);
    expect(h.writes).toEqual([{ op: 'update', row: expect.objectContaining({ value: good }) }]);
    expect(h.audit).toHaveBeenCalledOnce();
    expect(h.invalidate).toHaveBeenCalledOnce();
  });

  it('other keys are not checked against the Ace shape', async () => {
    const res = await PUT(req('PUT', { key: 'some_other_setting', value: 'anything' }));
    expect(res.status).toBe(200);
    expect(h.invalidate).not.toHaveBeenCalled();
  });
});
