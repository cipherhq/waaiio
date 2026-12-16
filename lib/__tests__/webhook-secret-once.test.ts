/**
 * Partner webhook signing secret: stored encrypted, shown once.
 * Handler tests for GET/POST /api/webhooks plus the secret helpers.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

const m = vi.hoisted(() => ({ insert: vi.fn(), select: vi.fn(), rows: [] as unknown[] }));
vi.mock('@/lib/webhooks/public-destination', () => ({ validateWebhookDestination: vi.fn().mockResolvedValue({}) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) },
    from: () => { const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: { id: 'business' } }) }; return chain; },
  }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: () => ({
      insert: m.insert,
      select: (cols: string) => { m.select(cols); const chain = { eq: () => chain, order: async () => ({ data: m.rows, error: null }) }; return chain; },
    }),
  }),
}));

import { GET, POST } from '@/app/api/webhooks/route';
import { decryptWebhookSecret, encryptWebhookSecret, signWebhookPayload } from '@/lib/webhooks/secret';

const KEY = 'c'.repeat(64);
const req = (method: string, url: string, body?: unknown) =>
  new NextRequest(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('WEBHOOK_SECRET_ENCRYPTION_KEY', KEY);
  m.insert.mockImplementation((row: Record<string, unknown>) => ({
    select: (cols: string) => { m.select(cols); return { single: async () => ({ data: { id: 'endpoint', url: row.url }, error: null }) }; },
  }));
});

describe('POST /api/webhooks', () => {
  it('stores only an encrypted secret and returns the plain secret once', async () => {
    const res = (await POST(req('POST', 'https://x.test/api/webhooks', { businessId: 'business', url: 'https://example.com', events: ['*'] })))!;
    expect(res.status).toBe(200);
    const json = await res.json();
    const stored = m.insert.mock.calls[0][0].secret as string;
    expect(stored.startsWith('whs1:')).toBe(true);
    expect(stored).not.toContain(json.signing_secret);
    expect(decryptWebhookSecret(stored)).toBe(json.signing_secret);
    expect(json.signing_secret).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(json.endpoint)).not.toContain('secret');
    expect(m.select).toHaveBeenCalledWith(expect.not.stringContaining('secret'));
  });

  it('refuses to create an endpoint when the encryption key is missing', async () => {
    vi.stubEnv('WEBHOOK_SECRET_ENCRYPTION_KEY', '');
    const res = (await POST(req('POST', 'https://x.test/api/webhooks', { businessId: 'business', url: 'https://example.com', events: ['*'] })))!;
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('Failed to create webhook');
    expect(m.insert).not.toHaveBeenCalled();
  });

  it('refuses a malformed key the same way', async () => {
    vi.stubEnv('WEBHOOK_SECRET_ENCRYPTION_KEY', 'short');
    const res = (await POST(req('POST', 'https://x.test/api/webhooks', { businessId: 'business', url: 'https://example.com', events: ['*'] })))!;
    expect(res.status).toBe(503);
    expect(m.insert).not.toHaveBeenCalled();
  });
});

describe('GET /api/webhooks', () => {
  it('never selects or returns the secret column', async () => {
    m.rows = [{ id: 'endpoint', url: 'https://example.com', events: ['*'], is_active: true }];
    const res = (await GET(req('GET', 'https://x.test/api/webhooks?businessId=business')))!;
    expect(res.status).toBe(200);
    const cols = m.select.mock.calls[0][0] as string;
    expect(cols).not.toMatch(/\*|secret/);
    expect(cols).toContain('failure_count');
  });
});

describe('secret helpers', () => {
  it('round-trips, and rejects legacy plain values, tampering and a wrong key', () => {
    const stored = encryptWebhookSecret('hello');
    expect(decryptWebhookSecret(stored)).toBe('hello');
    expect(decryptWebhookSecret('a'.repeat(64))).toBeNull();
    expect(decryptWebhookSecret(null)).toBeNull();
    const parts = stored.split(':');
    parts[3] = parts[3].replace(/^./, c => (c === '0' ? '1' : '0'));
    expect(decryptWebhookSecret(parts.join(':'))).toBeNull();
    vi.stubEnv('WEBHOOK_SECRET_ENCRYPTION_KEY', 'd'.repeat(64));
    expect(decryptWebhookSecret(stored)).toBeNull();
  });

  it('encrypting without a key throws instead of storing plain text', () => {
    vi.stubEnv('WEBHOOK_SECRET_ENCRYPTION_KEY', '');
    expect(() => encryptWebhookSecret('hello')).toThrow();
  });

  it('a signature changes when the timestamp changes', () => {
    expect(signWebhookPayload('s', '1', '{}')).not.toBe(signWebhookPayload('s', '2', '{}'));
  });
});
