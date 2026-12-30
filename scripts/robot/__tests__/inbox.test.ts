/** #1666 r5 F3 (Q6 = A): the J2 inbox reader, and the rule that only it imports imapflow. */
import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { CODE_SUBJECT, ROBOT_INBOX_ALLOWED_HOSTS, inboxConfigFromEnv, pickCode, runAddress, waitForCode, type InboxClient, type MessageLike } from '../inbox';

const FROM = 'noreply@waaiio.com';
const TO = 'robot.inbox+run123@example.test';
const T0 = new Date('2026-12-30T05:00:00Z');
const msg = (over: Partial<{ subject: string; from: string; to: string; at: string }> = {}): MessageLike => ({
  envelope: { subject: over.subject ?? '482913 is your Waaiio verification code', from: [{ address: over.from ?? FROM }], to: [{ address: over.to ?? TO }] },
  internalDate: new Date(over.at ?? '2026-12-30T05:01:00Z'),
});
const CFG = { host: 'imap.example.test', user: 'robot.inbox@example.test', password: 'app-password', expectedSender: FROM };

describe('pickCode: only the newest code for this run\u2019s address', () => {
  it('takes the newest matching message and ignores older mail', () => {
    expect(pickCode([
      msg({ subject: '111111 is your Waaiio verification code', at: '2026-12-30T05:01:00Z' }),
      msg({ subject: '222222 is your Waaiio verification code', at: '2026-12-30T05:03:00Z' }),
      msg({ subject: '333333 is your Waaiio verification code', at: '2026-12-30T04:59:00Z' }),
    ], { to: TO, from: FROM, notBefore: T0 })).toBe('222222');
  });
  it('ignores another run\u2019s address, another sender, a look-alike subject and mail from before the request', () => {
    const want = { to: TO, from: FROM, notBefore: T0 };
    expect(pickCode([msg({ to: 'robot.inbox+run122@example.test' })], want)).toBeNull();
    expect(pickCode([msg({ from: 'noreply@waaiio.com.evil.test' })], want)).toBeNull();
    expect(pickCode([msg({ from: 'attacker@example.test' })], want)).toBeNull();
    for (const s of ['Re: 482913 is your Waaiio verification code', '4829 is your Waaiio verification code', '482913 is your Waaiio verification code!', 'Your code is 482913'])
      expect(pickCode([msg({ subject: s })], want)).toBeNull();
    expect(pickCode([msg({ at: '2026-12-30T04:59:59Z' })], want)).toBeNull();
    expect(pickCode([{ envelope: { subject: '482913 is your Waaiio verification code', from: [{ address: FROM }, { address: 'x@y.test' }], to: [{ address: TO }] }, internalDate: T0 }], want)).toBeNull();
    expect(pickCode([{}], want)).toBeNull();
  });
  it('matches the subject the app sends', () => {
    const src = readFileSync('app/api/auth/email-otp/route.ts', 'utf8');
    expect(src).toContain('subject: `${code} is your Waaiio verification code`');
    expect(CODE_SUBJECT.test('000123 is your Waaiio verification code')).toBe(true);
  });
});

describe('settings and addresses', () => {
  const env = { ROBOT_INBOX_HOST: ' IMAP.Example.Test ', ROBOT_INBOX_USER: 'robot.inbox@example.test', ROBOT_INBOX_APP_PASSWORD: 'pw' };
  const HOSTS = ['imap.example.test'];
  it('fails closed until the Owner puts the inbox provider on the fixed in-code host list', () => {
    expect(ROBOT_INBOX_ALLOWED_HOSTS).toEqual([]);
    expect(Object.isFrozen(ROBOT_INBOX_ALLOWED_HOSTS)).toBe(true);
    expect(() => inboxConfigFromEnv(env)).toThrow(/ROBOT_INBOX_HOST is not on the fixed inbox host list/);
    expect(() => inboxConfigFromEnv({ ...env, ROBOT_INBOX_HOST: 'imap.other.test' }, HOSTS)).toThrow(/fixed inbox host list/);
  });
  it('reads the fixed host, mailbox and password, and defaults the sender', () => {
    expect(inboxConfigFromEnv(env, HOSTS)).toEqual({ host: 'imap.example.test', user: 'robot.inbox@example.test', password: 'pw', expectedSender: FROM });
  });
  it('refuses unusable settings, naming the variable and never its value', () => {
    for (const [k, v] of [['ROBOT_INBOX_HOST', ''], ['ROBOT_INBOX_HOST', 'imap.example.test:143'], ['ROBOT_INBOX_HOST', 'https://imap.example.test'],
      ['ROBOT_INBOX_USER', 'robot+tag@example.test'], ['ROBOT_INBOX_USER', ''], ['ROBOT_INBOX_APP_PASSWORD', '  '],
      ['ROBOT_INBOX_EXPECTED_SENDER', 'noreply@evil.test']] as const) {
      let msgText = '';
      try { inboxConfigFromEnv({ ...env, [k]: v }, HOSTS); } catch (e) { msgText = (e as Error).message; }
      expect(msgText).toContain(k);
      if (v.trim()) expect(msgText).not.toContain(v.trim());
    }
  });
  it('gives each run its own tagged address', () => {
    expect(runAddress('robot.inbox@example.test', '987654321')).toBe('robot.inbox+run987654321@example.test');
    expect(runAddress('robot.inbox@example.test', '987654321-2')).toBe('robot.inbox+run987654321a2@example.test');
    expect(() => runAddress('robot.inbox@example.test', 'x;y')).toThrow();
    expect(() => runAddress('robot+x@example.test', '1')).toThrow();
  });
});

function fakeClient(over: Partial<InboxClient> = {}) {
  const c = {
    connect: vi.fn(async () => {}),
    mailboxOpen: vi.fn(async () => ({})),
    search: vi.fn(async () => [1, 2] as number[] | false | undefined),
    fetchAll: vi.fn(async () => [msg()]),
    logout: vi.fn(async () => {}),
    close: vi.fn(),
    ...over,
  };
  return c;
}

describe('waitForCode', () => {
  it('opens INBOX read-only, reads envelopes only, returns the code and logs out', async () => {
    const c = fakeClient();
    await expect(waitForCode(CFG, { to: TO, notBefore: T0 }, c)).resolves.toBe('482913');
    expect(c.mailboxOpen).toHaveBeenCalledWith('INBOX', { readOnly: true });
    expect(vi.mocked(c.search).mock.calls[0][0]).toMatchObject({ from: FROM, to: TO });
    expect(vi.mocked(c.fetchAll).mock.calls[0][1]).toEqual({ envelope: true, internalDate: true });
    expect(c.logout).toHaveBeenCalledTimes(1);
  });
  it('polls until the code arrives', async () => {
    const c = fakeClient({ search: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(undefined).mockResolvedValue([5]) });
    const sleep = vi.fn(async () => {});
    await expect(waitForCode(CFG, { to: TO, notBefore: T0, sleep, now: () => 0 }, c)).resolves.toBe('482913');
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(c.logout).toHaveBeenCalledTimes(1);
  });
  it('times out with fixed wording and still logs out', async () => {
    let t = 0;
    const c = fakeClient({ search: vi.fn(async () => false as const) });
    await expect(waitForCode(CFG, { to: TO, notBefore: T0, timeoutMs: 10_000, pollMs: 5_000, sleep: async ms => { t += ms; }, now: () => t }, c))
      .rejects.toThrow('No booking email code arrived in time');
    expect(c.logout).toHaveBeenCalledTimes(1);
  });
  it('hides server errors (which could echo the login) behind fixed wording, and logs out', async () => {
    const c = fakeClient({ fetchAll: vi.fn(async () => { throw new Error('auth failed for robot.inbox@example.test / app-password'); }) });
    const err = await waitForCode(CFG, { to: TO, notBefore: T0 }, c).then(() => new Error('resolved'), (e: Error) => e);
    expect(err.message).toBe('Inbox read failed');
    expect(c.logout).toHaveBeenCalledTimes(1);
  });
  it('closes the socket when connecting fails, and when logout fails', async () => {
    const a = fakeClient({ connect: vi.fn(async () => { throw new Error('x'); }) });
    await expect(waitForCode(CFG, { to: TO, notBefore: T0 }, a)).rejects.toThrow('Inbox read failed');
    expect(a.logout).not.toHaveBeenCalled();
    expect(a.close).toHaveBeenCalledTimes(1);
    const b = fakeClient({ logout: vi.fn(async () => { throw new Error('y'); }) });
    await expect(waitForCode(CFG, { to: TO, notBefore: T0 }, b)).resolves.toBe('482913');
    expect(b.close).toHaveBeenCalledTimes(1);
  });
  it('never writes anything to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}));
    await waitForCode(CFG, { to: TO, notBefore: T0 }, fakeClient());
    await waitForCode(CFG, { to: TO, notBefore: T0 }, fakeClient({ fetchAll: vi.fn(async () => { throw new Error('z'); }) })).catch(() => {});
    for (const s of spies) { expect(s).not.toHaveBeenCalled(); s.mockRestore(); }
  });
  it('turns imapflow\u2019s own logging off and keeps TLS checks on', () => {
    const src = readFileSync('scripts/robot/inbox.ts', 'utf8');
    for (const s of ['port: 993', 'secure: true', 'logger: false', 'emitLogs: false', 'rejectUnauthorized: true']) expect(src).toContain(s);
    expect(src).not.toMatch(/console\.|logger\.(info|warn|error|debug)/);
  });
});

describe('imapflow is a robot-only dependency', () => {
  it('is a devDependency pinned exactly', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    expect(pkg.dependencies?.imapflow).toBeUndefined();
    expect(pkg.devDependencies.imapflow).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it('is imported by scripts/robot/inbox.ts and nothing else (never app/, lib/ or middleware.ts)', () => {
    const tracked = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\0').filter(f => /\.(c|m)?(t|j)sx?$/.test(f) && !f.startsWith('node_modules/'));
    const importers = tracked.filter(f => {
      try { return /(from\s+['"]imapflow['"]|require\(\s*['"]imapflow['"]\s*\)|import\(\s*['"]imapflow['"]\s*\))/.test(readFileSync(f, 'utf8')); } catch { return false; }
    });
    expect(importers).toEqual(['scripts/robot/inbox.ts']);
  });
});
