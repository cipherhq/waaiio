/**
 * Rider multi-job (M613): "today" in the shop's time zone (Q5), the Delivered today cap (F23), and S-MJ4 within
 * WhatsApp's 4,096 characters at the worst case (S6).
 */
import { describe, expect, it } from 'vitest';
import { startOfToday, jobGroups, DELIVERED_CAP, type RiderJob, type RiderJobs } from '@/lib/rider-dispatch/my-jobs';
import { myJobsText, RIDER_WA } from '@/lib/rider-dispatch/whatsapp-copy';

const job = (i: number, status: RiderJob['status'], over: Partial<RiderJob> = {}): RiderJob => ({
  id: `j${i}`, businessId: 'b', shop: 'Mama Put', ref: `OR-${i}`, status, area: 'Lekki (Island)', deliveredAt: null, ...over,
});

describe('today (Q5 = A)', () => {
  it('starts at midnight in the shop\'s time zone', () => {
    const now = Date.UTC(2026, 11, 10, 10, 30, 15, 250); // 11:30:15.250 in Lagos (UTC+1)
    expect(new Date(startOfToday('Africa/Lagos', now)).toISOString()).toBe('2026-12-09T23:00:00.000Z');
    expect(new Date(startOfToday('UTC', now)).toISOString()).toBe('2026-12-10T00:00:00.000Z');
    expect(new Date(startOfToday('America/New_York', now)).toISOString()).toBe('2026-12-10T05:00:00.000Z');
  });
  it('a clock change earlier in the day does not move midnight (spring and autumn)', () => {
    const at = (iso: string, z: string) => new Date(startOfToday(z, Date.parse(iso))).toISOString();
    // New York: 2026-03-08 jumps 02:00 EST → 03:00 EDT; midnight was 05:00Z (EST).
    expect(at('2026-03-08T16:00:00Z', 'America/New_York')).toBe('2026-03-08T05:00:00.000Z');
    // 2026-11-01 falls back 02:00 EDT → 01:00 EST; midnight was 04:00Z (EDT).
    expect(at('2026-11-01T16:00:00Z', 'America/New_York')).toBe('2026-11-01T04:00:00.000Z');
    // London: 2026-03-29 and 2026-10-25.
    expect(at('2026-03-29T12:00:00Z', 'Europe/London')).toBe('2026-03-29T00:00:00.000Z');
    expect(at('2026-10-25T12:00:00Z', 'Europe/London')).toBe('2026-10-24T23:00:00.000Z');
    // Just after midnight and just before the next one.
    expect(at('2026-03-08T05:00:00Z', 'America/New_York')).toBe('2026-03-08T05:00:00.000Z');
    expect(at('2026-03-09T03:59:59Z', 'America/New_York')).toBe('2026-03-08T05:00:00.000Z');
  });
  it('the last 24 hours when the shop has no valid time zone', () => {
    const now = Date.UTC(2026, 11, 10, 10, 30);
    for (const z of [null, undefined, '', 'Not/AZone']) expect(startOfToday(z, now)).toBe(now - 24 * 60 * 60_000);
  });
});

describe('My jobs (F19-F23)', () => {
  it('groups by state; Delivered today keeps the newest 10, then "+n more"', () => {
    const jobs: RiderJobs = {
      live: [job(1, 'accepted'), job(2, 'picked_up'), job(3, 'awaiting_code')],
      deliveredToday: Array.from({ length: 13 }, (_, i) => job(100 + i, 'delivered')),
    };
    const g = jobGroups(jobs);
    expect(g.toPickUp.map(j => j.ref)).toEqual(['OR-1']);
    expect(g.pickedUp.map(j => j.ref)).toEqual(['OR-2', 'OR-3']);
    expect(g.delivered).toHaveLength(DELIVERED_CAP);
    expect(g.delivered[0].ref).toBe('OR-100');
    expect(g.moreDelivered).toBe(3);
    const text = myJobsText(g);
    expect(text.split('\n')).toEqual([
      '📋 *Your jobs*', '', '*To pick up*', '• Mama Put · OR-1 · Lekki (Island)', '', '*Picked up*', '• Mama Put · OR-2', '• Mama Put · OR-3',
      '', '*Delivered today*', ...Array.from({ length: 10 }, (_, i) => `• Mama Put · OR-${100 + i}`), '+3 more',
    ]);
  });
  it('an empty group is left out; nothing at all is S-MJ5', () => {
    expect(myJobsText(jobGroups({ live: [job(1, 'picked_up')], deliveredToday: [] }))).toBe('📋 *Your jobs*\n\n*Picked up*\n• Mama Put · OR-1');
    expect(myJobsText(jobGroups({ live: [], deliveredToday: [] }))).toBe(RIDER_WA.myJobsNone);
  });
  it('a job with no area shows shop and order only', () => {
    expect(myJobsText(jobGroups({ live: [job(1, 'accepted', { area: null })], deliveredToday: [] })))
      .toBe('📋 *Your jobs*\n\n*To pick up*\n• Mama Put · OR-1');
  });
  it('worst case (10 live jobs, the highest max; 10 delivered; long names) stays under 4,096 characters (S6)', () => {
    const long = { shop: '🍲'.repeat(200), ref: 'R'.repeat(200), area: 'A'.repeat(200) };
    const text = myJobsText(jobGroups({
      live: Array.from({ length: 10 }, (_, i) => job(i, i % 2 ? 'accepted' : 'picked_up', long)),
      deliveredToday: Array.from({ length: 200 }, (_, i) => job(i, 'delivered', long)),
    }));
    expect(text.length).toBeLessThan(4096);
    expect(text).toContain('+190 more');
  });
});
