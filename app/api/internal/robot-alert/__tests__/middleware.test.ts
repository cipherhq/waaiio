/**
 * #1666 r5 S11 (transport): the real middleware in front of /api/internal/robot-alert. The route is
 * not a webhook path, so a browser POST from a foreign origin is refused before the route runs;
 * GitHub Actions sends no Origin, which passes to the route's own bearer-token check. No CORS
 * preflight is answered for it (only /api/admin/ has one).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';

const auth = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@supabase/ssr', () => ({ createServerClient: auth.create }));

let n = 0;
function req(method: string, origin?: string) {
  const headers: Record<string, string> = { 'x-request-id': `robot-mw-${++n}`, 'x-forwarded-for': `198.51.100.${n}`, 'content-type': 'application/json' };
  if (origin) headers.origin = origin;
  return new NextRequest('https://www.waaiio.com/api/internal/robot-alert', { method, headers, body: method === 'POST' ? '{}' : undefined });
}

describe('robot-alert behind the real middleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
    auth.create.mockReturnValue({ auth: { getUser: vi.fn(async () => ({ data: { user: null }, error: null })) } });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('refuses a POST from a foreign origin with 403', async () => {
    const res = await middleware(req('POST', 'https://unknown.example.test'));
    expect(res.status).toBe(403);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('passes a POST with no Origin (GitHub Actions) on to the route', async () => {
    const res = await middleware(req('POST'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  it('answers no cross-origin preflight for it', async () => {
    const res = await middleware(req('OPTIONS', 'https://unknown.example.test'));
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});
