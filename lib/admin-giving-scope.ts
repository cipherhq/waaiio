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

/** Bot steps that exist only in the crowdfunding flow (lib/bot/flows/crowdfunding.flow.ts). */
export const CROWDFUNDING_STEPS: readonly string[] = [
  'select_campaign', 'campaign_view', 'enter_donation_amount', 'enter_donor_name',
  'confirm_donation', 'donation_payment', 'await_donation_payment',
];

/**
 * The generic admin query route filters in the database, so counts and limits
 * stay right; the ids go into the request. Past this many ids it refuses
 * (503) rather than risk an over-long request or a partial filter.
 */
export const MAX_QUERY_FILTER_IDS = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Below PostgREST's 1,000-row cap, so a short page always means the last page.
const SCOPE_PAGE = 500;

/** Every id from a paged read of one column. A failed read throws. */
async function allIds(read: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>, column: string): Promise<string[]> {
  const out: string[] = [];
  for (let from = 0; ; from += SCOPE_PAGE) {
    const result = await read(from, from + SCOPE_PAGE - 1);
    if (result.error || !Array.isArray(result.data)) throw new Error('giving scope read failed');
    for (const row of result.data as Array<Record<string, unknown>>) {
      const id = row[column];
      if (typeof id !== 'string' || !UUID.test(id)) throw new Error('giving scope id is not a uuid');
      out.push(id);
    }
    if (result.data.length < SCOPE_PAGE) return out;
  }
}

/**
 * What the generic query route leaves out for roles that do not see Giving:
 * - `shops`: Giving-category shops (every row of theirs);
 * - `givingServices`: giving services at other shops (their bookings and
 *   recurring subscriptions are donations);
 * - `crowdfundingShops`: other shops that have, or ever had, crowdfunding (a
 *   crowdfunding capability row, on or off, or any campaign, deleted ones
 *   too), where a `type='payment'` notification with no booking is a donation
 *   notice (send-confirmation.ts writes those with no booking, metadata or
 *   link). Switching crowdfunding off does not bring old notices back.
 * Throws when a read fails or the ids go past MAX_QUERY_FILTER_IDS.
 */
export async function givingQueryScope(db: Db, need: { services: boolean; crowdfunding: boolean }) {
  const shops = await allIds((a, b) => db.from('businesses').select('id').in('category', [...GIVING_CATEGORIES]).order('id').range(a, b), 'id');
  const atGivingShop = new Set(shops);
  const givingServices = need.services
    ? (await allServices(db)).filter(s => !atGivingShop.has(s.business_id)).map(s => s.id)
    : [];
  const crowdfundingShops = need.crowdfunding
    ? [...new Set([
      ...await allIds((a, b) => db.from('business_capabilities').select('business_id').eq('capability', 'crowdfunding').order('business_id').range(a, b), 'business_id'),
      ...await allIds((a, b) => db.from('campaigns').select('business_id').order('business_id').range(a, b), 'business_id'),
    ])].filter(id => !atGivingShop.has(id))
    : [];
  if (shops.length + givingServices.length + crowdfundingShops.length > MAX_QUERY_FILTER_IDS) throw new Error('giving scope too large');
  return { shops, givingServices, crowdfundingShops };
}

async function allServices(db: Db): Promise<Array<{ id: string; business_id: string }>> {
  const out: Array<{ id: string; business_id: string }> = [];
  for (let from = 0; ; from += SCOPE_PAGE) {
    const result = await db.from('services').select('id,business_id').eq('service_type', 'giving').order('id').range(from, from + SCOPE_PAGE - 1);
    if (result.error || !Array.isArray(result.data)) throw new Error('giving services read failed');
    for (const s of result.data as Array<{ id: string; business_id: string }>) {
      if (!UUID.test(s.id)) throw new Error('giving service id is not a uuid');
      out.push(s);
    }
    if (result.data.length < SCOPE_PAGE) return out;
  }
}
