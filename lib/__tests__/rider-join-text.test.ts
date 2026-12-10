/**
 * Rider invite join text and link (Owner 2026-12-10): the link opens WhatsApp prefilled
 * "Deliver for {shop} — press send to accept the invitation. Code: {code}"; the handler still accepts
 * "RIDER JOIN {code}"; the shop name is display only, so the code is always the last ten characters it reads.
 * The short link is waaiio.com/m/{BOTCODE}/r/{code}; a shop with no bot code keeps the long /m/{id}/rider/{code}.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/url', () => ({ canonicalPublicOrigin: () => 'https://waaiio.com' }));

import { RIDER_JOIN_CODE, riderJoinText } from '@/lib/rider-dispatch/ids';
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

describe('invite link', () => {
  it('uses the short /m/{BOTCODE}/r/{code} when the shop has a bot code, else the long form', () => {
    expect(riderInviteLink('b1', 'pyfsqod7df', 'TESTBIZ')).toBe('https://waaiio.com/m/TESTBIZ/r/pyfsqod7df');
    expect(riderInviteLink('b1', 'pyfsqod7df', null)).toBe('https://waaiio.com/m/b1/rider/pyfsqod7df');
    expect(riderInviteLink('b1', 'pyfsqod7df')).toBe('https://waaiio.com/m/b1/rider/pyfsqod7df');
  });
});
