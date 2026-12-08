/**
 * sitemap.xml lists every active shop's booking page (/b/<slug>), including shops hidden
 * from /directory, and never a suspended shop (Owner 2026-12-08). Runs the real sitemap()
 * against a recording stand-in for the service client.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { logger } from '@/lib/logger';

type Call = [string, ...unknown[]];
type Result = { data: Array<{ slug: string; updated_at: string | null }> | null; error: { message: string } | null };

const calls: Record<string, Call[]> = {};
const results: Record<string, Result> = {};
let throwOnFrom: Error | null = null;

function chain(table: string) {
  calls[table] = [];
  const q: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'not', 'gte', 'order', 'limit', 'or', 'in']) {
    q[m] = (...args: unknown[]) => {
      calls[table].push([m, ...args]);
      return q;
    };
  }
  q.then = (resolve: (r: Result) => unknown) => resolve(results[table]);
  return q;
}

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      if (throwOnFrom) throw throwOnFrom;
      return chain(table);
    },
  }),
}));

const loadSitemap = async () => (await import('@/app/sitemap')).default();

describe('sitemap shop booking pages', () => {
  beforeEach(() => {
    results.events = { data: [], error: null };
    results.businesses = { data: [], error: null };
    throwOnFrom = null;
  });

  it('lists each active shop returned by the query as /b/<slug>', async () => {
    results.businesses = {
      data: [
        { slug: 'visible-salon', updated_at: '2026-12-01T00:00:00Z' },
        { slug: 'hidden-from-directory-cafe', updated_at: null },
      ],
      error: null,
    };
    const urls = (await loadSitemap()).map((e) => e.url);
    expect(urls.some((u) => u.endsWith('/b/visible-salon'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/b/hidden-from-directory-cafe'))).toBe(true);
  });

  it('asks only for active, not-suspended shops, and applies no directory rule', async () => {
    await loadSitemap();
    const biz = calls.businesses;
    expect(biz).toContainEqual(['eq', 'status', 'active']);
    expect(biz).toContainEqual(['eq', 'messaging_suspended', false]);
    // businesses has no is_active column; filtering on it failed the whole query.
    expect(biz.some((c) => c[1] === 'is_active')).toBe(false);
    // Hidden-from-directory shops stay in: no directory-only filters.
    expect(biz.some((c) => c[0] === 'or' || c[1] === 'discovery_enabled' || c[1] === 'bot_code')).toBe(false);
  });

  it('logs a failed shop query and still returns the static pages', async () => {
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    results.businesses = { data: null, error: { message: 'column businesses.x does not exist' } };
    const entries = await loadSitemap();
    expect(entries.some((e) => e.url.endsWith('/pricing'))).toBe(true);
    expect(entries.some((e) => e.url.includes('/b/'))).toBe(false);
    expect(log).toHaveBeenCalledWith('[sitemap] businesses query failed:', 'column businesses.x does not exist');
    log.mockRestore();
  });

  it('logs a thrown error and still returns the static pages', async () => {
    const log = vi.spyOn(logger, 'error').mockImplementation(() => {});
    throwOnFrom = new Error('connection refused');
    const entries = await loadSitemap();
    expect(entries.some((e) => e.url.endsWith('/pricing'))).toBe(true);
    expect(log).toHaveBeenCalledWith('[sitemap] dynamic pages failed:', throwOnFrom);
    log.mockRestore();
  });

  it('URL-encodes shop and event slugs', async () => {
    results.businesses = { data: [{ slug: 'café & co', updated_at: null }], error: null };
    results.events = { data: [{ slug: 'night/out?x=1', updated_at: null }], error: null };
    const urls = (await loadSitemap()).map((e) => e.url);
    expect(urls.some((u) => u.endsWith('/b/caf%C3%A9%20%26%20co'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/e/night%2Fout%3Fx%3D1'))).toBe(true);
  });
});
