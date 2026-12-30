/**
 * Live app robot J2: reads the booking page's email code from the Owner's test inbox (#1666 r5 F3, Q6 = A).
 *
 * The only file in the repository that imports `imapflow` (a test enforces it). Used only by the J2 job
 * of .github/workflows/live-robot.yml, never by the app.
 *
 * Safety rules (coordinator conditions for the dependency, 2026-12-30):
 * - Connects only to the IMAP host named in ROBOT_INBOX_HOST, and only when that host is on the fixed
 *   in-code list ROBOT_INBOX_ALLOWED_HOSTS (empty until the Owner names the provider in a reviewed PR, so
 *   J2 fails closed until then); port 993 with TLS and certificate checks on.
 * - Reads envelopes only (sender, recipient, subject, date). No message body is ever downloaded:
 *   the code is in the subject ("<6 digits> is your Waaiio verification code", app/api/auth/email-otp).
 * - Accepts a message only from the expected sender, to this run's own address, with that exact subject
 *   shape, received after the run asked for the code. The newest such message wins.
 * - Never logs a subject, a code, an address or the app password; imapflow's own logger is off.
 *   Errors carry fixed wording only.
 * - Opens the mailbox read-only and logs out on every path.
 */
import { ImapFlow } from 'imapflow';

export const CODE_SUBJECT = /^(\d{6}) is your Waaiio verification code$/;
export const DEFAULT_EXPECTED_SENDER = 'noreply@waaiio.com';
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAILBOX = /^[^\s@+]+@[a-z0-9.-]+\.[a-z]{2,63}$/;

/**
 * The only IMAP hosts the robot may connect to. Empty on purpose: the Owner's inbox provider is added here
 * in a reviewed PR (for example 'imap.gmail.com'), never through a variable alone. Until then J2 fails closed.
 */
export const ROBOT_INBOX_ALLOWED_HOSTS: readonly string[] = Object.freeze([]);

export interface InboxConfig {
  host: string;
  user: string;
  password: string;
  expectedSender: string;
}

/** Reads the inbox settings from the environment; throws (naming the variable, never its value) when one is unusable. */
export function inboxConfigFromEnv(env: NodeJS.ProcessEnv, allowedHosts: readonly string[] = ROBOT_INBOX_ALLOWED_HOSTS): InboxConfig {
  const host = (env.ROBOT_INBOX_HOST ?? '').trim().toLowerCase();
  const user = (env.ROBOT_INBOX_USER ?? '').trim().toLowerCase();
  const password = env.ROBOT_INBOX_APP_PASSWORD ?? '';
  const expectedSender = (env.ROBOT_INBOX_EXPECTED_SENDER ?? DEFAULT_EXPECTED_SENDER).trim().toLowerCase();
  if (!HOSTNAME.test(host)) throw new Error('ROBOT_INBOX_HOST is missing or not a host name');
  if (!allowedHosts.includes(host)) throw new Error('ROBOT_INBOX_HOST is not on the fixed inbox host list (ROBOT_INBOX_ALLOWED_HOSTS)');
  if (!MAILBOX.test(user)) throw new Error('ROBOT_INBOX_USER is missing or not a plain mailbox address');
  if (!password.trim()) throw new Error('ROBOT_INBOX_APP_PASSWORD is missing');
  if (!/^[^\s@]+@waaiio\.com$/.test(expectedSender)) throw new Error('ROBOT_INBOX_EXPECTED_SENDER must be a waaiio.com address');
  return { host, user, password, expectedSender };
}

/** This run's own address: the mailbox with a `+run<id>` tag, so older runs' mail never matches (F3). */
export function runAddress(mailbox: string, runId: string): string {
  if (!MAILBOX.test(mailbox)) throw new Error('Inbox mailbox is not a plain address');
  if (!/^[0-9]{1,20}(-[0-9]{1,3})?$/.test(runId)) throw new Error('Run id is not a GitHub run id');
  const [local, domain] = mailbox.split('@');
  return `${local}+run${runId.replace('-', 'a')}@${domain}`;
}

export interface EnvelopeLike {
  subject?: string;
  date?: Date;
  from?: Array<{ address?: string }>;
  to?: Array<{ address?: string }>;
}
export interface MessageLike { envelope?: EnvelopeLike; internalDate?: Date | string }

/** The code from the newest message that passes every check, or null. Pure; no I/O. */
export function pickCode(messages: MessageLike[], want: { to: string; from: string; notBefore: Date }): string | null {
  let best: { at: number; code: string } | null = null;
  for (const m of messages) {
    const env = m.envelope;
    if (!env) continue;
    const from = env.from ?? [];
    const to = env.to ?? [];
    if (from.length !== 1 || (from[0].address ?? '').toLowerCase() !== want.from) continue;
    if (!to.some(t => (t.address ?? '').toLowerCase() === want.to.toLowerCase())) continue;
    const match = CODE_SUBJECT.exec(env.subject ?? '');
    if (!match) continue;
    const at = new Date(m.internalDate ?? env.date ?? NaN).getTime();
    if (!Number.isFinite(at) || at < want.notBefore.getTime()) continue;
    if (!best || at > best.at) best = { at, code: match[1] };
  }
  return best?.code ?? null;
}

/** The small part of ImapFlow this reader uses; tests pass a fake. */
export interface InboxClient {
  connect(): Promise<void>;
  mailboxOpen(path: string, opts: { readOnly: boolean }): Promise<unknown>;
  search(query: Record<string, unknown>, opts?: { uid?: boolean }): Promise<number[] | false | undefined>;
  fetchAll(range: number[], query: Record<string, unknown>, opts?: { uid?: boolean }): Promise<MessageLike[]>;
  logout(): Promise<void>;
  close?(): void;
}

export function imapClient(cfg: InboxConfig): InboxClient {
  return new ImapFlow({
    host: cfg.host,
    port: 993,
    secure: true,
    auth: { user: cfg.user, pass: cfg.password },
    logger: false,
    emitLogs: false,
    disableAutoIdle: true,
    tls: { rejectUnauthorized: true, servername: cfg.host },
  }) as unknown as InboxClient;
}

export interface WaitOptions {
  to: string;
  notBefore: Date;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Waits for this run's code. Opens INBOX read-only, polls envelopes from the expected sender to this
 * run's address, and logs out on every path (success, timeout or error). Throws fixed wording only.
 */
export async function waitForCode(cfg: InboxConfig, opts: WaitOptions, client: InboxClient = imapClient(cfg)): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const pollMs = opts.pollMs ?? 5_000;
  const sleep = opts.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const deadline = now() + timeoutMs;
  let connected = false;
  try {
    await client.connect();
    connected = true;
    await client.mailboxOpen('INBOX', { readOnly: true });
    // IMAP SINCE is day-granular, so search from the day before; pickCode applies the exact time.
    const since = new Date(opts.notBefore.getTime() - 24 * 3600_000);
    for (;;) {
      const uids = await client.search({ since, from: cfg.expectedSender, to: opts.to }, { uid: true });
      if (uids && uids.length) {
        const recent = uids.slice(-20);
        const messages = await client.fetchAll(recent, { envelope: true, internalDate: true }, { uid: true });
        const code = pickCode(messages, { to: opts.to, from: cfg.expectedSender, notBefore: opts.notBefore });
        if (code) return code;
      }
      if (now() + pollMs > deadline) throw new Error('No booking email code arrived in time');
      await sleep(pollMs);
    }
  } catch (e) {
    if (e instanceof Error && e.message === 'No booking email code arrived in time') throw e;
    throw new Error('Inbox read failed');
  } finally {
    if (connected) {
      try { await client.logout(); } catch { client.close?.(); }
    } else {
      client.close?.();
    }
  }
}
