/**
 * Late payment part 3 (L3): the shared wording and labels (late-payment-words.ts).
 *
 * Proves the Owner-approved texts and labels are produced exactly, the custody
 * label hides "Not known" from shops (LU2), the kind labels (LU5), the five
 * working-day due date (B13), and the return-page / no-second-charge composers.
 */
import { describe, expect, it } from 'vitest';
import {
  lateVariant,
  lateDueDate,
  sentenceD,
  custodyLabel,
  kindLabel,
  lw3,
  lw18,
  returnPageContent,
  returnPageTab,
  noSecondChargeChatText,
  shopNoticeWords,
  adminEmailWords,
  type LateReason,
} from '../late-payment-words';

describe('lateVariant', () => {
  it('maps the three customer-visible reasons', () => {
    expect(lateVariant('paid_by_transfer')).toBe('transfer');
    expect(lateVariant('paid_online')).toBe('online');
    expect(lateVariant('order_closed')).toBe('closed');
    // everything else is the closed variant
    for (const r of ['balance_closed', 'held_marker_closed', 'pending_order_closed', 'order_moved_closed', 'two_orders', 'business_mismatch'] as LateReason[]) {
      expect(lateVariant(r)).toBe('closed');
    }
  });
});

describe('lateDueDate (B13 — five working days, UTC)', () => {
  it('skips the weekend from a Monday', () => {
    // 2026-12-14 is a Monday → +5 working days → Monday 21 December
    expect(lateDueDate('2026-12-14T09:00:00Z')).toBe('Monday 21 December');
  });
  it('skips the weekend from a Thursday', () => {
    // 2026-12-10 is a Thursday → Fri, (skip Sat/Sun), Mon, Tue, Wed, Thu → Thursday 17 December
    expect(lateDueDate('2026-12-10T00:00:00Z')).toBe('Thursday 17 December');
  });
  it('does not shift with a late-night UTC time', () => {
    expect(lateDueDate('2026-12-14T23:59:59Z')).toBe('Monday 21 December');
  });
  it('accepts a Date', () => {
    expect(lateDueDate(new Date('2026-12-14T09:00:00Z'))).toBe('Monday 21 December');
  });
});

describe('sentenceD', () => {
  it('names the shop and the date, with the shop bolded for WhatsApp', () => {
    expect(sentenceD('Mama Put', 'Monday 21 December')).toBe("If you don't hear by Monday 21 December, contact *Mama Put*.");
  });
});

describe('custodyLabel (LU2)', () => {
  it('labels each custody for an admin', () => {
    expect(custodyLabel('merchant_own', { admin: true })).toBe('Held by you');
    expect(custodyLabel('merchant_split', { admin: true })).toBe('Shared by the payment company');
    expect(custodyLabel('waaiio_held', { admin: true })).toBe('Held by Waaiio');
    expect(custodyLabel('unknown', { admin: true })).toBe('Not known');
  });
  it('hides the "Not known" label from a shop', () => {
    expect(custodyLabel('unknown', { admin: false })).toBeNull();
    // the other custodies still render for a shop
    expect(custodyLabel('merchant_own', { admin: false })).toBe('Held by you');
  });
});

describe('kindLabel (LU5)', () => {
  it('labels each admin-list kind', () => {
    expect(kindLabel('late', 'order_closed')).toBe('Closed order');
    expect(kindLabel('late', 'balance_closed')).toBe('Second payment');
    expect(kindLabel('payment_review', 'two_orders')).toBe('Payment to check');
    expect(kindLabel('internal_review', 'business_mismatch')).toBe('Staff check');
  });
});

describe('lw3 (LW3 return page, late)', () => {
  const p = { ref: 'WA-OR-7777', biz: 'Mama Put', date: 'Monday 21 December' };
  it('closed order', () => {
    const r = lw3('order_closed', p);
    expect(r.heading).toBe('We got your payment, but this order is closed');
    expect(r.body).toContain('Order WA-OR-7777 was not confirmed.');
    expect(r.body).toContain("Please don't pay again.");
    expect(r.body).toContain('A person has been asked to arrange your refund.');
    expect(r.body).toContain("If you don't hear by Monday 21 December, contact *Mama Put*.");
    expect(r.tab).toBe('Payment received — order closed');
  });
  it('already paid by transfer', () => {
    const r = lw3('paid_by_transfer', p);
    expect(r.heading).toBe('This order was already paid');
    expect(r.body).toContain('already paid by bank transfer');
    expect(r.tab).toBe('Payment received — order already paid');
  });
  it('already paid online', () => {
    expect(lw3('paid_online', p).body).toContain('already paid online');
  });
});

describe('lw18 (LW18 payment review)', () => {
  it('names the order and says a person is checking', () => {
    const t = lw18({ ref: 'WA-OR-7777', biz: 'Mama Put', date: 'Monday 21 December' });
    expect(t).toContain('a payment for order *WA-OR-7777*');
    expect(t).toContain('being checked by a person');
    expect(t).toContain("Please don't pay again.");
  });
});

describe('returnPageContent (F17)', () => {
  const p = { ref: 'WA-OR-7777', biz: 'Mama Put', date: 'Monday 21 December' };
  it('late → warning mark + LW3', () => {
    const c = returnPageContent('late', 'order_closed', p);
    expect(c.mark).toBe('⚠');
    expect(c.heading).toBe('We got your payment, but this order is closed');
    expect(c.tab).toBe('Payment received — order closed');
  });
  it('payment_review → neutral heading + LW18', () => {
    const c = returnPageContent('payment_review', 'two_orders', p);
    expect(c.mark).toBe('');
    expect(c.heading).toBe('Payment received');
    expect(c.body).toContain('being checked by a person');
    expect(c.tab).toBe('Payment received — being checked');
  });
});

describe('returnPageTab (F17 metadata)', () => {
  it('matches the body tab without a date', () => {
    expect(returnPageTab('late', 'order_closed')).toBe('Payment received — order closed');
    expect(returnPageTab('late', 'paid_online')).toBe('Payment received — order already paid');
    expect(returnPageTab('payment_review', 'two_orders')).toBe('Payment received — being checked');
  });
});

describe('noSecondChargeChatText (F19 chat)', () => {
  const p = { ref: 'WA-OR-7777', biz: 'Mama Put', date: 'Monday 21 December' };
  it('payment review → LW18', () => {
    expect(noSecondChargeChatText('payment_review', 'two_orders', p)).toBe(lw18(p));
  });
  it('late → heading + body with the ref bolded', () => {
    const t = noSecondChargeChatText('late', 'order_closed', p);
    expect(t).toContain('⚠️ *We got your payment, but this order is closed*\n\n');
    expect(t).toContain('Order *WA-OR-7777* was not confirmed.');
  });
});

describe('shopNoticeWords (LW10 / LW10r, F20)', () => {
  const p = { ref: 'ORD-9', amount: '₦10,000' };
  it('closed order, own account: exact LW10 text + the Paystack sentence', () => {
    expect(shopNoticeWords('late', 'order_closed', 'merchant_own', p)).toEqual({
      title: 'Payment for a closed order',
      body: "₦10,000 was paid for order ORD-9 after it was closed. Please don't send the goods. It is in your Paystack account. Please refund it in your Paystack dashboard, then tell Waaiio support.",
    });
  });
  it('second payment by transfer: exact LW10 text', () => {
    expect(shopNoticeWords('late', 'paid_by_transfer', 'merchant_split', p).body).toBe(
      'Order ORD-9 was already paid by bank transfer. A second payment of ₦10,000 arrived. Fulfil the order as normal; only the second payment must be refunded. Waaiio will contact you to arrange the refund.',
    );
  });
  it('second payment online, held by Waaiio: held sentence', () => {
    expect(shopNoticeWords('late', 'paid_online', 'waaiio_held', p).body).toContain(
      'already paid online. A second payment of ₦10,000 arrived.',
    );
    expect(shopNoticeWords('late', 'paid_online', 'waaiio_held', p).body).toContain(
      'Waaiio holds this payment and will arrange the refund.',
    );
  });
  it('unknown custody reads like split (Waaiio will contact)', () => {
    expect(shopNoticeWords('late', 'order_closed', 'unknown', p).body).toContain('Waaiio will contact you to arrange the refund.');
  });
  it('payment review: exact LW10r text, no custody sentence', () => {
    expect(shopNoticeWords('payment_review', 'order_closed', 'unknown', p)).toEqual({
      title: 'Payment to check',
      body: "₦10,000 was paid for order ORD-9, but Waaiio could not match it safely, so the order was not confirmed by it. Please don't send goods because of this payment, and don't ask the customer to pay again or promise a refund yet. Waaiio will contact you.",
    });
  });
});

describe('adminEmailWords (LU1, R9)', () => {
  it('exact subject and text, with shop/order/amount only and no link', () => {
    const w = adminEmailWords({ shop: 'Jollof Palace', ref: 'ORD-9', amount: '₦10,000' });
    expect(w).toEqual({
      subject: 'Payment for a closed order: Jollof Palace',
      text: 'Jollof Palace received a payment of ₦10,000 for order ORD-9 that cannot be used. See Admin, Late payments.',
    });
    expect(w.text).not.toContain('http');
    expect(w.text).not.toContain('token');
  });
});
