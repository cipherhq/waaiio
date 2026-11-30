import { randomUUID } from 'crypto';
import { describe, expect, it } from 'vitest';
import { encodePaymentId, paymentIdFromRef } from '@/lib/payments/pay-link-code';

const ZERO = '00000000-0000-0000-0000-000000000000';
const MAX = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const MAX_CODE = '7n42DGM5Tflk9n8mt7Fhc7'; // 2^128 - 1

const base64url = (id: string) => Buffer.from(id.replace(/-/g, ''), 'hex').toString('base64url');

describe('pay link code', () => {
  it('round-trips random ids as 22 letters and digits, one code each', () => {
    const codes = new Set<string>();
    for (let i = 0; i < 20_000; i++) {
      const id = randomUUID();
      const code = encodePaymentId(id);
      expect(code).toMatch(/^[0-9A-Za-z]{22}$/);
      expect(paymentIdFromRef(code)).toBe(id);
      codes.add(code);
    }
    expect(codes.size).toBe(20_000);
  });

  it('matches known values, including the smallest and largest id', () => {
    expect(encodePaymentId(ZERO)).toBe('0'.repeat(22));
    expect(encodePaymentId(ZERO.replace(/.$/, '1'))).toBe(`${'0'.repeat(21)}1`);
    expect(encodePaymentId(MAX)).toBe(MAX_CODE);
    for (const id of [ZERO, MAX, '00000000-0000-4000-8000-00000000003e']) {
      expect(paymentIdFromRef(encodePaymentId(id))).toBe(id);
    }
  });

  it('uses letters and digits for ids whose base64url form has - or _', () => {
    const ids = [
      'fbefbefb-efbe-4fbe-bbef-befbefbefbef', 'ffffffff-ffff-4fff-bfff-ffffffffffff',
      ...Array.from({ length: 2_000 }, () => randomUUID()).filter(id => /[-_]/.test(base64url(id))),
    ];
    expect(base64url(ids[0])).toContain('-');
    expect(base64url(ids[1])).toContain('_');
    expect(ids.length).toBeGreaterThan(100);
    for (const id of ids) {
      expect(encodePaymentId(id)).toMatch(/^[0-9A-Za-z]{22}$/);
      expect(paymentIdFromRef(encodePaymentId(id))).toBe(id);
    }
  });

  it('every accepted 22-character code is the one code of the id it decodes to', () => {
    const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < 20_000; i++) {
      const code = Array.from({ length: 22 }, () => alphabet[Math.floor(Math.random() * 62)]).join('');
      const id = paymentIdFromRef(code);
      if (id === null) { rejected++; continue; }
      accepted++;
      expect(id).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      expect(encodePaymentId(id)).toBe(code);
    }
    expect(accepted).toBeGreaterThan(0);
    expect(rejected).toBeGreaterThan(0);
  });

  it('rejects codes above the largest id', () => {
    expect(paymentIdFromRef(MAX_CODE)).toBe(MAX);
    expect(paymentIdFromRef(MAX_CODE.replace(/7$/, '8'))).toBeNull();
    expect(paymentIdFromRef('z'.repeat(22))).toBeNull();
  });

  it('is case-sensitive: changing the case never names the same id', () => {
    const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const code = encodePaymentId(id);
    expect(code).toMatch(/[A-Z]/);
    expect(code).toMatch(/[a-z]/);
    expect(paymentIdFromRef(code.toLowerCase())).not.toBe(id);
    expect(paymentIdFromRef(code.toUpperCase())).not.toBe(id);
  });

  it('returns a UUID as it is', () => {
    expect(paymentIdFromRef('3f2504e0-4f89-41d3-9a0c-0305e82c3301')).toBe('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    expect(paymentIdFromRef('3F2504E0-4F89-41D3-9A0C-0305E82C3301')).toBe('3F2504E0-4F89-41D3-9A0C-0305E82C3301');
  });

  it('gives an upper-case UUID the same code', () => {
    const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    expect(encodePaymentId(id.toUpperCase())).toBe(encodePaymentId(id));
  });

  it.each(['', 'pay-mock', '3f2504e04f8941d39a0c0305e82c3301', `${ZERO}\n`])('does not encode %j', value => {
    expect(() => encodePaymentId(value)).toThrow('Payment id is not a UUID');
  });
});
