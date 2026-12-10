/**
 * Rider offer content (Owner 2026-12-10): the areas a rider sees before Accept and the map links after it.
 * Areas never carry a house number; map links are Google Maps search URLs built from the address text
 * (no key, no request from our side, nothing stored).
 */

const HOUSE_PART = /^(?:(?:no\.?|number|plot|house|flat|block|blk|apt|apartment|suite|unit|#)\s*)?\d+[a-z]?(?:\s*[-/]\s*\d+[a-z]?)?\b[\s,.:-]*/i;

/** "12 Admiralty Way, Lekki Phase 1, Lagos" → "Admiralty Way, Lekki Phase 1". Null when nothing is left. */
export function areaFromAddress(address: string | null | undefined): string | null {
  const parts = (address ?? '').replace(/\s+/g, ' ').split(',').map(p => p.trim()).filter(Boolean);
  const kept: string[] = [];
  for (const part of parts) {
    let p = part;
    for (let i = 0; i < 3 && HOUSE_PART.test(p); i++) p = p.replace(HOUSE_PART, '').trim();
    if (p && /[a-z]/i.test(p)) kept.push(p);
    if (kept.length === 2) break;
  }
  const area = Array.from(kept.join(', ')).slice(0, 80).join('').trim();
  return area || null;
}

/** Drop-off area for the offer: the address area, then the zone in brackets; either alone when the other is missing. */
export function dropoffArea(address: string | null | undefined, zone: string | null | undefined): string | null {
  const area = areaFromAddress(address);
  const z = (zone ?? '').trim() || null;
  if (area && z) return `${area} (${z})`;
  return area ?? z;
}

/** Pickup area for the offer: the shop's neighbourhood and city (never its street address). */
export function pickupArea(neighborhood: string | null | undefined, city: string | null | undefined): string | null {
  const parts = [neighborhood, city].map(p => (p ?? '').trim()).filter(Boolean);
  const unique = parts.filter((p, i) => parts.findIndex(q => q.toLowerCase() === p.toLowerCase()) === i);
  return unique.join(', ') || null;
}

/** A Google Maps search link for an address. Null for an empty address. */
export function mapLink(address: string | null | undefined): string | null {
  const a = (address ?? '').replace(/\s+/g, ' ').trim();
  if (!a) return null;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(Array.from(a).slice(0, 300).join(''))}`;
}
