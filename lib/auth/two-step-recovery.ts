/**
 * Lost-authenticator requests (#1175 F17, D2 A "Merchant self-request").
 * Server only.
 *
 * A signed-in merchant whose authenticator is lost asks for help. Waaiio sends
 * a WhatsApp code (W15) to the business's registered phone and, for a real
 * email, a one-time link (W16, 30 minutes) to the account email. The merchant
 * types the code on the page and confirms the link. A Waaiio admin can then
 * remove the authenticator, only when both are confirmed. With no email, the
 * admin also calls the registered number and confirms recent activity (Q16).
 *
 * Requests live in the shared store for 24 hours (no table). The email link
 * is stored only as a SHA-256 hash.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { getSharedRedis } from '@/lib/rate-limit';

/** Meta-approved utility templates (§3.1 step 5), one body parameter: the date. */
export const PAUSE_CLEARED_TEMPLATE = 'waaiio_signin_pause_cleared';
export const FACTOR_REMOVED_TEMPLATE = 'waaiio_two_step_removed';

export const REQUEST_TTL_MS = 24 * 60 * 60_000;
export const EMAIL_LINK_TTL_MS = 30 * 60_000;

/**
 * Owner request 2026-11-28 (CTO: build it, 7 days to confirm with the Owner):
 * a business phone changed within this many days shows a warning on the admin
 * Sign-in help page, and a no-email request then also needs a fresh identity
 * check before the authenticator can be removed.
 */
export const PHONE_CHANGE_WARNING_DAYS = 7;

/** True when the business phone changed within PHONE_CHANGE_WARNING_DAYS. Unknown (null) is never recent. */
export function phoneChangedRecently(changedAt: string | null | undefined, now: number = Date.now()): boolean {
  if (!changedAt) return false;
  const t = Date.parse(changedAt);
  return Number.isFinite(t) && now - t < PHONE_CHANGE_WARNING_DAYS * 24 * 60 * 60_000;
}

export interface RecoveryRequest {
  id: string;
  userId: string;
  /** The account's real, confirmed email, or null (Q16 path). */
  email: string | null;
  /** The business's registered phone the code was sent to (E.164). */
  phone: string;
  businessName: string | null;
  pinId: string;
  createdAt: number;
  expiresAt: number;
  codeConfirmed: boolean;
  emailConfirmed: boolean;
  emailTokenHash: string | null;
  emailTokenExpiresAt: number | null;
  emailTokenUsed: boolean;
}

export class RecoveryStoreUnavailable extends Error {
  constructor() { super('Recovery store unavailable'); this.name = 'RecoveryStoreUnavailable'; }
}

const keys = {
  request: (id: string) => `tsr:req:${id}`,
  user: (userId: string) => `tsr:user:${userId}`,
  pending: 'tsr:pending',
  // Each confirmation is its own key, set once (NX) and never by rewriting the
  // record, so the code and the link can never undo each other.
  code: (id: string) => `tsr:code:${id}`,
  email: (id: string) => `tsr:email:${id}`,
};

function store() {
  const redis = getSharedRedis();
  if (!redis) throw new RecoveryStoreUnavailable();
  return redis;
}

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

async function save(rec: RecoveryRequest): Promise<void> {
  const ttl = rec.expiresAt - Date.now();
  if (ttl <= 0) return;
  const redis = store();
  await redis.set(keys.request(rec.id), JSON.stringify(rec), { px: ttl });
  await redis.set(keys.user(rec.userId), rec.id, { px: ttl });
}

export async function getRequest(id: string): Promise<RecoveryRequest | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const redis = store();
  const raw = await redis.get<string | RecoveryRequest>(keys.request(id));
  if (!raw) return null;
  const rec = typeof raw === 'string' ? JSON.parse(raw) as RecoveryRequest : raw;
  const [code, email] = await Promise.all([redis.get(keys.code(id)), redis.get(keys.email(id))]);
  return { ...rec, codeConfirmed: !!code, emailConfirmed: !!email, emailTokenUsed: !!email };
}

export async function getRequestForUser(userId: string): Promise<RecoveryRequest | null> {
  const id = await store().get<string>(keys.user(userId));
  return id ? getRequest(String(id)) : null;
}

/** New request; any earlier open request of this user is replaced. Returns the email token (raw) once. */
export async function createRequest(input: {
  userId: string; email: string | null; phone: string; businessName: string | null; pinId: string;
}): Promise<{ request: RecoveryRequest; emailToken: string | null }> {
  const redis = store();
  const earlier = await getRequestForUser(input.userId);
  if (earlier) {
    await redis.del(keys.request(earlier.id), keys.code(earlier.id), keys.email(earlier.id));
    await redis.srem(keys.pending, earlier.id);
  }
  const now = Date.now();
  const emailToken = input.email ? randomBytes(32).toString('base64url') : null;
  const request: RecoveryRequest = {
    id: randomUUID(),
    userId: input.userId,
    email: input.email,
    phone: input.phone,
    businessName: input.businessName,
    pinId: input.pinId,
    createdAt: now,
    expiresAt: now + REQUEST_TTL_MS,
    codeConfirmed: false,
    emailConfirmed: false,
    emailTokenHash: emailToken ? hash(emailToken) : null,
    emailTokenExpiresAt: emailToken ? now + EMAIL_LINK_TTL_MS : null,
    emailTokenUsed: false,
  };
  await save(request);
  await redis.sadd(keys.pending, request.id);
  return { request, emailToken };
}

/** Sets only this request's code flag; the record itself is never rewritten. */
export async function markCodeConfirmed(rec: RecoveryRequest): Promise<void> {
  const ttl = rec.expiresAt - Date.now();
  if (ttl <= 0) return;
  await store().set(keys.code(rec.id), '1', { px: ttl, nx: true });
}

/**
 * The email link: works once, within 30 minutes, for this one request.
 * Opening the page only shows the button; this runs on the button press.
 */
export async function confirmEmailToken(id: string, token: string): Promise<boolean> {
  const rec = await getRequest(id);
  if (!rec || !rec.emailTokenHash || rec.emailTokenUsed || !rec.emailTokenExpiresAt) return false;
  if (Date.now() > rec.emailTokenExpiresAt) return false;
  const given = Buffer.from(hash(String(token || '')), 'hex');
  const stored = Buffer.from(rec.emailTokenHash, 'hex');
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) return false;
  const ttl = rec.expiresAt - Date.now();
  if (ttl <= 0) return false;
  // NX: the first press wins; the link works once even if pressed twice at once.
  return (await store().set(keys.email(rec.id), '1', { px: ttl, nx: true })) === 'OK';
}

/** Requests waiting for an admin (expired ones are dropped from the list). */
export async function listPendingRequests(): Promise<RecoveryRequest[]> {
  const redis = store();
  const ids = (await redis.smembers(keys.pending)) as string[];
  const out: RecoveryRequest[] = [];
  for (const id of ids) {
    const rec = await getRequest(String(id));
    if (rec) out.push(rec);
    else await redis.srem(keys.pending, id);
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

export async function closeRequest(rec: RecoveryRequest): Promise<void> {
  const redis = store();
  await redis.del(keys.request(rec.id), keys.user(rec.userId), keys.code(rec.id), keys.email(rec.id));
  await redis.srem(keys.pending, rec.id);
}

/** Both identity checks done (with email), or the code done (no email: the admin's checks follow). */
export function identityChecksReady(rec: RecoveryRequest): boolean {
  return rec.codeConfirmed && (rec.email ? rec.emailConfirmed : true);
}

/** What the merchant's page may see (never the token hash or the pin). */
export function publicStatus(rec: RecoveryRequest) {
  return {
    requestId: rec.id,
    phoneLast4: rec.phone.replace(/\D/g, '').slice(-4),
    hasEmail: !!rec.email,
    codeConfirmed: rec.codeConfirmed,
    emailConfirmed: rec.emailConfirmed,
  };
}
