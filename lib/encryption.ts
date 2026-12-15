import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const KEY = process.env.TOKEN_ENCRYPTION_KEY || '';

/** Only an explicit local development or test run may fall back to plaintext. */
function localOnlyEnvironment(): boolean {
  return process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
}

function getKey(): Buffer {
  if (!KEY) {
    // In development, return tokens unencrypted
    throw new Error('TOKEN_ENCRYPTION_KEY not configured');
  }
  // Key must be 32 bytes for AES-256
  return Buffer.from(KEY, 'hex');
}

/**
 * Encrypt a plaintext token for storage.
 * Returns format: iv:authTag:ciphertext (all hex-encoded)
 */
export function encryptToken(plaintext: string): string {
  try {
    const key = getKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    let encrypted = cipher.update(plaintext, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return `${iv.toString('hex')}:${authTag}:${encrypted}`;
  } catch (err) {
    // Fail closed everywhere except local development and tests
    if (!localOnlyEnvironment()) {
      throw new Error('Encryption failed: TOKEN_ENCRYPTION_KEY must be configured');
    }
    // In local development and tests, return plaintext for convenience
    return plaintext;
  }
}

/**
 * Decrypt a stored token.
 * Accepts format: iv:authTag:ciphertext (hex-encoded)
 * Also accepts plaintext (for backwards compatibility with unencrypted tokens)
 */
export function decryptToken(stored: string): string {
  if (!isEncryptedToken(stored)) {
    return stored; // Plaintext — return as-is
  }

  try {
    return decryptStoredToken(stored);
  } catch (err) {
    // A decryption failure is a real error everywhere except local development and tests
    if (!localOnlyEnvironment()) {
      throw new Error('Decryption failed: TOKEN_ENCRYPTION_KEY may be incorrect or data is corrupted');
    }
    // In local development and tests, assume it's plaintext (migration period)
    return stored;
  }
}

/** Stored form is iv:authTag:ciphertext. */
export function isEncryptedToken(stored: string): boolean {
  return stored.split(':').length === 3;
}

/** Strict, in every environment: throws unless the value is encrypted and decrypts. */
export function decryptStoredToken(stored: string): string {
  const [ivHex, authTagHex, ciphertext] = stored.split(':');
  const decipher = createDecipheriv(ALGORITHM, getKey(), Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  return decipher.update(ciphertext, 'hex', 'utf8') + decipher.final('utf8');
}
