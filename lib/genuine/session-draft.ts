import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { canonicalSavedCardPhone } from '@/lib/payments/saved-card-compat';
import { hashGenuinePhone } from './crypto';
import type { VerifyCheckDigests } from './check';

export type VerifyDraft = { kind: 'age'; digests: VerifyCheckDigests }
  | { kind: 'report_place'; noticeSent: boolean }
  | { kind: 'report_location'; place: string };

export interface VerifyDraftScope {
  businessId: string;
  sessionId: string;
  channelId: string;
  from: string;
  version: number;
  challengeId: string;
  eventId?: string;
  kind: VerifyDraft['kind'];
}

const DOMAIN = 'waaiio.verify.session-draft.v1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function keyAndAad(scope: VerifyDraftScope) {
  const encryption = process.env.TOKEN_ENCRYPTION_KEY;
  const verifyKey = process.env.GENUINE_CODE_HMAC_KEY;
  const phone = canonicalSavedCardPhone(scope.from);
  if (!encryption || !/^[0-9a-f]{64}$/i.test(encryption) || !verifyKey || verifyKey.length < 32 || !phone
      || !uuid.test(scope.businessId) || !scope.sessionId || !scope.channelId || !uuid.test(scope.challengeId)
      || !Number.isSafeInteger(scope.version) || scope.version < 0 || (scope.kind !== 'age' && !uuid.test(scope.eventId || ''))) throw new Error('Verify draft unavailable');
  // A domain-specific key combines the existing encryption key and Verify key.
  // The phone-domain HMAC is used only in authenticated context, never stored.
  const key = createHmac('sha256', Buffer.from(encryption, 'hex')).update(DOMAIN).update('\0').update(verifyKey).digest();
  const aad = Buffer.from(JSON.stringify([DOMAIN, scope.kind, scope.businessId, scope.sessionId, scope.channelId,
    hashGenuinePhone(phone), scope.version, scope.challengeId, scope.eventId ?? null]));
  return { key, aad };
}

function validDraft(value: unknown, kind: VerifyDraft['kind']): value is VerifyDraft {
  if (!value || typeof value !== 'object') return false;
  const draft = value as VerifyDraft;
  if (draft.kind !== kind) return false;
  if (draft.kind === 'report_place') return typeof draft.noticeSent === 'boolean';
  if (draft.kind === 'report_location') return typeof draft.place === 'string' && !!draft.place.trim() && [...draft.place].length <= 200 && !/[\p{Cc}\p{Cf}]/u.test(draft.place);
  const d = draft.digests;
  return !!d && ['explicit', 'bare', 'ask_code'].includes(d.mode) && /^[0-9a-f]{64}$/.test(d.genuineHash)
    && (d.mode === 'explicit' ? d.promoHash === null : typeof d.promoHash === 'string' && /^[0-9a-f]{64}$/.test(d.promoHash) && d.promoHash !== d.genuineHash);
}

/** Only opaque authenticated ciphertext is kept in browser-readable session_data.
 * The expected session CAS version is authenticated so a consumed draft cannot
 * be replayed by restoring its old ciphertext. No legacy/plaintext fallback. */
export function sealVerifyDraft(scope: VerifyDraftScope, draft: VerifyDraft): string {
  if (!validDraft(draft, scope.kind)) throw new Error('Verify draft unavailable');
  const { key, aad } = keyAndAad(scope);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(JSON.stringify(draft), 'utf8'), cipher.final()]);
  return [iv.toString('hex'), cipher.getAuthTag().toString('hex'), body.toString('hex')].join(':');
}

export function openVerifyDraft(scope: VerifyDraftScope, sealed: unknown): VerifyDraft | null {
  if (typeof sealed !== 'string' || !/^[0-9a-f]{24}:[0-9a-f]{32}:(?:[0-9a-f]{2}){1,4096}$/.test(sealed)) return null;
  try {
    const { key, aad } = keyAndAad(scope);
    const [iv, tag, body] = sealed.split(':');
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'hex'));
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(tag, 'hex'));
    const parsed: unknown = JSON.parse(Buffer.concat([decipher.update(Buffer.from(body, 'hex')), decipher.final()]).toString('utf8'));
    return validDraft(parsed, scope.kind) ? parsed : null;
  } catch { return null; }
}
