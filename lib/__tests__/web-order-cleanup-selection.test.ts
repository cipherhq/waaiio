/**
 * #1201 step 2, WS-O2: the web-order-cleanup Edge Function's selection rules (pure file shared
 * with the Deno function). Only pending web orders past the 30-minute hold are acted on; the
 * cancel call goes only to an https app address; replies are counted so a provider problem is
 * retried on the next tick.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_ORDERS_PER_RUN, WEB_ORDER_HOLD_MINUTES, cancelUrl, holdCutoffIso, isEligible, outcomeOf,
} from '../../supabase/functions/web-order-cleanup/selection';

const ID = '7a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const now = new Date('2026-12-16T12:00:00Z');

describe('web-order-cleanup selection', () => {
  it('holds for 30 minutes and caps one run', () => {
    expect(WEB_ORDER_HOLD_MINUTES).toBe(30);
    expect(MAX_ORDERS_PER_RUN).toBeGreaterThan(0);
    expect(holdCutoffIso(now)).toBe('2026-12-16T11:30:00.000Z');
  });

  it('only a pending web order past the hold is eligible', () => {
    const base = { id: ID, channel: 'web', status: 'pending', created_at: '2026-12-16T11:29:00Z' };
    expect(isEligible(base, now)).toBe(true);
    expect(isEligible({ ...base, created_at: '2026-12-16T11:45:00Z' }, now)).toBe(false);
    expect(isEligible({ ...base, channel: 'whatsapp' }, now)).toBe(false);
    expect(isEligible({ ...base, status: 'confirmed' }, now)).toBe(false);
    expect(isEligible({ ...base, id: 'x' }, now)).toBe(false);
    expect(isEligible({ ...base, created_at: null }, now)).toBe(false);
  });

  it('calls only an https app address (localhost allowed for local runs)', () => {
    expect(cancelUrl('https://www.waaiio.com', ID)).toBe(`https://www.waaiio.com/api/web-shop/order/${ID}/cancel`);
    expect(cancelUrl('https://www.waaiio.com/some/path', ID)).toBe(`https://www.waaiio.com/api/web-shop/order/${ID}/cancel`);
    expect(cancelUrl('http://localhost:3000', ID)).toBe(`http://localhost:3000/api/web-shop/order/${ID}/cancel`);
    expect(cancelUrl('http://evil.example', ID)).toBeNull();
    expect(cancelUrl('not a url', ID)).toBeNull();
    expect(cancelUrl('https://www.waaiio.com', '../x')).toBeNull();
  });

  it('counts replies: cancelled, kept (charge found / moved on), skipped (retry next tick)', () => {
    expect(outcomeOf(200, { cancelled: true, reason: 'auto_cancel' })).toBe('cancelled');
    expect(outcomeOf(200, { cancelled: false, reason: 'payment_found' })).toBe('kept');
    expect(outcomeOf(409, { cancelled: false, reason: 'not_pending' })).toBe('kept');
    expect(outcomeOf(503, { cancelled: false, reason: 'try_again' })).toBe('skipped');
    expect(outcomeOf(409, { cancelled: false, reason: 'payment_in_progress' })).toBe('skipped');
    expect(outcomeOf(500, null)).toBe('skipped');
  });
});
