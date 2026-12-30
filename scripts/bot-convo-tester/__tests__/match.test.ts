// #1665 r7 S6, F7: IDs exactly, wording loosely, footer present/absent.
import { describe, expect, it } from 'vitest';
import { matchesTemplate, matchesText, matchTurn, mismatch, normaliseText } from '../match';
import type { CapturedReply } from '../types';

const menu: CapturedReply = {
  seq: 1, type: 'buttons', text: '🎉 *Order Confirmed!* Your order WA-123 is on its way.',
  footer: 'Powered by Waaiio', buttons: [{ id: 'btn_order_again', title: 'Order again' }, { id: 'btn_main_menu', title: 'Main menu' }],
};
const list: CapturedReply = {
  seq: 2, type: 'list', text: 'Pick a size',
  rows: [{ id: 'var_m', title: 'Medium' }, { id: 'var_l', title: 'Large' }],
};

describe('text normalisation (S6.3)', () => {
  it('drops emoji, markdown, case and extra spaces but keeps digits, # and *-free text', () => {
    expect(normaliseText('🎉 *Order   Confirmed!* _now_ #12 3️⃣')).toBe('order confirmed! now #12 3');
  });

  it('templates treat {placeholders} as wildcards', () => {
    expect(matchesTemplate(menu.text!, '*Order Confirmed!* Your order {ref} is on its way.')).toBe(true);
    expect(matchesTemplate(menu.text!, 'Order cancelled {ref}')).toBe(false);
    expect(matchesTemplate('anything', '{only}')).toBe(true);
  });

  it('phrases must all appear, loosely', () => {
    expect(matchesText(menu.text, { phrases: ['order confirmed', 'ON ITS WAY'] })).toBe(true);
    expect(matchesText(menu.text, { phrases: ['order confirmed', 'refund'] })).toBe(false);
    expect(matchesText(undefined, { phrases: ['x'] })).toBe(false);
  });
});

describe('ID matching (S6.2)', () => {
  it('buttons and rows are matched by id exactly, never by title', () => {
    expect(mismatch(menu, { buttonIds: ['btn_order_again', 'btn_main_menu'] })).toBeNull();
    expect(mismatch(menu, { buttonIds: ['btn_order'] })).toBe('missing button id btn_order');
    expect(mismatch(menu, { buttonIds: ['Order again'] })).toBe('missing button id Order again');
    expect(mismatch(list, { rowIds: ['var_m'] })).toBeNull();
    expect(mismatch(list, { rowIds: ['Medium'] })).toBe('missing list row id Medium');
    expect(mismatch(list, { rowIds: ['var_'] })).toBe('missing list row id var_');
  });

  it('a title change never fails a chat that asserts only ids', () => {
    const renamed = { ...menu, buttons: [{ id: 'btn_order_again', title: 'Buy again' }, { id: 'btn_main_menu', title: 'Menu' }] };
    expect(mismatch(renamed, { buttonIds: ['btn_order_again', 'btn_main_menu'] })).toBeNull();
  });

  it('absent ids and type', () => {
    expect(mismatch(list, { absentIds: ['var_xl'] })).toBeNull();
    expect(mismatch(list, { absentIds: ['var_l'] })).toBe('unexpected id var_l');
    expect(mismatch(list, { type: 'buttons' })).toBe('expected a buttons message, got list');
  });
});

describe('"Powered by Waaiio" (F7)', () => {
  it('present where the plan shows it, absent where it hides it', () => {
    expect(mismatch(menu, { poweredBy: 'present' })).toBeNull();
    expect(mismatch(menu, { poweredBy: 'absent' })).toMatch(/shown where the plan hides it/);
    const hidden = { ...menu, footer: undefined };
    expect(mismatch(hidden, { poweredBy: 'absent' })).toBeNull();
    expect(mismatch(hidden, { poweredBy: 'present' })).toMatch(/missing/);
  });
});

describe('turn matching', () => {
  it('in order, extra replies allowed by default', () => {
    expect(matchTurn([list, menu], [{ type: 'list' }, { type: 'buttons' }]).ok).toBe(true);
    expect(matchTurn([menu, list], [{ type: 'list' }, { type: 'buttons' }])).toMatchObject({ ok: false, failedAt: 1 });
  });

  it('`only` requires exactly one reply per expectation', () => {
    expect(matchTurn([list, menu], [{ type: 'buttons' }], true)).toMatchObject({ ok: false, failedAt: 1 });
    expect(matchTurn([menu], [{ type: 'buttons' }], true).ok).toBe(true);
  });

  it('no reply is a failure named "no reply"', () => {
    expect(matchTurn([], [{ type: 'text' }])).toEqual({ ok: false, failedAt: 0, reason: 'no reply' });
  });
});
