/**
 * Rider invite join text and link (Owner 2026-12-10): the link opens WhatsApp prefilled
 * "Deliver for {shop} — press send to accept the invitation. Code: {code}"; the handler still accepts
 * "RIDER JOIN {code}"; the shop name is display only, so the code is always the last ten characters it reads.
 * The short link is waaiio.com/m/{BOTCODE}/r/{code}; a shop with no bot code keeps the long /m/{id}/rider/{code}.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/url', () => ({ canonicalPublicOrigin: () => 'https://waaiio.com' }));

import { RIDER_JOIN_CODE, riderJoinText, riderJoinPrefill } from '@/lib/rider-dispatch/ids';
import { riderInviteLink } from '@/lib/rider-dispatch/server';

const code = (t: string) => RIDER_JOIN_CODE.exec(t)?.[1]?.toLowerCase() ?? null;

describe('join message parser', () => {
  it('accepts the new prefilled text exactly as the link builds it', () => {
    expect(riderJoinText('TestBiz', 'pyfsqod7df')).toBe('Deliver for TestBiz — press send to accept the invitation. Code: pyfsqod7df');
    expect(code(riderJoinText('TestBiz', 'pyfsqod7df'))).toBe('pyfsqod7df');
  });

  it('keeps accepting the plain RIDER JOIN {code}', () => {
    expect(code('RIDER JOIN pyfsqod7df')).toBe('pyfsqod7df');
    expect(code('  rider join PYFSQOD7DF ')).toBe('pyfsqod7df');
  });

  it('tolerates what phones do to the text: an en dash or hyphen, case, no final full stop, extra spaces', () => {
    expect(code('deliver for TestBiz - press send to accept the invitation Code: pyfsqod7df')).toBe('pyfsqod7df');
    expect(code('Deliver for TestBiz –  press send to accept the invitation.  CODE:pyfsqod7df')).toBe('pyfsqod7df');
  });

  it('a spoofed shop name changes nothing: the code is the final ten characters, the name is never read', () => {
    expect(code('Deliver for Some Other Shop — press send to accept the invitation. Code: pyfsqod7df')).toBe('pyfsqod7df');
    // A name that itself contains a "Code:" still yields only the real, final code.
    expect(code('Deliver for X — press send to accept the invitation. Code: aaaaaaaaaa — press send to accept the invitation. Code: pyfsqod7df'))
      .toBe('pyfsqod7df');
    // Odd names round-trip: the builder flattens line breaks and keeps the name short.
    const name = 'Mama\nPut — Kitchen: Code: zzzzzzzzzz '.repeat(4);
    expect(code(riderJoinText(name, 'pyfsqod7df'))).toBe('pyfsqod7df');
    expect(riderJoinText(name, 'pyfsqod7df')).not.toContain('\n');
    expect(riderJoinText('  ', 'pyfsqod7df')).toBe('Deliver for the shop — press send to accept the invitation. Code: pyfsqod7df');
  });

  it('refuses anything else: bare RIDER JOIN (pool sign-up), a wrong code shape, extra words after the code', () => {
    for (const t of ['RIDER JOIN', 'RIDER JOIN pyfsqod7d', 'RIDER JOIN pyfsqod7df1', 'RIDER JOINpyfsqod7df',
      'Deliver for TestBiz — press send to accept the invitation. Code: pyfsqod7df thanks',
      'Deliver for TestBiz', 'Code: pyfsqod7df', 'Deliver for — press send to accept the invitation. Code: pyfsqod7df']) {
      expect(code(t), t).toBeNull();
    }
  });
});

describe('long shop names (reviewer B P2-1)', () => {
  it('an emoji right at the 80-character cut is kept whole, so the prefill encodes and parses', () => {
    const name = 'a'.repeat(79) + '\u{1F355}' + 'tail';
    const text = riderJoinText(name, 'pyfsqod7df');
    expect(text).toContain('a'.repeat(79) + '\u{1F355} \u2014');
    expect(() => encodeURIComponent(text)).not.toThrow();
    expect(decodeURIComponent(riderJoinPrefill(name, 'pyfsqod7df'))).toBe(text);
    expect(code(text)).toBe('pyfsqod7df');
  });
  it('a name of 80 characters that is longer than 100 UTF-16 units still round-trips (Codex P2)', () => {
    for (const name of ['a'.repeat(59) + '\u{1F355}'.repeat(21), '\u{1F355}'.repeat(80), '\u{1F355}'.repeat(200)]) {
      const text = decodeURIComponent(riderJoinPrefill(name, 'pyfsqod7df'));
      expect(text.startsWith('Deliver for ')).toBe(true);
      expect(code(text)).toBe('pyfsqod7df');
    }
  });
  it('a name that cannot be encoded falls back to RIDER JOIN {code}', () => {
    expect(decodeURIComponent(riderJoinPrefill('Shop \uD83D', 'pyfsqod7df'))).toBe('RIDER JOIN pyfsqod7df');
  });
});

describe('invite link', () => {
  it('uses the short /m/{BOTCODE}/r/{code} when the shop has a bot code, else the long form', () => {
    expect(riderInviteLink('b1', 'pyfsqod7df', 'TESTBIZ')).toBe('https://waaiio.com/m/TESTBIZ/r/pyfsqod7df');
    expect(riderInviteLink('b1', 'pyfsqod7df', null)).toBe('https://waaiio.com/m/b1/rider/pyfsqod7df');
    expect(riderInviteLink('b1', 'pyfsqod7df')).toBe('https://waaiio.com/m/b1/rider/pyfsqod7df');
    // A bot code the /m resolver would not accept as one keeps the long link (reviewer B P3-1).
    for (const bad of ['MAMA PUT', 'mama/put', '-', 'A'.repeat(31), '6f1c0a52-3c55-4b8e-9d55-0d3a7d1e6b01']) {
      expect(riderInviteLink('b1', 'pyfsqod7df', bad), bad).toBe('https://waaiio.com/m/b1/rider/pyfsqod7df');
    }
  });
});
