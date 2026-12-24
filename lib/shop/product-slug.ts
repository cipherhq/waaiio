/**
 * Stable, human-readable per-shop product slugs for the web shop URL /s/<store>/<slug>
 * (Owner decision 2026-12-24, issue #1550).
 *
 * The slug is generated once when the product is created and never recomputed, so renaming a
 * product keeps its old link working. It is unique per business (not globally): the same name in
 * two different shops is fine; the same name twice in one shop gets -2, -3, … .
 *
 * This mirrors the business-slug pattern (`generateSlug` + `allocateUnique` in
 * `lib/onboarding/provision-business.ts`), but products need ASCII transliteration and
 * leading/trailing-hyphen trimming that `generateSlug` does not do, a per-business (not global)
 * uniqueness scope, and the -2 (not -02) collision style — so this is its own small helper.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

/** Fallback base when a name slugifies to nothing (e.g. an all-emoji name). Never empty. */
export const EMPTY_SLUG_BASE = 'item';

/**
 * Slugify a product name: lowercase, transliterate accents to ASCII, turn every run of other
 * characters into a single hyphen, and trim leading/trailing hyphens. Returns '' when nothing
 * usable remains (the caller substitutes EMPTY_SLUG_BASE).
 */
export function slugifyProductName(name: string): string {
  return (name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // drop combining accents left by NFKD (é -> e)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-') // any run of non-alphanumerics becomes one hyphen
    .replace(/^-+|-+$/g, ''); // trim leading/trailing hyphens
}

/**
 * Pick a slug for `name` that is not already in `taken`, appending -2, -3, … on collision.
 * The chosen slug is added to `taken`, so repeated calls (e.g. a CSV batch of same-named rows)
 * stay distinct. Pure apart from mutating the set it is given.
 */
export function pickUniqueSlug(name: string, taken: Set<string>): string {
  const base = slugifyProductName(name) || EMPTY_SLUG_BASE;
  let candidate = base;
  let n = 1;
  while (taken.has(candidate)) {
    n += 1;
    candidate = `${base}-${n}`;
  }
  taken.add(candidate);
  return candidate;
}

/**
 * Assign a unique slug to each item being created for one business. Reads the business's existing
 * product slugs once, then allocates in order so a batch never collides with itself or with what
 * is already stored. The unique index on (business_id, slug) is the final guard against a race.
 *
 * Returns the same items with a `slug` added. On a read error it throws, so callers fail closed
 * rather than inserting products with no slug.
 */
export async function allocateProductSlugs<T extends { name: string }>(
  client: SupabaseClient,
  businessId: string,
  items: T[],
): Promise<Array<T & { slug: string }>> {
  if (items.length === 0) return [];
  const { data, error } = await client
    .from('products')
    .select('slug')
    .eq('business_id', businessId);
  if (error) throw new Error('Could not read existing product slugs');
  const taken = new Set<string>(
    (data || [])
      .map((r) => (r as { slug: string | null }).slug)
      .filter((s): s is string => typeof s === 'string' && s.length > 0),
  );
  return items.map((item) => ({ ...item, slug: pickUniqueSlug(item.name, taken) }));
}
