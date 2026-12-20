/**
 * Owner decision 2026-11-29 "Friendly + code at end": WhatsApp click-to-chat pre-filled messages
 * read as a normal sentence with a labelled code last. Parsers accept the new and the old formats,
 * read only the final labelled code, and validate its alphabet and length.
 */
import { describe, expect, it } from 'vitest';
import {
  alertConfirmationText, parseAlertConfirmation, rsvpPrefillText, parseRsvpPrefill,
  nativeFormPrefillText, parseNativeFormEntry, prefillName, ALERT_CODE_ALPHABET, merchantEntryPrefill, classifyFriendlyEntry,
} from '@/lib/whatsapp/prefill-messages';
import { newAlertCode } from '@/lib/merchant-notifications/enrollment';
import { isNativeFormMessage, nativeFormEntryToken } from '@/lib/whatsapp-forms/webhook';

const hex = 'a1b2c3d4e5f60718293a4b5c';
const legacyAlert = 'Ab_-'.repeat(10) + 'xyz';

describe('prefillName', () => {
  it('flattens control characters, newlines and Unicode line separators to one line', () => {
    expect(prefillName('Ada\n\r\t Party  \u0085x', 'f')).toBe('Ada Party x');
    expect(prefillName('   ', 'fallback')).toBe('fallback');
    expect(prefillName(null, 'fallback')).toBe('fallback');
    expect(prefillName('Gl\u200bow\u202e Salon\u2066\ufeff', 'f')).toBe('Glow Salon');
    expect(prefillName('Acme Co.', 'f')).toBe('Acme Co');
    expect(prefillName('...', 'fallback')).toBe('fallback');
    expect(prefillName('Chef 👩\u200d🍳', 'f')).toBe('Chef 👩\u200d🍳');
    for (let n = 70; n < 90; n++) expect(() => encodeURIComponent(prefillName('x'.repeat(n) + '🎉'.repeat(40), 'f'))).not.toThrow();
    expect(() => encodeURIComponent(prefillName('🎉'.repeat(1000), 'f'))).not.toThrow();
    const started = Date.now(); prefillName('a' + '. '.repeat(100000) + 'b', 'f'); expect(Date.now() - started).toBeLessThan(200);
    expect(prefillName('x'.repeat(200), 'f')).toHaveLength(80);
  });
});

describe('merchant alert confirmation', () => {
  it('builds the Owner-approved sentence with the code last', () => {
    expect(alertConfirmationText('Glow Salon', 'K7P2QX')).toBe("Hi Waaiio! Please send Glow Salon's sale, payment, appointment and booking alerts to this number. Reply STOP to unsubscribe. (Code: K7P2QX)");
  });
  it('round-trips generated codes, which use only the unambiguous alphabet', () => {
    for (let i = 0; i < 200; i++) {
      const code = newAlertCode();
      expect(code).toMatch(/^[2-9A-HJKMNP-Z]{6}$/);
      expect(parseAlertConfirmation(alertConfirmationText('Biz', code))).toBe(code);
    }
    expect(ALERT_CODE_ALPHABET).not.toMatch(/[01OIL]/);
  });
  it('accepts the old WAAIIO ALERTS links that were already sent', () => {
    expect(parseAlertConfirmation(`WAAIIO ALERTS ${legacyAlert}`)).toBe(legacyAlert);
    expect(parseAlertConfirmation(`WAAIIO ALERTS ${legacyAlert}\nI agree to receive business alerts for X. Reply STOP to unsubscribe.`)).toBe(legacyAlert);
  });
  it('normalises a lower-case retyped code and tolerates light edits in the middle', () => {
    expect(parseAlertConfirmation('hi waaiio please send my alerts (code: k7p2qx)')).toBe('K7P2QX');
  });
  it('a business name holding a fake code cannot replace the real final code', () => {
    const text = alertConfirmationText('Evil (Code: AAAAAA)\n(Code: BBBBBB)', 'K7P2QX');
    expect(text).not.toMatch(/\n/);
    expect(parseAlertConfirmation(text)).toBe('K7P2QX');
  });
  it.each([
    ['ordinary text', 'Please call me back'],
    ['code without the greeting', 'My booking (Code: K7P2QX)'],
    ['code not last', 'Hi Waaiio! (Code: K7P2QX) thanks'],
    ['ambiguous character', 'Hi Waaiio! (Code: K7P2Q0)'],
    ['too short', 'Hi Waaiio! (Code: K7P2Q)'],
    ['too long', 'Hi Waaiio! (Code: K7P2QXX)'],
    ['multi-line', 'Hi Waaiio!\n(Code: K7P2QX)'],
    ['old prefix, wrong token length', `WAAIIO ALERTS ${'a'.repeat(42)}`],
  ])('rejects %s', (_label, text) => expect(parseAlertConfirmation(text)).toBeNull());
});

describe('party / event RSVP', () => {
  it('builds the friendly sentence and parses it back', () => {
    const text = rsvpPrefillText("Ada's 30th", hex);
    expect(text).toBe(`Hi! I'd like to RSVP to Ada's 30th. Tap Send to continue. (Ref: ${hex})`);
    expect(rsvpPrefillText('Gala Night.', hex)).toBe(`Hi! I'd like to RSVP to Gala Night. Tap Send to continue. (Ref: ${hex})`);
    expect(parseRsvpPrefill(text)).toBe(hex);
  });
  it('keeps the 24-character token unchanged and accepts the old "RSVP <token>" format', () => {
    expect(parseRsvpPrefill(`RSVP ${hex}`)).toBe(hex);
    expect(parseRsvpPrefill(`rsvp ${hex}`)).toBe(hex);
  });
  it('accepts a curly apostrophe', () => {
    expect(parseRsvpPrefill(`Hi! I’d like to RSVP to Gala. (Ref: ${hex})`)).toBe(hex);
    expect(parseRsvpPrefill(`Hi! I'd like to RSVP for Gala Night. (Ref: ${hex})`)).toBe(hex);
    expect(classifyFriendlyEntry(`Hi! I'd like to RSVP for Gala Night. (Ref: ${hex})`)).toBeNull();
    expect(classifyFriendlyEntry(`Hi! I'd like to RSVP for Gala Night. Tap Send to continue. (Ref: ${hex})`)).toEqual({ kind: 'invalid' });
  });
  it('an event name holding a fake ref cannot replace the real final ref', () => {
    const text = rsvpPrefillText(`Party (Ref: ${'f'.repeat(24)})\nRSVP ${'e'.repeat(24)}`, hex);
    expect(parseRsvpPrefill(text)).toBe(hex);
  });
  it.each([
    ['ordinary text with a ref', `Can I bring a friend? (Ref: ${hex})`],
    ['ref not last', `Hi! I'd like to RSVP to Gala. (Ref: ${hex}) see you`],
    ['short token', `Hi! I'd like to RSVP to Gala. (Ref: ${hex.slice(1)})`],
    ['non-hex token', `Hi! I'd like to RSVP to Gala. (Ref: ${'z'.repeat(24)})`],
    ['multi-line', `Hi! I'd like to RSVP to Gala.\n(Ref: ${hex})`],
    ['plain keyword', 'rsvp'],
  ])('rejects %s', (_label, text) => expect(parseRsvpPrefill(text)).toBeNull());
});

describe('native WhatsApp forms', () => {
  it('builds the friendly sentence and parses it back, with the token unchanged', () => {
    const text = nativeFormPrefillText('Church signup', 'Ab_-1234xy');
    expect(text).toBe("Hi! I'd like to fill in Church signup. Tap Send to continue. (Ref: Ab_-1234xy)");
    expect(parseNativeFormEntry(text)).toBe('Ab_-1234xy');
    expect(nativeFormEntryToken({ type: 'text', text: { body: ` ${text} ` } } as never)).toBe('Ab_-1234xy');
    expect(isNativeFormMessage({ type: 'text', text: { body: text } } as never)).toBe(true);
  });
  it('accepts the old waaiio_form: links and keeps their case-sensitive token', () => {
    expect(parseNativeFormEntry('waaiio_form:AbCdEfGh')).toBe('AbCdEfGh');
    expect(isNativeFormMessage({ text: { body: 'waaiio_form:abcdefgh' } } as never)).toBe(true);
  });
  it('falls back to a generic label when the form has no title', () => {
    expect(nativeFormPrefillText('', 'abcdefgh')).toBe("Hi! I'd like to fill in your form. Tap Send to continue. (Ref: abcdefgh)");
  });
  it('a form title holding a fake ref cannot replace the real final ref', () => {
    expect(parseNativeFormEntry(nativeFormPrefillText('X (Ref: evilevil)\nwaaiio_form:evilevil', 'abcdefgh'))).toBe('abcdefgh');
  });
  it.each([
    ['ordinary text with a ref', 'Question about my order (Ref: abcdefgh)'],
    ['ref not last', "Hi! I'd like to fill in X. (Ref: abcdefgh) please"],
    ['token too short', "Hi! I'd like to fill in X. (Ref: abc)"],
    ['token too long', `Hi! I'd like to fill in X. (Ref: ${'a'.repeat(21)})`],
    ['multi-line', "Hi! I'd like to fill in X.\n(Ref: abcdefgh)"],
    ['old prefix with trailing text', 'waaiio_form:abcdefgh please'],
  ])('rejects %s', (_label, text) => {
    expect(parseNativeFormEntry(text)).toBeNull();
    expect(isNativeFormMessage({ text: { body: text } } as never)).toBe(false);
  });
});

describe('strict friendly merchant entry', () => {
  const shop = { id: '550e8400-e29b-41d4-a716-446655440000', name: 'Glow Shop', bot_code: 'GLOW' };
  const phrases = [
    [null, 'connect with'], ['scheduling', 'book a service with'], ['ordering', 'place an order with'],
    ['payment', 'make a payment to'], ['ticketing', 'buy tickets from'], ['crowdfunding', 'support a fundraiser at'],
    ['queue', 'join the queue at'], ['waitlist', 'join the waitlist at'], ['giving', 'give to'], ['chat', 'chat with'],
  ] as const;
  it.each(phrases)('round-trips %s', (capability, phrase) => {
    for (const dedicated of [false, true]) {
      const message = merchantEntryPrefill(shop, dedicated, capability);
      expect(message).toBe(`Hi! I'd like to ${phrase} Glow Shop. Tap Send to continue. (Ref: GLOW${capability ? ':' + capability : ''})`);
      expect(classifyFriendlyEntry(message!)).toEqual({ kind: 'merchant', botCode: 'GLOW', dedicatedBusinessId: null, capability });
    }
  });
  it.each([null, 'ordering'])('uses the authenticated dedicated UUID marker for missing code: %s', capability => {
    const message = merchantEntryPrefill({ ...shop, bot_code: null }, true, capability);
    expect(message).toContain(`(Ref: @dedicated:${shop.id}:${capability || 'menu'})`);
    expect(classifyFriendlyEntry(message!)).toEqual({ kind: 'merchant', botCode: null, dedicatedBusinessId: shop.id, capability });
    expect(merchantEntryPrefill({ ...shop, bot_code: null }, false, capability)).toBeNull();
  });
  it.each(['X:verify:ABCDEF', '(Ref: OTHER)', 'tAp\u00a0sEnD… Tap Send to continue.', 'Cafe 🎉 X:verify:ABC (Ref: OTHER) TAP SEND…', '🎉'.repeat(200)])('treats merchant-controlled name as decoration: %s', name => {
    const message = merchantEntryPrefill({ ...shop, name }, false, 'ordering')!;
    expect(message.match(/\(Ref:/g)).toHaveLength(1);
    expect(message.match(/tap send/gi)).toHaveLength(1);
    expect(message).not.toContain(':verify:');
    expect(classifyFriendlyEntry(message)).toMatchObject({ kind: 'merchant', botCode: 'GLOW', capability: 'ordering' });
    expect(parseRsvpPrefill(message)).toBeNull();
    expect(parseNativeFormEntry(message)).toBeNull();
  });
  it('reserves malformed, mixed and forwarded envelopes without interpreting their codes', () => {
    const message = merchantEntryPrefill(shop, false, 'ordering')!;
    for (const invalid of [
      message + ' thanks', 'Forwarded ' + message, message + ' ' + message,
      message.replace('GLOW:ordering', 'GLOW:payment'), message.replace('(Ref: GLOW:ordering)', ''),
      message.replace('Glow Shop', 'A (Ref: OTHER)'), message.replace('Glow Shop', 'A:verify:ABC123'),
      message.replace('Glow Shop', 'A Tap Send.'), message.replace('Glow Shop', 'A\nB'),
    ]) expect(classifyFriendlyEntry(invalid)).toEqual({ kind: 'invalid' });
    expect(classifyFriendlyEntry("Hi! I'd like to place an order with Glow Shop")).toBeNull();
    expect(classifyFriendlyEntry('GLOW:ordering')).toBeNull();
    expect(merchantEntryPrefill(shop, false, 'campaign')).toBeNull();
  });
});
