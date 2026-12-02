/**
 * Sign-in email goes only for a device not seen in the last 90 days.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';

const mocks = vi.hoisted(() => ({
  history: [] as Array<{ user_agent_hash: string }>,
  sendEmail: vi.fn(),
  createSecurityEvent: vi.fn(),
  getUserById: vi.fn(),
}));

// Minimal query builder: every chain resolves to the configured rows.
function builder(table: string) {
  const rows = table === 'security_sessions' ? mocks.history : [];
  const result = { data: rows, error: null };
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'neq', 'gte', 'limit', 'update', 'upsert', 'in']) {
    chain[m] = () => chain;
  }
  chain.maybeSingle = async () => ({ data: table === 'profiles' ? { first_name: '<b>Ada</b>' } : null, error: null });
  chain.then = (resolve: (v: unknown) => unknown) => resolve(result);
  return chain;
}

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => builder(table),
    auth: { admin: { getUserById: mocks.getUserById } },
  }),
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: mocks.sendEmail }));
vi.mock('../create-security-event', () => ({ createSecurityEvent: mocks.createSecurityEvent }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { bindSession, normalizeUserAgent } from '../session-bind';

const CHROME_131 = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CHROME_132 = CHROME_131.replace('131.0.0.0', '132.0.0.0');
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function bind(userAgent: string, email: string | null = 'owner@example.com') {
  return bindSession({ userId: 'user-1', sessionId: 's-new', ip: '203.0.113.9', userAgent, country: 'NG', email });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.history = [];
  mocks.sendEmail.mockResolvedValue({});
});

describe('normalizeUserAgent', () => {
  it('ignores browser version numbers', () => {
    expect(normalizeUserAgent(CHROME_131)).toBe(normalizeUserAgent(CHROME_132));
    expect(normalizeUserAgent(CHROME_131)).not.toBe(normalizeUserAgent(IPHONE));
  });
});

describe('bindSession new-device email', () => {
  it('does not email on the very first sign-in', async () => {
    const result = await bind(CHROME_131);
    expect(result.newDevice).toBe(false);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('does not email for a known device after a browser update', async () => {
    mocks.history = [{ user_agent_hash: sha(normalizeUserAgent(CHROME_131)) }];
    const result = await bind(CHROME_132);
    expect(result.newDevice).toBe(false);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('treats rows stored before this change (raw hash) as known', async () => {
    mocks.history = [{ user_agent_hash: sha(CHROME_131) }];
    const result = await bind(CHROME_131);
    expect(result.newDevice).toBe(false);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('emails and records an event for a new device, with escaped content', async () => {
    mocks.history = [{ user_agent_hash: sha(normalizeUserAgent(CHROME_131)) }];
    const result = await bind(IPHONE);
    expect(result.newDevice).toBe(true);
    expect(mocks.createSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'user-1', eventType: 'security.new_device_sign_in',
    }));
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    const mail = mocks.sendEmail.mock.calls[0][0];
    expect(mail.to).toBe('owner@example.com');
    expect(mail.subject).toBe('New sign-in to your Waaiio account');
    expect(mail.html).toContain('Mobile device');
    expect(mail.html).toContain('&lt;b&gt;Ada&lt;/b&gt;');
    expect(mail.html).not.toContain('<b>Ada</b>');
  });

  it('looks up the email when the caller has none (OTP sign-in)', async () => {
    mocks.history = [{ user_agent_hash: sha(normalizeUserAgent(CHROME_131)) }];
    mocks.getUserById.mockResolvedValue({ data: { user: { email: 'otp@example.com' } } });
    await bind(IPHONE, null);
    expect(mocks.getUserById).toHaveBeenCalledWith('user-1');
    expect(mocks.sendEmail.mock.calls[0][0].to).toBe('otp@example.com');
  });

  it('a failed email never breaks the sign-in', async () => {
    mocks.history = [{ user_agent_hash: sha(normalizeUserAgent(CHROME_131)) }];
    mocks.sendEmail.mockRejectedValue(new Error('Resend down'));
    await expect(bind(IPHONE)).resolves.toEqual({ newDevice: true });
  });
});
