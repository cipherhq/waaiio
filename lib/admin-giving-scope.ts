import type { createServiceClient } from '@/lib/supabase/service';
import { chunk } from '@/lib/admin-paid-summary';

/**
 * Giving (donations) on admin read routes (Owner decision 2026-12-06, "Yes,
 * block on server"): support and operations never get Giving-category payments
 * or donor details from an admin read route; admin and finance are unchanged.
 *
 * Two parts, both for roles other than admin and finance:
 * - Giving-category shops (the categories the admin pages already hid in the
 *   browser, Payments.tsx and Bookings.tsx): nothing from them.
 * - Donations at any shop (Owner, same day: "Also block those"), found by how
 *   they are recorded, never by `transaction_category` (NULL on older rows,
 *   and 'payment' for giving): a crowdfunding payment carries `campaign_id`;
 *   a giving payment's booking is for a service with service_type 'giving'.
 */
export const GIVING_CATEGORIES: readonly string[] = ['church', 'mosque', 'ngo', 'crowdfunding_org'];

/** Only admin and finance see Giving; every other role is kept out (fails closed). */
export const seesGiving = (role: string) => role === 'admin' || role === 'finance';

export const isGivingCategory = (category: unknown) => typeof category === 'string' && GIVING_CATEGORIES.includes(category);

type Db = ReturnType<typeof createServiceClient>;

/**
 * The shops to leave out for roles that do not see Giving: Giving-category
 * shops, and any id with no shop row (fails closed). Every id is read, 100 at
 * a time, so no server row cap can let one through; a failed read throws.
 */
export async function hiddenShopIds(db: Db, shopIds: Array<string | null | undefined>): Promise<Set<string>> {
  const wanted = [...new Set(shopIds.filter((v): v is string => !!v))];
  const hidden = new Set(wanted);
  for (const part of chunk(wanted)) {
    const result = await db.from('businesses').select('id,category').in('id', part);
    if (result.error || !result.data) throw new Error('businesses read failed');
    for (const b of result.data as Array<{ id: string; category: string | null }>) if (!isGivingCategory(b.category)) hidden.delete(b.id);
  }
  return hidden;
}

/** The ids among these that are services with service_type 'giving'. A failed read throws. */
export async function givingServiceIds(db: Db, serviceIds: Array<string | null | undefined>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const part of chunk([...new Set(serviceIds.filter((v): v is string => !!v))])) {
    const result = await db.from('services').select('id,service_type').in('id', part);
    if (result.error || !result.data) throw new Error('services read failed');
    for (const s of result.data as Array<{ id: string; service_type: string | null }>) if (s.service_type === 'giving') out.add(s.id);
  }
  return out;
}

/**
 * The giving bookings among these booking ids (their service is a giving
 * service, whatever the flow type). A booking that cannot be read is counted
 * as giving (fails closed). A failed read throws.
 */
export async function givingBookingIds(db: Db, bookingIds: Array<string | null | undefined>): Promise<Set<string>> {
  const wanted = [...new Set(bookingIds.filter((v): v is string => !!v))];
  const serviceOf = new Map<string, string | null>();
  for (const part of chunk(wanted)) {
    const result = await db.from('bookings').select('id,service_id').in('id', part);
    if (result.error || !result.data) throw new Error('bookings read failed');
    for (const b of result.data as Array<{ id: string; service_id: string | null }>) serviceOf.set(b.id, b.service_id);
  }
  const giving = await givingServiceIds(db, [...serviceOf.values()]);
  return new Set(wanted.filter(id => !serviceOf.has(id) || giving.has(serviceOf.get(id) || '')));
}

/** The donations among these payments: a campaign payment, or one whose booking is a giving booking. */
export async function donationPaymentIds(db: Db, payments: Array<{ id: string; campaign_id?: string | null; booking_id?: string | null }>): Promise<Set<string>> {
  const givingBookings = await givingBookingIds(db, payments.filter(p => !p.campaign_id).map(p => p.booking_id));
  return new Set(payments.filter(p => !!p.campaign_id || (!!p.booking_id && givingBookings.has(p.booking_id))).map(p => p.id));
}
