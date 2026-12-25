/**
 * #1557: the web storefront OFF decision, shared by every web surface (/s/, /b/, /property/) and
 * the three booking API gates. These prove the single predicate that decides the landing and the
 * server refusal, plus the WhatsApp link format on the landing.
 */
import { describe, it, expect } from 'vitest';
import { isWebShopOff, isShopEligible } from '@/lib/shop/shop-eligibility';
import { webBookingDisabled } from '@/lib/bookings/web-booking-gate';
import { buildShortMerchantLink } from '@/lib/url';

describe('isWebShopOff (#1557 F3/F4/F9 decision)', () => {
  it('is true only for a reachable business whose switch is explicitly off', () => {
    expect(isWebShopOff({ status: 'active', messaging_suspended: false, web_shop_enabled: false })).toBe(true);
  });

  it('is false when the switch is on or unset (default on)', () => {
    expect(isWebShopOff({ status: 'active', messaging_suspended: false, web_shop_enabled: true })).toBe(false);
    expect(isWebShopOff({ status: 'active', messaging_suspended: false, web_shop_enabled: undefined })).toBe(false);
    expect(isWebShopOff({ status: 'active', messaging_suspended: false })).toBe(false);
  });

  it('is false (NOT off) for a suspended, inactive or missing-status business, so they keep Not Found and never leak a name/logo through the off landing', () => {
    expect(isWebShopOff({ status: 'active', messaging_suspended: true, web_shop_enabled: false })).toBe(false);
    expect(isWebShopOff({ status: 'suspended', messaging_suspended: false, web_shop_enabled: false })).toBe(false);
    expect(isWebShopOff({ status: 'inactive', messaging_suspended: false, web_shop_enabled: false })).toBe(false);
    expect(isWebShopOff({ status: null, messaging_suspended: false, web_shop_enabled: false })).toBe(false);
  });

  it('does NOT require the ordering capability (decoupled from isShopEligible) — a scheduling-only merchant with the switch on is never off', () => {
    const schedulingOnly = { status: 'active', messaging_suspended: false, web_shop_enabled: undefined };
    expect(isWebShopOff(schedulingOnly)).toBe(false);
    // The same merchant is NOT /s/-eligible (no ordering), which is why the booking gate must not reuse this rule.
    expect(isShopEligible({ ...schedulingOnly, bot_code: 'SHOP', hasOrdering: false })).toBe(false);
  });
});

describe('webBookingDisabled (#1557 F6 booking/reservation gate)', () => {
  it('refuses web booking when the storefront is off, reading web_shop_enabled out of the metadata JSONB', () => {
    expect(webBookingDisabled({ status: 'active', messaging_suspended: false, metadata: { web_shop_enabled: false } })).toBe(true);
  });

  it('allows a booking-only merchant with the switch on or unset (regression: scheduling-only must still book)', () => {
    expect(webBookingDisabled({ status: 'active', messaging_suspended: false, metadata: {} })).toBe(false);
    expect(webBookingDisabled({ status: 'active', messaging_suspended: false, metadata: null })).toBe(false);
    expect(webBookingDisabled({ status: 'active', messaging_suspended: false, metadata: { web_shop_enabled: true } })).toBe(false);
  });

  it('does not treat a suspended or inactive business as "off" (they are handled as not-found elsewhere)', () => {
    expect(webBookingDisabled({ status: 'active', messaging_suspended: true, metadata: { web_shop_enabled: false } })).toBe(false);
    expect(webBookingDisabled({ status: 'suspended', messaging_suspended: false, metadata: { web_shop_enabled: false } })).toBe(false);
  });
});

describe('OFF landing WhatsApp link (#1557 F5)', () => {
  it('uses the canonical short share link www.waaiio.com/m/<BOTCODE>', () => {
    expect(buildShortMerchantLink('SCENT', 'biz-1')).toBe('https://www.waaiio.com/m/SCENT');
  });

  it('falls back to /m/<uuid> when there is no usable bot code', () => {
    expect(buildShortMerchantLink(null, 'biz-1')).toBe('https://www.waaiio.com/m/biz-1');
    expect(buildShortMerchantLink('', 'biz-1')).toBe('https://www.waaiio.com/m/biz-1');
  });
});
