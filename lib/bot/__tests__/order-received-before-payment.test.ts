/**
 * Owner decision 2026-12-27: before payment the order message says "Order Received!" — the order is
 * recorded, not paid for. "Order Confirmed!" is kept for after the money lands (send-confirmation.ts,
 * once the webhook has it) and for a free order, where nothing is owed.
 *
 * Before this, one message carried "✅ *Order Confirmed!*", the pay link, and
 * "⚠️ Confirmation arrives automatically after payment" together, and the customer then saw the same
 * heading again after paying, with nothing to tell the two apart.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { getOrderConfirmationMessage } from '../flows/shared/templates';
import { getFlowCopy, fillFlowCopy } from '../flows/flow-localization';

/** Every language the phrase book carries. */
const LANGS = ['en', 'pcm', 'yo', 'ig', 'ha', 'tw', 'fr', 'es'] as const;

const PRE = 'ordering.order_received';
const POST = 'confirm.order_confirmed';

const summary = (lang: string, titleKey?: string) => getOrderConfirmationMessage({
  businessName: 'Fresh Kitchen',
  items: [{ name: 'Jollof Rice', quantity: 1, price: 2500 }],
  totalAmount: 2500,
  referenceCode: 'ORD-456',
  lang,
  ...(titleKey ? { titleKey } : {}),
});

/** The pay-link message as ordering.flow.ts composes it: the summary, then ordering.pay_here. */
const payLinkBody = (lang: string) => summary(lang, PRE) + '\n\n' + fillFlowCopy(lang, 'ordering.pay_here', {
  paymentUrl: 'https://pay.example/abc',
  autoConfirm: getFlowCopy(lang, 'ordering.auto_confirm'),
});

describe('before payment the order is received, not confirmed', () => {
  it.each(LANGS)('%s: the pre-payment summary says received and never confirmed', lang => {
    const body = summary(lang, PRE);
    expect(body).toContain(getFlowCopy(lang, PRE));
    expect(body).not.toContain(getFlowCopy(lang, POST));
  });

  it.each(LANGS)('%s: the pay-link message carries the link and the wait, under the received heading', lang => {
    const body = payLinkBody(lang);
    expect(body).toContain(getFlowCopy(lang, PRE));
    // The promise of a confirmation to come is still true, and now it follows "Order Received!".
    expect(body).toContain(getFlowCopy(lang, 'ordering.auto_confirm'));
    expect(body).toContain('https://pay.example/abc');
    expect(body).not.toContain(getFlowCopy(lang, POST));
  });

  it.each(LANGS)('%s: with no heading asked for, it is still the post-payment one', lang => {
    expect(summary(lang)).toContain(getFlowCopy(lang, POST));
  });

  // Owner 2026-12-27: the tick stays, as the confirmed heading had it. It lives in the copy value,
  // where every other heading in this phrase book carries its own (confirm.order_confirmed,
  // payment.received_processing), so the builder needs no special case.
  it.each(LANGS)('%s: the received heading opens with the tick, and opens the message', lang => {
    const heading = getFlowCopy(lang, PRE);
    expect(heading.startsWith('\u2705 ')).toBe(true);
    expect(summary(lang, PRE).split('\n')[0]).toBe(heading);
  });

  it('the two headings differ in every language, so the customer can tell them apart', () => {
    for (const lang of LANGS) expect(getFlowCopy(lang, PRE)).not.toBe(getFlowCopy(lang, POST));
  });
});

describe('where each heading is used', () => {
  const flow = readFileSync('lib/bot/flows/ordering.flow.ts', 'utf8');
  /**
   * Each call's own statement: from the call to the end of the statement it belongs to. A fixed window
   * would either stop short of the glue (the pay-link call's is 933 characters in) or run past it into
   * the next branch, which is how a first attempt at this test passed for the wrong reason.
   */
  const calls = flow.split('getOrderConfirmationMessage({').slice(1).map(part => {
    const end = part.indexOf(';');
    return end === -1 ? part : part.slice(0, end + 1);
  });

  it('every call that is glued to the pay link asks for the received heading', () => {
    const payLinkCalls = calls.filter(c => c.includes("'ordering.pay_here'"));
    expect(payLinkCalls.length).toBeGreaterThan(0);
    for (const call of payLinkCalls) expect(call).toContain(`titleKey: '${PRE}'`);
  });

  it('the three pre-payment calls ask for it and the free order does not', () => {
    expect(calls).toHaveLength(4);
    expect(calls.filter(c => c.includes(`titleKey: '${PRE}'`))).toHaveLength(3);
    // The one left is the free order: nothing is owed, so "Order Confirmed!" is the truth there.
    const free = calls.find(c => !c.includes('titleKey:'))!;
    expect(free).toBeDefined();
    expect(flow.split(free)[0]).toMatch(/Free order[^]*$/);
  });

  it('the genuine post-payment confirmation still uses the confirmed heading', () => {
    expect(readFileSync('lib/payments/send-confirmation.ts', 'utf8'))
      .toContain(`confirmationTitleKey = '${POST}'`);
  });
});
