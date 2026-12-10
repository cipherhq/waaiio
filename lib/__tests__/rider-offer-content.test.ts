/**
 * Rider offer content (Owner 2026-12-10): areas never carry a house number; map links; missing lines are left out.
 */
import { describe, expect, it } from 'vitest';
import { areaFromAddress, dropoffArea, mapLink, pickupArea } from '@/lib/rider-dispatch/places';
import { RIDER_WA } from '@/lib/rider-dispatch/whatsapp-copy';

describe('areas (no house number)', () => {
  it('drops the house part and keeps street + area', () => {
    expect(areaFromAddress('12 Admiralty Way, Lekki Phase 1, Lagos')).toBe('Admiralty Way, Lekki Phase 1');
    expect(areaFromAddress('No. 5B Allen Avenue, Ikeja')).toBe('Allen Avenue, Ikeja');
    expect(areaFromAddress('Plot 3, Block 7, Admiralty Way, Lekki')).toBe('Admiralty Way, Lekki');
    expect(areaFromAddress('Flat 2 Block 4 Jakande Estate, Lekki')).toBe('Jakande Estate, Lekki');
    expect(areaFromAddress('14/16 Broad Street, Lagos Island')).toBe('Broad Street, Lagos Island');
    expect(areaFromAddress('Opposite the filling station, Yaba')).toBe('Opposite the filling station, Yaba');
  });
  it('nothing usable gives null', () => {
    for (const a of [null, '', '  ', '12', '12, 14', '#3']) expect(areaFromAddress(a)).toBeNull();
  });
  it('drop-off adds the zone in brackets; either alone when the other is missing', () => {
    expect(dropoffArea('5 Admiralty Way, Lekki Phase 1, Lagos', 'Island')).toBe('Admiralty Way, Lekki Phase 1 (Island)');
    expect(dropoffArea('5 Admiralty Way', null)).toBe('Admiralty Way');
    expect(dropoffArea('12', 'Island')).toBe('Island');
    expect(dropoffArea(null, null)).toBeNull();
  });
  it('pickup is the shop neighbourhood and city, without repeats', () => {
    expect(pickupArea('Yaba', 'Lagos')).toBe('Yaba, Lagos');
    expect(pickupArea('Lagos', 'lagos')).toBe('Lagos');
    expect(pickupArea(null, 'Lagos')).toBe('Lagos');
    expect(pickupArea(' ', null)).toBeNull();
  });
});

describe('map links', () => {
  it('is a Google Maps search for the full address; none for an empty one', () => {
    expect(mapLink('5 Admiralty Way, Lekki')).toBe('https://www.google.com/maps/search/?api=1&query=5%20Admiralty%20Way%2C%20Lekki');
    expect(mapLink('  ')).toBeNull();
  });
});

describe('messages leave out a line whose data is missing', () => {
  it('offer without areas', () => {
    expect(RIDER_WA.offer({ shop: 'S', pickupArea: null, dropoffArea: null, items: 2, ref: 'OR-1', ready: '⏰ Ready now' }))
      .toBe('🛵 *New delivery job — S*\n\n🛍️ Items: 2\n⏰ Ready now\nOrder: OR-1\n\nFirst rider to accept gets it.');
  });
  it('job without map links or note', () => {
    const body = RIDER_WA.job({ given: false, shop: 'S', ref: 'OR-1', pickup: 'S', pickupMap: null, dropoff: '—', dropoffMap: null,
      customer: 'Customer', phone: '—', items: '1 × A', note: null, ready: '⏰ Ready now', shopPhone: null, code: null });
    expect(body).toBe('✅ Job accepted — *S* · OR-1\n\n📍 Pick up: S\n\n🏠 Drop off: —\n\n👤 Customer · —\n🛍️ 1 × A\n⏰ Ready now');
  });
});
