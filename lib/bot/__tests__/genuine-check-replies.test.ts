import { describe, expect, it } from 'vitest';
import { _FLOW_COPY_FOR_TESTS } from '@/lib/bot/flows/flow-localization';
import { CERTIFIED_LANGUAGES, SUPPORTED_LANGUAGES } from '@/lib/bot/languages';
import { isBusinessEditableKey } from '@/lib/bot/translations';
import { renderVerifyBotReply } from '@/lib/genuine/bot-replies';
import type { VerifyCheckResult } from '@/lib/genuine/check';

const event = '2d5f5fdd-2032-49b7-bb58-1397a400d707';
const challenge = 'c5a96f7c-25d8-4856-9ed0-7db5bd476928';
const businessName = 'Testbiz';
const result: VerifyCheckResult = {
  result: 'first', replay: false, check_event_id: event, product_name: 'Coffee $1', batch_label: 'B 55',
  made_on: '2026-11-02', made_at: 'Lagos', best_before: '2026-12-01', best_before_precision: 'month',
  note: 'Store dry', first_checked_at: '2026-12-17T23:45:00Z', distinct_checkers: 4,
};
const now = new Date('2027-01-01T00:01:00Z');

describe('Verify deterministic customer replies', () => {
  it('renders one first check with literal merchant values and exact event buttons', () => {
    const reply = renderVerifyBotReply({ kind: 'first', businessName, result, now, timezone: 'UTC' });
    expect(reply?.text).toBe('✅ *Genuine product from Testbiz*\nCoffee $1\nBatch B 55\nMade 2 Nov 2026, Lagos\nBest before Dec 2026\nStore dry\nThis is the first check of this code.\n⚠️ Past its best-before date (Dec 2026)');
    expect(reply?.buttons).toEqual([{ id: `verify_another:${event}`, title: 'Check another' }, { id: `verify_menu:${event}`, title: 'Menu' }]);
    expect(reply?.footer).toBe('Powered by Waaiio.com');
  });
  it('omits missing fields and formats made-in alone without displaying unresolved placeholders', () => {
    const reply = renderVerifyBotReply({ kind: 'first', businessName, result: { ...result, batch_label: null, made_on: null, best_before: null, note: null } });
    expect(reply?.text).toBe('✅ *Genuine product from Testbiz*\nCoffee $1\nMade in Lagos\nThis is the first check of this code.');
  });
  it('uses local date boundaries and treats a month as valid through its last day', () => {
    const expiry = renderVerifyBotReply({ kind: 'first', businessName, result, now, timezone: 'America/New_York' });
    expect(expiry?.text).not.toContain('Past its best-before');
    const day = renderVerifyBotReply({ kind: 'repeat_below', businessName, result: { ...result, best_before: '2026-12-30', best_before_precision: 'day' }, now, timezone: 'America/New_York' });
    expect(day?.text).toContain('⚠️ Past its best-before date (30 Dec 2026)');
  });
  it('shows the first checker date and the number of other phones, not personal locations', () => {
    const reply = renderVerifyBotReply({ kind: 'first_checker_after_flag', businessName, result, timezone: 'Africa/Lagos' });
    expect(reply?.text).toContain('18 Dec 2026');
    expect(reply?.text).toContain('3 other phones');
    expect(reply?.text).not.toContain('Lagos');
    const warning = renderVerifyBotReply({ kind: 'repeat_warning', businessName, result, timezone: 'Africa/Lagos', liveChat: true });
    expect(warning?.text).not.toContain('Lagos');
    expect(warning?.buttons?.map(button => button.id)).toEqual([`verify_report:${event}`, `verify_talk:${event}`, `verify_menu:${event}`]);
  });
  it('offers report and menu without chat, and removes branding for white label', () => {
    const reply = renderVerifyBotReply({ kind: 'not_found', businessName, result: { ...result, result: 'not_found' }, isWhitelabel: true });
    expect(reply?.buttons?.map(button => button.id)).toEqual([`verify_report:${event}`, `verify_menu:${event}`]);
    expect(reply?.footer).toBeUndefined();
  });
  it('uses only an event-scoped age challenge and never renders an unbound age action', () => {
    expect(renderVerifyBotReply({ kind: 'age_question', businessName })).toBeNull();
    expect(renderVerifyBotReply({ kind: 'age_question', businessName, challengeId: challenge })?.buttons).toEqual([
      { id: `verify_age_yes:${challenge}`, title: 'Yes' }, { id: `verify_age_no:${challenge}`, title: 'No' },
    ]);
    expect(renderVerifyBotReply({ kind: 'age_question', businessName, challengeId: challenge })?.text).toContain('18 or older');
  });
  it('does not issue duplicate or fall-through replies', () => {
    for (const kind of ['pass_through', 'promo_hit', 'rollout_off'] as const) expect(renderVerifyBotReply({ kind, businessName, result })).toBeNull();
    expect(renderVerifyBotReply({ kind: 'busy', businessName, result: { result: 'busy', replay: false, send: false } })).toBeNull();
    expect(renderVerifyBotReply({ kind: 'busy', businessName, result: { result: 'busy', replay: false, send: true, next_hour: '2026-12-18T15:00:00Z' }, timezone: 'UTC' })?.text).toContain('3 pm');
  });
  it('keeps fixed Verify keys and exact placeholder parity for all eight language blocks', () => {
    const keys = Object.keys(_FLOW_COPY_FOR_TESTS.en).filter(key => key.startsWith('genuine.'));
    const tokens = (text: string) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]))].sort();
    expect(keys.length).toBeGreaterThan(30);
    for (const key of keys) {
      expect(isBusinessEditableKey(key)).toBe(false);
      for (const language of SUPPORTED_LANGUAGES) {
        const translation = _FLOW_COPY_FOR_TESTS[language][key];
        expect(translation, `${language}.${key}`).toBeTruthy();
        expect(tokens(translation), `${language}.${key}`).toEqual(tokens(_FLOW_COPY_FOR_TESTS.en[key]));
        if (key.startsWith('genuine.button_')) expect(translation.length, `${language}.${key}`).toBeLessThanOrEqual(20);
      }
    }
    expect(isBusinessEditableKey('cap.genuine_check')).toBe(true);
  });
  it('renders all certified languages with safe provider limits for maximal product details', () => {
    for (const language of CERTIFIED_LANGUAGES) {
      const reply = renderVerifyBotReply({ kind: 'first', language, businessName: 'T'.repeat(100), now, result: { ...result, product_name: 'P'.repeat(120), batch_label: 'B'.repeat(60), made_at: 'M'.repeat(120), note: 'N'.repeat(300) } });
      expect(reply?.text.length, language).toBeLessThanOrEqual(1024);
      expect(reply?.buttons?.length, language).toBeLessThanOrEqual(3);
      expect(reply?.text).not.toMatch(/\{\w+\}/);
    }
  });
});
