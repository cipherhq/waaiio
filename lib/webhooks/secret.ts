import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto';

/**
 * Partner webhook signing secrets.
 *
 * The secret is stored encrypted (AES-256-GCM) with its own server-only key,
 * WEBHOOK_SECRET_ENCRYPTION_KEY (64 hex characters = 32 bytes). There is no
 * plaintext fallback in any environment: without a valid key a secret can be
 * neither stored nor used. The merchant sees the plain secret once, in the
 * response that creates the endpoint.
 *
 * Stored form: whs1:<iv hex>:<auth tag hex>:<ciphertext hex>
 * (the database refuses any other non-NULL value, migration 630).
 */

const PREFIX = 'whs1';
const KEY_ENV = 'WEBHOOK_SECRET_ENCRYPTION_KEY';

function key(): Buffer {
  const hex = process.env[KEY_ENV] || '';
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`${KEY_ENV} is not configured`);
  return Buffer.from(hex, 'hex');
}

/** True when a valid key is configured (used to refuse creation up front). */
export function webhookSecretKeyConfigured(): boolean {
  try { key(); return true; } catch { return false; }
}

/** A new random signing secret (shown to the merchant once). */
export function newWebhookSecret(): string {
  return randomBytes(32).toString('hex');
}

/** Encrypts a secret for storage. Throws when the key is missing or invalid. */
export function encryptWebhookSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [PREFIX, iv.toString('hex'), cipher.getAuthTag().toString('hex'), ct.toString('hex')].join(':');
}

/**
 * Decrypts a stored secret. Returns null for anything that is not a valid
 * encrypted value (NULL, a legacy plain value, a wrong key or tampering), so
 * the caller never signs with an unverified secret.
 */
export function decryptWebhookSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const parts = stored.split(':');
  if (parts.length !== 4 || parts[0] !== PREFIX) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(parts[1], 'hex'));
    decipher.setAuthTag(Buffer.from(parts[2], 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(parts[3], 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Signature sent with every delivery: hex HMAC-SHA256 of "<timestamp>.<body>",
 * where timestamp is the X-Webhook-Timestamp header (Unix seconds). Receivers
 * recompute it, compare in constant time and reject old timestamps.
 */
export function signWebhookPayload(secret: string, timestamp: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}
