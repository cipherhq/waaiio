/**
 * Sign-in email goes only for a device not seen in the last 90 days.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';

const mocks = vi.hoisted(() => ({
  /** Sessions in the last 90 days. */
  history: [] as Array<{ user_agent_hash: string; ip_address?: string }>,
  /** Sessions older than 90 days (only seen by the "ever signed in" read). */
  older: [] as Array<{ user_agent_hash: string }>,
  insertError: null as { code: string; message: string } | null,
  inserts: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
  eqFilters: [] as Array<[string, unknown]>,
  sendEmail: vi.fn(),
  createSecurityEvent: vi.fn(),
  getUserById: vi.fn(),
}));

// Minimal query builder. On security_sessions a read with a date filter
// (gte) sees the last 90 days; a read without one sees every session.
function builder(table: string) {
  let dated = false;
  let result: { data: unknown; error: unknown } | null = null;
  const chain: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'neq', 'limit', 'in', 'order']) {
    chain[m] = () => chain;
  }
  if (table === 'businesses') throw new Error('bindSession must not look up a business (no dashboard alerts)');
  chain.eq = (col: string, val: unknown) => {
    if (table === 'security_sessions' && result === null) mocks.eqFilters.push([col, val]);
    return chain;
  };
  chain.gte = () => { dated = true; return chain; };
  chain.update = (row: Record<string, unknown>) => {
    if (table === 'security_sessions') mocks.updates.push(row);
    return chain;
  };
  chain.insert = (row: Record<string, unknown>) => {
    if (table === 'security_sessions') mocks.inserts.push(row);
    result = { data: null, error: table === 'security_sessions' ? mocks.insertError : null };
    return chain;
  };
  chain.upsert = () => { throw new Error('security_sessions must not be upserted on session_id (partial unique index)'); };
  chain.maybeSingle = async () => ({ data: table === 'profiles' ? { first_name: '<b>Ada</b>' } : null, error: null });
  chain.then = (resolve: (v: unknown) => unknown) => {
    if (result) return resolve(result);
    const rows = table === 'security_sessions' ? (dated ? mocks.history : [...mocks.history, ...mocks.older]) : [];
    return resolve({ data: rows, error: null });
  };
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

function bind(userAgent: string) {
  return bindSession({ userId: 'user-1', sessionId: 's-new', ip: '203.0.113.9', userAgent, country: 'NG' });
}
const CONFIRMED = { email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.history = [];
  mocks.older = [];
  mocks.insertError = null;
  mocks.inserts = [];
  mocks.updates = [];
  mocks.eqFilters = [];
  mocks.sendEmail.mockResolvedValue({});
  mocks.getUserById.mockResolvedValue({ data: { user: CONFIRMED } });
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

  it('reads the account email itself (same for email, WhatsApp-code and admin sign-ins)', async () => {
    mocks.history = [{ user_agent_hash: sha(normalizeUserAgent(CHROME_131)) }];
    mocks.getUserById.mockResolvedValue({ data: { user: { email: 'otp@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' } } });
    await bind(IPHONE);
    expect(mocks.getUserById).toHaveBeenCalledWith('user-1');
    expect(mocks.sendEmail.mock.calls[0][0].to).toBe('otp@example.com');
  });

  it('never emails the WhatsApp-sign-in placeholder address', async () => {
    mocks.history = [{ user_agent_hash: sha(normalizeUserAgent(CHROME_131)) }];
    mocks.getUserById.mockResolvedValue({ data: { user: { email: '2348012345678@phone.waaiio.com', email_confirmed_at: '2026-01-01T00:00:00Z' } } });
    const result = await bind(IPHONE);
    expect(result.newDevice).toBe(true);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('never emails an unconfirmed address', async () => {
    mocks.history = [{ user_agent_hash: sha(normalizeUserAgent(CHROME_131)) }];
    mocks.getUserById.mockResolvedValue({ data: { user: { email: 'typed@example.com', email_confirmed_at: null } } });
    await bind(IPHONE);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it('keeps the older checks off the dashboards: their events carry no business (no alerts row) and no session fragment', async () => {
    mocks.history = [
      { user_agent_hash: sha(normalizeUserAgent(CHROME_131)), ip_address: '198.51.100.1' },
      { user_agent_hash: sha(normalizeUserAgent(CHROME_131)), ip_address: '198.51.100.2' },
    ];
    await bind(IPHONE);
    const types = mocks.createSecurityEvent.mock.calls.map(c => c[0].eventType);
    expect(types).toEqual(expect.arrayContaining(['security.suspicious_login', 'security.concurrent_sessions', 'security.new_device_sign_in']));
    for (const [event] of mocks.createSecurityEvent.mock.calls) {
      expect(event.businessId).toBeUndefined();
      expect(JSON.stringify(event.metadata ?? {})).not.toContain('s-new');
    }
  });

  it('a failed email never breaks the sign-in', async () => {
    mocks.history = [{ user_agent_hash: sha(normalizeUserAgent(CHROME_131)) }];
    mocks.sendEmail.mockRejectedValue(new Error('Resend down'));
    await expect(bind(IPHONE)).resolves.toEqual({ newDevice: true });
  });

  it('emails a returning account whose last sign-in was more than 90 days ago, on any device', async () => {
    mocks.older = [{ user_agent_hash: sha(normalizeUserAgent(CHROME_131)) }];
    const result = await bind(CHROME_131);
    expect(result.newDevice).toBe(true);
    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('records the session with an insert (the session_id index is partial)', async () => {
    await bind(CHROME_131);
    expect(mocks.inserts).toEqual([expect.objectContaining({
      session_id: 's-new', user_id: 'user-1', user_agent_hash: sha(normalizeUserAgent(CHROME_131)), is_active: true,
    })]);
    expect(mocks.updates.filter(u => 'user_agent_hash' in u)).toHaveLength(0);
  });

  it('refreshes the active row when the same session is recorded again', async () => {
    mocks.insertError = { code: '23505', message: 'duplicate key value violates unique constraint' };
    await bind(CHROME_131);
    expect(mocks.updates).toContainEqual(expect.objectContaining({ ip_address: '203.0.113.9', user_agent_hash: sha(normalizeUserAgent(CHROME_131)) }));
    // The refresh is scoped to this user as well as this session.
    expect(mocks.eqFilters).toEqual(expect.arrayContaining([['session_id', 's-new'], ['user_id', 'user-1']]));
  });
});
