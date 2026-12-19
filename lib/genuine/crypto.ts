import { createHmac } from 'crypto';
import { decryptStoredToken, encryptToken } from '@/lib/encryption';
import { generateCodeBatch, hashPromoCode } from '@/lib/promotions/crypto';
import { isImportablePromoCode, normalizePromoCode } from '@/lib/promotions/normalize';

const ciphertextPattern = /^[0-9a-f]{24}:[0-9a-f]{32}:([0-9a-f]{2}){10,24}$/;

function keys() {
  const item = process.env.GENUINE_CODE_HMAC_KEY;
  const phone = process.env.GENUINE_PHONE_HMAC_KEY;
  const encryption = process.env.TOKEN_ENCRYPTION_KEY;
  const promo = process.env.PROMO_HMAC_KEY || encryption;
  if (!item || !phone || !encryption || !promo || item.length < 32 || phone.length < 32 ||
    !/^[0-9a-f]{64}$/i.test(encryption) || new Set([item, phone, promo]).size !== 3 ||
    item === encryption || phone === encryption) throw new Error('Verify cryptography unavailable');
  return { item, phone };
}

export function hashGenuineCode(normalized: string) {
  return createHmac('sha256', keys().item).update(normalized).digest('hex');
}
export function hashGenuinePhone(e164: string) {
  if (!/^\+[1-9]\d{6,14}$/.test(e164)) throw new Error('Invalid phone identity');
  return createHmac('sha256', keys().phone).update(e164).digest('hex');
}

export function codeHashes(code: string, row: number) {
  const normalized = normalizePromoCode(code);
  if (!isImportablePromoCode(normalized)) throw new Error('Invalid Verify code');
  return { row_number: row, item_hash: hashGenuineCode(normalized), promo_hash: hashPromoCode(normalized) };
}

export function encryptedRow(code: string, row: number) {
  const normalized = normalizePromoCode(code);
  const hashes = codeHashes(normalized, row);
  const encrypted = encryptToken(normalized);
  if (!ciphertextPattern.test(encrypted) || decryptStoredToken(encrypted) !== normalized) throw new Error('Verify encryption unavailable');
  return { ...hashes, encrypted_code: encrypted, display_suffix: normalized.slice(-4) };
}

export function decryptVerifyItem(item: { item_hash: string; encrypted_code: string; display_suffix: string }) {
  if (!ciphertextPattern.test(item.encrypted_code)) throw new Error('Verify ciphertext invalid');
  const code = decryptStoredToken(item.encrypted_code);
  if (!isImportablePromoCode(code) || code !== normalizePromoCode(code) ||
      code.slice(-4) !== item.display_suffix || hashGenuineCode(code) !== item.item_hash) throw new Error('Verify ciphertext invalid');
  return code;
}

export function generateVerifyRows(count: number, offset: number) {
  const codes = generateCodeBatch(count, 16);
  if (codes.length !== count) throw new Error('Verify generation unavailable');
  return codes.map((code, index) => encryptedRow(code, offset + index + 1));
}
