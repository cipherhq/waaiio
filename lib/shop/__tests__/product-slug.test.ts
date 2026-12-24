/**
 * #1550 product slug generation: slugify, per-business dedup (-2, -3) and the empty-after-strip
 * fallback. Pure helpers, so the rules are tested directly (generation runs at product create).
 */
import { describe, it, expect } from 'vitest';
import { slugifyProductName, pickUniqueSlug, allocateProductSlugs, EMPTY_SLUG_BASE } from '../product-slug';

describe('slugifyProductName', () => {
  it('lowercases, turns spaces and punctuation into single hyphens, trims', () => {
    expect(slugifyProductName('Rose Oud')).toBe('rose-oud');
    expect(slugifyProductName('  Rose   Oud!! ')).toBe('rose-oud');
    expect(slugifyProductName('Oud (50ml) — Deluxe')).toBe('oud-50ml-deluxe');
    expect(slugifyProductName('Café / Crème')).toBe('cafe-creme'); // accents transliterated to ASCII
  });

  it('is empty when nothing usable remains (caller substitutes a fallback)', () => {
    expect(slugifyProductName('')).toBe('');
    expect(slugifyProductName('🔥🔥')).toBe('');
    expect(slugifyProductName('!!! ---')).toBe('');
  });
});

describe('pickUniqueSlug', () => {
  it('returns the base when free, then -2, -3 on collision within the business', () => {
    const taken = new Set<string>();
    expect(pickUniqueSlug('Rose Oud', taken)).toBe('rose-oud');
    expect(pickUniqueSlug('Rose Oud', taken)).toBe('rose-oud-2');
    expect(pickUniqueSlug('Rose Oud', taken)).toBe('rose-oud-3');
  });

  it('respects slugs already taken (e.g. stored in the shop)', () => {
    const taken = new Set<string>(['rose-oud']);
    expect(pickUniqueSlug('Rose Oud', taken)).toBe('rose-oud-2');
  });

  it('falls back to a non-empty base for a name that slugifies to nothing, still deduped', () => {
    const taken = new Set<string>();
    expect(pickUniqueSlug('🔥', taken)).toBe(EMPTY_SLUG_BASE);
    expect(pickUniqueSlug('###', taken)).toBe(`${EMPTY_SLUG_BASE}-2`);
  });
});

describe('allocateProductSlugs', () => {
  function fakeClient(existing: Array<{ slug: string | null }>) {
    const calls: Array<{ table: string; col?: string; val?: unknown }> = [];
    const client = {
      from(table: string) {
        calls.push({ table });
        return {
          select() { return this; },
          eq(col: string, val: unknown) { calls.push({ table, col, val }); return Promise.resolve({ data: existing, error: null }); },
        };
      },
    };
    return { client, calls };
  }

  it('dedups within one batch and against what the shop already stores, scoped to the business', async () => {
    const { client, calls } = fakeClient([{ slug: 'rose-oud' }]);
    const out = await allocateProductSlugs(client as never, 'biz-1', [
      { name: 'Rose Oud' }, { name: 'Rose Oud' }, { name: 'Amber Musk' },
    ]);
    expect(out.map((p) => p.slug)).toEqual(['rose-oud-2', 'rose-oud-3', 'amber-musk']);
    // the read was scoped to this business
    expect(calls.some((c) => c.col === 'business_id' && c.val === 'biz-1')).toBe(true);
  });

  it('the same name in a different shop is allowed (per-business uniqueness)', async () => {
    const { client } = fakeClient([]); // a different business has no rows here
    const out = await allocateProductSlugs(client as never, 'biz-2', [{ name: 'Rose Oud' }]);
    expect(out[0].slug).toBe('rose-oud');
  });

  it('throws on a read error so the caller fails closed (never inserts a product with no slug)', async () => {
    const client = { from() { return { select() { return this; }, eq() { return Promise.resolve({ data: null, error: { message: 'boom' } }); } }; } };
    await expect(allocateProductSlugs(client as never, 'biz-1', [{ name: 'X' }])).rejects.toThrow();
  });

  it('returns an empty array without reading when there is nothing to insert', async () => {
    const { client, calls } = fakeClient([]);
    expect(await allocateProductSlugs(client as never, 'biz-1', [])).toEqual([]);
    expect(calls).toEqual([]);
  });
});
