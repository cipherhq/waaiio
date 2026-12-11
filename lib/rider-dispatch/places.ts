/**
 * Rider offer content (Owner 2026-12-10): the areas a rider sees before Accept and the map links after it.
 * Areas never carry a house number; map links are Google Maps search URLs built from the address text
 * (no key, no request from our side, nothing stored).
 */

const HOUSE_PART = /^(?:(?:no\.?|number|plot|house|flat|block|blk|apt|apartment|suite|unit|#)\s*)?\d+[a-z]?(?:\s*[-/]\s*\d+[a-z]?)?\b[\s,.:-]*/i;
/** A word that marks a home, wherever it stands in an address part ("Flat B", "Admiralty Way Block C"). */
const HOUSE_WORD = /(?:^|[^\p{L}])(?:no|number|plot|house|flat|block|blk|apt|apartment|suite|unit|room|floor|bldg|building|duplex)(?=$|[^\p{L}])|#/iu;
/** A lone letter left at the start after a number was removed ("5-B Admiralty Way" → "B Admiralty Way"). */
const LONE_LETTER = /^\p{L}(?:$|[^\p{L}])/u;
/**
 * Words that point at a person, a home or a way to reach them (reviewers A and B, #1344): titles, "residence",
 * "compound", "gate", "code", "call", contact words and spelled-out numbers.
 */
const PERSONAL_WORD = new RegExp(
  '(?:^|[^\\p{L}])(?:' + [
    'mr', 'mrs', 'miss', 'ms', 'mx', 'chief', 'dr', 'prof', 'engr', 'alhaji', 'alhaja', 'pastor', 'rev', 'sir', 'madam', 'mama', 'baba',
    'residence', 'compound', 'gate', 'code', 'call', 'phone', 'tel', 'contact', 'whatsapp', 'attn', 'care',
    'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen',
    'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty', 'forty', 'fifty', 'hundred',
  ].join('|') + ')(?=$|[^\\p{L}])|[@/]',
  'iu',
);
/** Invisible format and control characters (right-to-left overrides, zero-width marks): never shown to a rider. */
export const stripInvisible = (text: string) => text.replace(/[\p{Cf}\p{Cc}]/gu, ' ');

/**
 * The area a rider may see before Accept: never anything that could identify the customer's home (Owner 2026-12-10).
 * The first comma part (where the house, name and street details are written) is never used; of the rest, only the
 * last two (area, city) are considered, and a part is dropped whole when, after a leading house number is removed,
 * it still has a digit, a house word, a lone house letter, a title or contact word, a spelled-out number, "@" or "/".
 * "12 Admiralty Way, Lekki, Lagos" → "Lekki, Lagos". Null when nothing safe is left (then the offer shows the zone).
 */
export function areaFromAddress(address: string | null | undefined): string | null {
  const parts = stripInvisible(address ?? '').replace(/\s+/g, ' ').split(/[,;]/).map(p => p.trim()).filter(Boolean);
  const kept: string[] = [];
  for (const part of parts.slice(1).slice(-2)) {
    let p = part;
    for (let i = 0; i < 3 && HOUSE_PART.test(p); i++) p = p.replace(HOUSE_PART, '').trim();
    if (!p || !/\p{L}/u.test(p) || /\p{N}/u.test(p) || HOUSE_WORD.test(p) || LONE_LETTER.test(p) || PERSONAL_WORD.test(p)) continue;
    kept.push(p);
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
  const parts = [neighborhood, city].map(p => stripInvisible(p ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const unique = parts.filter((p, i) => parts.findIndex(q => q.toLowerCase() === p.toLowerCase()) === i);
  return unique.join(', ') || null;
}

/** A Google Maps search link for an address. Null for an empty address. */
export function mapLink(address: string | null | undefined): string | null {
  const a = stripInvisible(address ?? '').replace(/\s+/g, ' ').trim();
  if (!a) return null;
  // * _ ~ ( ) are encoded too, so WhatsApp formatting can never cut or restyle the link.
  const query = encodeURIComponent(Array.from(a).slice(0, 300).join('')).replace(/[*_~()!']/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `https://www.google.com/maps/search/?api=1&query=${query}`;
}
