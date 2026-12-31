// #1665 r7 B2, F6–F11, F13, F15, S15: the twenty chats' set, order, groups and seeded ids.
// Behaviour against the real bot is proved by lib/bot/__tests__/convo-tester-chats-db.test.ts.
import { describe, expect, it } from 'vitest';
import { CANARY, CHATS, chatsForRun, poweredByFor } from '../chats';
import { GROUP_MEMBERS, phoneForChat } from '../guards';
import { buildSeedPlan, QA_SHOP_PHONES, QA_STAFF_PHONE } from '../../qa-shops/seed';
import { getPoweredByInteractiveFooter } from '../../../lib/whitelabel';
import type { StepInput } from '../types';

const steps = CHATS.flatMap(c => c.turns.map(t => ({ chat: c.id, send: t.send as StepInput })));
const count = (area: string) => CHATS.filter(c => c.area === area).length;

describe('chat set', () => {
  it('has the twenty chats c01…c20 in fixed order (F15)', () => {
    expect(CHATS.map(c => c.id)).toEqual(Array.from({ length: 20 }, (_, i) => `c${String(i + 1).padStart(2, '0')}`));
  });

  it('covers the B2 minimums: ≥3 shopping, ≥3 appointment, ≥2 reservation, ≥4 payments', () => {
    expect(count('shopping')).toBeGreaterThanOrEqual(3);
    expect(count('appointment')).toBeGreaterThanOrEqual(3);
    expect(count('reservation')).toBeGreaterThanOrEqual(2);
    expect(count('payments')).toBeGreaterThanOrEqual(4);
  });

  it('groups share a number, run in their agreed order, and a dependant follows its prerequisite (F13, F15)', () => {
    for (const [g, members] of Object.entries(GROUP_MEMBERS)) {
      expect(CHATS.filter(c => c.group === g).map(c => c.id)).toEqual([...members]);
      expect(new Set(members.map(id => phoneForChat(CHATS.find(c => c.id === id)!))).size).toBe(1);
    }
    for (const c of CHATS) for (const dep of c.after ?? []) {
      expect(CHATS.findIndex(x => x.id === dep)).toBeLessThan(CHATS.findIndex(x => x.id === c.id));
      expect(CHATS.find(x => x.id === dep)!.group).toBe(c.group);
    }
  });

  it('picks every seeded row by an id the QA seed actually inserts (S15)', () => {
    const seeded = new Set(buildSeedPlan().flatMap(p => p.rows.map(r => String(r.row.id))));
    const picks = steps.filter(s => s.send.kind === 'row' && s.send.seeded);
    expect(picks.length).toBeGreaterThan(10);
    for (const p of picks) expect(seeded.has((p.send as { id: string }).id), `${p.chat} ${(p.send as { id: string }).id}`).toBe(true);
  });

  it('never taps a fixed date or time: those come by prefix or pattern', () => {
    for (const { chat, send } of steps) {
      if (send.kind !== 'button' && send.kind !== 'row') continue;
      const id = send.id;
      if (/^date_\d|^\d{2}:\d{2}$/.test(id)) throw new Error(`${chat} taps fixed ${id}`);
      if (send.pattern) expect(() => new RegExp(id)).not.toThrow();
    }
  });

  it('every chat that completes a transaction checks the completion menu and its footer (F7)', () => {
    const completing = CHATS.filter(c => c.turns.some(t => t.expect.some(e => e.label === 'completion menu')));
    expect(completing.map(c => c.id)).toEqual(['c01', 'c02', 'c05', 'c06', 'c08', 'c09', 'c14']);
    for (const c of completing) {
      const e = c.turns.flatMap(t => t.expect).find(x => x.label === 'completion menu')!;
      expect(e.poweredBy).toBe(poweredByFor(c.shop));
    }
    for (const p of buildSeedPlan()) expect(poweredByFor(p.shop.key)).toBe(getPoweredByInteractiveFooter(p.tier) ? 'present' : 'absent');
  });

  it('no QA shop or staff phone is a chat, group or canary number, so nothing sent to a shop is read as a reply', () => {
    const digits = (p: string) => p.replace(/\D/g, '');
    const customer = new Set([...CHATS.map(c => phoneForChat(c)), phoneForChat({ id: 'c00' })].map(digits));
    for (let n = 1; n <= 20; n++) customer.add(`1202555${String(100 + n).padStart(4, '0')}`);
    const seeded = [...Object.values(QA_SHOP_PHONES), QA_STAFF_PHONE,
      ...buildSeedPlan().flatMap(p => [p.phone, ...p.rows.map(r => r.row.phone).filter(Boolean) as string[]])];
    expect(seeded.length).toBeGreaterThan(5);
    for (const p of seeded) expect(customer.has(digits(p)), p).toBe(false);
  });

  it('starts each chat that enters a shop by its bot code, and has every pay step after a payment link', () => {
    for (const c of CHATS.filter(x => !x.after)) {
      const first = c.turns[0].send;
      expect(first.kind === 'text' && /^QA-[A-Z]+$/.test(first.text), c.id).toBe(true);
    }
    for (const c of CHATS) c.turns.forEach((t, i) => {
      if (t.send.kind !== 'pay') return;
      const before = c.turns[i - 1]?.expect ?? [];
      expect(before.some(e => e.idPrefixes?.includes('i_paid_ref:') || (e.text && 'phrases' in e.text && e.text.phrases.some(p => p.includes('checkout.')))), `${c.id} step ${i + 1}`).toBe(true);
    });
  });

  it('B4: the canary c00 runs only in a canary run, first, on its own number, expecting a button no chat uses', () => {
    expect(chatsForRun(false).map(c => c.id)).toEqual(CHATS.map(c => c.id));
    expect(chatsForRun(true).map(c => c.id)).toEqual(['c00', ...CHATS.map(c => c.id)]);
    expect(phoneForChat(CANARY)).toBe('+12025550160');
    const ids = (cs: readonly typeof CANARY[]) => cs.flatMap(c => c.turns.flatMap(t => t.expect.flatMap(e => e.buttonIds ?? [])));
    expect(ids([CANARY])).toEqual(['canary_never_sent']);
    expect(ids(CHATS)).not.toContain('canary_never_sent');
  });
});
