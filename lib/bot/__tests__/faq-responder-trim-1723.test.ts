/**
 * #1723 F10–F10d: the live-chat auto-answer no longer uses the merchant's FAQ rows or the
 * fixed cancellation and payment lines. Only the hours, address and phone answers remain,
 * unchanged in wording, keywords and order.
 */
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { tryFaqResponse } from '../faq-responder';

const HOURS = {
  monday: { open: '09:00', close: '17:00' },
  tuesday: { open: '09:00', close: '17:00' },
  sunday: { open: '', close: '', closed: true },
};
const HOURS_TEXT = [
  'Sunday: Closed', 'Monday: 09:00 - 17:00', 'Tuesday: 09:00 - 17:00', 'Wednesday: Closed',
  'Thursday: Closed', 'Friday: Closed', 'Saturday: Closed',
].join('\n');

function business(over: Record<string, unknown> = {}) {
  return {
    name: 'Fixit Lab', address: '4 Broad St', phone: '+2348000000000',
    operating_hours: HOURS, metadata: {}, ...over,
  } as Parameters<typeof tryFaqResponse>[2];
}

/** A client that records every table read; the trimmed responder must never touch it. */
function spyClient() {
  const from = vi.fn(() => { throw new Error('tryFaqResponse must not read the database'); });
  return { client: { from } as unknown as SupabaseClient, from };
}

async function answer(message: string, over: Record<string, unknown> = {}) {
  const { client, from } = spyClient();
  const result = await tryFaqResponse(client, 'biz-1', business(over), message);
  expect(from).not.toHaveBeenCalled();
  return result;
}

describe('#1723 trimmed live-chat auto-answer', () => {
  it('(1) an FAQ-style message with no kept word gets no reply and never reads business_faq', async () => {
    expect(await answer('Do you offer a warranty on repairs?')).toBeNull();
  });

  it('(1a) a kept phone word still answers with the business phone', async () => {
    expect(await answer('Is there any warranty if I fix my phone with you?')).toBe('*Contact us:*\n📞 +2348000000000');
  });

  it('(1b) reschedule and "when" questions get the hours answer; a bare cancel gets nothing', async () => {
    expect(await answer('Can I reschedule?')).toBe(`*Fixit Lab Hours:*\n\n${HOURS_TEXT}`);
    expect(await answer('When can I cancel?')).toBe(`*Fixit Lab Hours:*\n\n${HOURS_TEXT}`);
    expect(await answer('Cancel my order')).toBeNull();
  });

  it.each([
    ['no policy key', {}],
    ['a cancellation_policy key', { metadata: { cancellation_policy: 'Merchant policy text' } }],
  ])('(2) cancel and refund messages get nothing, with %s', async (_label, over) => {
    expect(await answer('I want to cancel my order', over)).toBeNull();
    expect(await answer('Please refund me', over)).toBeNull();
  });

  it('(3) pay and card messages get nothing', async () => {
    expect(await answer('Can I pay by card?')).toBeNull();
    expect(await answer('Do you take bank transfer or cash?')).toBeNull();
  });

  it('price words still get nothing (F10d)', async () => {
    expect(await answer('How much does a screen repair cost?')).toBeNull();
  });

  it('(4) hours, address and phone messages return today\'s exact strings', async () => {
    expect(await answer('What are your opening hours?')).toBe(`*Fixit Lab Hours:*\n\n${HOURS_TEXT}`);
    expect(await answer('Where is your shop?')).toBe('*Our Location:*\n4 Broad St');
    expect(await answer('Can I call you?')).toBe('*Contact us:*\n📞 +2348000000000');
    expect(await answer('what are your hours', { operating_hours: {} })).toBe('*Fixit Lab Hours:*\n\nOperating hours not set.');
  });

  it('(5) no address or no phone means no reply', async () => {
    expect(await answer('Where is your shop?', { address: '' })).toBeNull();
    expect(await answer('Can I call you?', { phone: '' })).toBeNull();
  });

  it('(6) the pattern order is kept: hours before the rest', async () => {
    expect(await answer('pay when you open')).toBe(`*Fixit Lab Hours:*\n\n${HOURS_TEXT}`);
  });

  it('keeps the 3–300 character bounds', async () => {
    expect(await answer('hi')).toBeNull();
    expect(await answer(`when ${'x'.repeat(300)}`)).toBeNull();
  });
});
