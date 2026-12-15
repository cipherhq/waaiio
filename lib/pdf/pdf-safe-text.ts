/**
 * Plain letters for PDFs drawn with PDFKit's built-in Helvetica (Owner decision B, 2026-12-14).
 *
 * The built-in fonts only know Windows-1252 (WinAnsi). Any other character is written as two
 * bytes and prints as broken glyphs, which is how Yoruba ẹ ọ ṣ and tone marks broke on receipts.
 * The Owner chose plain letters over bundling a font file (an earlier font bundle failed with
 * ENOENT on Vercel; see pdfkit-packaging-config.test.ts), so every drawn string goes through
 * pdfSafeText():
 *   1. NFD, then strip every combining mark (\p{M}):  ẹ̀ → e, ṣ → s, Ìsanwó → Isanwo
 *   2. map letters that have no base letter:          ɛ ɔ ɗ ƙ (and capitals) → e o d k
 *   3. currency signs outside cp1252 become their codes (Owner 2026-12-14): ₦5,000 → NGN 5,000, GH₵120 → GHS 120
 *   4. anything still outside cp1252 → '?'
 * Plain English text is returned unchanged.
 */

const PLAIN_LETTERS: Record<string, string> = {
  'ɛ': 'e', 'Ɛ': 'E',
  'ɔ': 'o', 'Ɔ': 'O',
  'ɗ': 'd', 'Ɗ': 'D',
  'ƙ': 'k', 'Ƙ': 'K',
};

// Currency signs the Helvetica font cannot print (Intl gives ₦ for en-NG and GH₵ for en-GH).
// Owner 2026-12-14: print the currency code instead.
const CURRENCY_CODES: ReadonlyArray<[RegExp, string]> = [
  [/GH₵\s?/g, 'GHS '],
  [/₵\s?/g, 'GHS '],
  [/₦\s?/g, 'NGN '],
];

// The 27 printable characters Windows-1252 places in 0x80–0x9F.
const CP1252_EXTRA = new Set([
  0x20AC, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x017D,
  0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x017E, 0x0178,
]);

/** True when the built-in PDF fonts can print this code point. */
export function isWinAnsi(codePoint: number): boolean {
  return codePoint < 0x80 || (codePoint >= 0xA0 && codePoint <= 0xFF) || CP1252_EXTRA.has(codePoint);
}

export function pdfSafeText(text: string): string {
  if (!text) return text;
  let coded = text;
  for (const [sign, code] of CURRENCY_CODES) coded = coded.replace(sign, code);
  const stripped = coded.normalize('NFD').replace(/\p{M}/gu, '');
  let out = '';
  for (const ch of stripped) {
    const mapped = PLAIN_LETTERS[ch] ?? ch;
    out += isWinAnsi(mapped.codePointAt(0)!) ? mapped : '?';
  }
  return out;
}

type TextDoc = {
  text: (...args: any[]) => unknown;
  widthOfString: (...args: any[]) => number;
  heightOfString: (...args: any[]) => number;
};

/**
 * Route every string a PDFKit document draws or measures through pdfSafeText().
 * Called once on each new document, so labels and merchant data alike are covered
 * and measuring matches what is drawn.
 */
export function withPdfSafeText<T>(doc: T): T {
  const d = doc as unknown as TextDoc;
  for (const method of ['text', 'widthOfString', 'heightOfString'] as const) {
    const original = d[method].bind(d) as (...args: any[]) => any;
    (d as Record<string, unknown>)[method] = (value: unknown, ...rest: unknown[]) =>
      original(typeof value === 'string' ? pdfSafeText(value) : value, ...rest);
  }
  return doc;
}
