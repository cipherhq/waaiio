// #1665 r7 B3, F3, F12, F13, S4: the tester refuses non-QA shops, TestBiz, the wrong target or
// build, and any number outside its reserved sub-range 0100–0189.
import { describe, expect, it } from 'vitest';
import { assertChatShop, assertQaShop, assertTesterPhone, assertTesterTarget, phoneForChat, GROUP_MEMBERS } from '../guards';
import { inCaptureRange, inSubRange, normalisePhone, reservedPhone } from '../../../lib/bot-capture/reserved-range';
import { QA_SHOPS } from '../../qa-shops/shops';

const SHA = 'a'.repeat(40);

describe('reserved range (S2 condition 1, S4)', () => {
  it.each([
    ['+12025550100', true], ['+12025550189', true], ['+12025550190', true], ['+12025550199', true],
    ['+1 202 555 0150', true], ['+1-202-555-0150', true], ['0012025550150', true], ['12025550150', true], ['+1 (202) 555.0150', true], ['(+1) 202 555 0150', false],
    ['+12025550099', false], ['+12025550200', false], ['+12025550010', false], ['+120255501000', false], ['+1202555015', false],
    ['+13025550150', false], ['+2348012345678', false], ['+233201234567', false], ['+447700900123', false], ['+14155550150', false],
    ['', false], ['abc', false], ['+1202555O150', false], [null, false], [12025550150, false],
  ])('%s in capture range → %s', (raw, expected) => {
    expect(inCaptureRange(raw)).toBe(expected);
  });

  it('splits the range: tester 0100–0189, live robot 0190–0199', () => {
    expect(inSubRange('+12025550189', 'convo-tester')).toBe(true);
    expect(inSubRange('+12025550190', 'convo-tester')).toBe(false);
    expect(inSubRange('+12025550190', 'live-robot')).toBe(true);
    expect(inSubRange('+12025550189', 'live-robot')).toBe(false);
  });

  it('normalises +, 00, spaces and dashes to one exact form; refuses letters and over-long numbers', () => {
    expect(normalisePhone(' 00 1 202-555-0150 ')).toBe('+12025550150');
    expect(normalisePhone('+1202555015099999999')).toBeNull();
    expect(normalisePhone('+1202555015x')).toBeNull();
  });

  it('reservedPhone refuses suffixes outside the sub-range', () => {
    expect(reservedPhone(105, 'convo-tester')).toBe('+12025550105');
    expect(() => reservedPhone(190, 'convo-tester')).toThrow(/FAIL-CLOSED/);
    expect(() => reservedPhone(99, 'convo-tester')).toThrow(/FAIL-CLOSED/);
    expect(() => reservedPhone(100.5, 'convo-tester')).toThrow(/FAIL-CLOSED/);
  });
});

describe('customer numbers (F13, S4)', () => {
  it('refuses any number outside 0100–0189, including the live robot\u2019s slice and real numbers', () => {
    for (const bad of ['+12025550190', '+12025550199', '+12025550099', '+2348012345678', '+14155552671']) {
      expect(() => assertTesterPhone(bad)).toThrow(/FAIL-CLOSED/);
    }
    expect(assertTesterPhone('+1 202 555 0101')).toBe('+12025550101');
  });

  it('fixed numbers per chat; groups share one number; every number is distinct otherwise and in range', () => {
    const seen = new Map<string, string>();
    const chats = Array.from({ length: 20 }, (_, i) => `c${String(i + 1).padStart(2, '0')}`);
    const groupOf = (id: string) => (Object.entries(GROUP_MEMBERS).find(([, ids]) => ids.includes(id))?.[0] as 'G1' | 'G2' | 'G3' | undefined);
    for (const id of chats) {
      const phone = phoneForChat({ id, group: groupOf(id) });
      expect(inSubRange(phone, 'convo-tester')).toBe(true);
      const owner = seen.get(phone);
      if (owner) expect(groupOf(owner)).toBe(groupOf(id));
      seen.set(phone, id);
    }
    expect(phoneForChat({ id: 'c05', group: 'G1' })).toBe(phoneForChat({ id: 'c19', group: 'G1' }));
    expect(phoneForChat({ id: 'c06', group: 'G2' })).toBe(phoneForChat({ id: 'c07', group: 'G2' }));
    expect(phoneForChat({ id: 'c10', group: 'G3' })).toBe(phoneForChat({ id: 'c11', group: 'G3' }));
    expect(new Set([...seen.keys()]).size).toBe(17); // 20 chats, 3 groups of two
    expect(phoneForChat({ id: 'c00' })).toBe('+12025550160');
  });

  it('refuses a grouped chat without its group, a wrong group and unknown chat ids', () => {
    expect(() => phoneForChat({ id: 'c05' })).toThrow(/number group/);
    expect(() => phoneForChat({ id: 'c05', group: 'G2' })).toThrow(/not a member/);
    expect(() => phoneForChat({ id: 'c21' })).toThrow(/c00–c20/);
    expect(() => phoneForChat({ id: 'x01' })).toThrow(/c00–c20/);
  });
});

describe('shops (B3, F12)', () => {
  it('accepts the four QA shops only when id and name both match', () => {
    for (const s of Object.values(QA_SHOPS)) expect(assertChatShop(s.key)).toEqual({ id: s.id, name: s.name });
  });

  it('refuses TestBiz, a real business, a renamed QA shop and an unknown key', () => {
    expect(() => assertQaShop({ id: '11111111-1111-4111-8111-111111111111', name: 'TestBiz' })).toThrow(/allowlist/);
    expect(() => assertQaShop({ id: QA_SHOPS.kitchen.id, name: 'TestBiz' })).toThrow(/name/);
    expect(() => assertQaShop({ id: QA_SHOPS.kitchen.id, name: 'QA Salon' })).toThrow(/name/);
    expect(() => assertChatShop('testbiz' as never)).toThrow(/not a QA shop/);
  });
});

describe('target and build (F3)', () => {
  const ok = { stagingUrl: 'https://staging.waaiio.com', inputSha: SHA, deployedSha: SHA };

  it('passes only for staging with the deployed SHA equal to the input SHA', () => {
    expect(assertTesterTarget(ok)).toBe('https://staging.waaiio.com');
  });

  it.each([
    ['production site', { ...ok, stagingUrl: 'https://www.waaiio.com' }],
    ['localhost', { ...ok, stagingUrl: 'http://localhost:3000' }],
    ['production database', { ...ok, supabaseUrl: 'https://cxcmiqotkowhxinjbytg.supabase.co' }],
    ['another database', { ...ok, supabaseUrl: 'https://abc.supabase.co' }],
    ['short SHA', { ...ok, inputSha: 'abc1234', deployedSha: 'abc1234' }],
    ['deployed build differs', { ...ok, deployedSha: 'b'.repeat(40) }],
    ['deployed build unknown', { ...ok, deployedSha: null }],
  ])('refuses: %s', (_l, opts) => {
    expect(() => assertTesterTarget(opts)).toThrow();
  });
});
