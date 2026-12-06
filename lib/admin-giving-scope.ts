import type { createServiceClient } from '@/lib/supabase/service';
import { chunk } from '@/lib/admin-paid-summary';

/**
 * Giving (donations) on admin read routes (Owner decision 2026-12-06, "Yes,
 * block on server"): support and operations never get Giving-category payments
 * or donor details from an admin read route; admin and finance are unchanged.
 *
 * Giving-category shops are the categories the admin pages already hid in the
 * browser (Payments.tsx, Bookings.tsx); the rule now holds on the server.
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
