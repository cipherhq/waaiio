/**
 * Owner report 2026-12-14: a customer who picked English at a shop got the payment confirmation
 * and the PDF receipt in Yoruba, and marked letters broke on the PDF.
 *
 * A) proactive language = active session, then this shop's pick, then English; never the
 *    customer-wide profiles.preferred_response_language.
 * B) PDFs print plain letters (pdfSafeText), no font files.
 * (C, the phrase-book confirmation, is covered in slice-5a-delivery-sequence.test.ts.)
 */
import { describe, it, expect, vi } from 'vitest';
import PDFDocument from 'pdfkit';

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { resolveProactiveLocalization } from '@/lib/payments/proactive-localization';
import { pdfSafeText, isWinAnsi } from '@/lib/pdf/pdf-safe-text';
import { generateReceiptPdf } from '@/lib/pdf/receipt-generator';
import { getPdfLocalizationBundle } from '@/lib/pdf/localize-pdf';

// ── A) resolver: a fake client that answers only the reads the resolver makes ──

const BIZ = 'biz-1';
const PHONE = '2348011112222';

interface Seed {
  tier?: string;
  sessionLang?: string | null;   // _detected_language in an active session at this shop
  shopPick?: string | null;      // customer_profiles.preferred_language at this shop
  profilesLang?: string | null;  // customer-wide profiles.preferred_response_language
}

function fakeDb(seed: Seed) {
  const reads: string[] = [];
  const result = (data: unknown) => ({ data, error: null });
  const from = (table: string) => {
    reads.push(table);
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'or', 'gte', 'order', 'limit', 'in']) q[m] = () => q;
    q.single = async () => result(table === 'businesses' ? { subscription_tier: seed.tier ?? 'business' } : null);
    q.maybeSingle = async () => {
      if (table === 'bot_sessions') return result(seed.sessionLang === undefined ? null : { session_data: { _detected_language: seed.sessionLang } });
      if (table === 'profiles') return result({ id: 'u1', preferred_response_language: seed.profilesLang ?? null });
      return result(null);
    };
    // customer_profiles is awaited straight after .limit(2)
    q.then = (resolve: (v: unknown) => void) => resolve(result(
      table === 'customer_profiles' && seed.shopPick ? [{ phone: `+${PHONE}`, preferred_language: seed.shopPick }] : [],
    ));
    return q;
  };
  return { db: { from } as never, reads };
}

const langFor = async (seed: Seed) => {
  const { db, reads } = fakeDb(seed);
  const { language } = await resolveProactiveLocalization(db, PHONE, BIZ);
  return { language, reads };
};

describe('A) proactive language resolution (Owner decision A, 2026-12-14)', () => {
  it("shop pick 'en' + customer-wide 'yo' → en", async () => {
    expect((await langFor({ shopPick: 'en', profilesLang: 'yo' })).language).toBe('en');
  });

  it("no session, no shop pick, customer-wide 'yo' → en", async () => {
    expect((await langFor({ profilesLang: 'yo' })).language).toBe('en');
  });

  it("active session after a switch to English ('en' stored) + shop pick 'yo' + customer-wide 'yo' → en", async () => {
    expect((await langFor({ sessionLang: 'en', shopPick: 'yo', profilesLang: 'yo' })).language).toBe('en');
  });

  it("shop pick 'yo' → yo", async () => {
    expect((await langFor({ shopPick: 'yo' })).language).toBe('yo');
  });

  it("an active session in 'ig' beats the shop pick 'yo'", async () => {
    expect((await langFor({ sessionLang: 'ig', shopPick: 'yo' })).language).toBe('ig');
  });

  it('a Starter shop gets English even with a shop pick', async () => {
    expect((await langFor({ tier: 'free', shopPick: 'yo' })).language).toBe('en');
  });

  it('never reads the customer-wide profiles table', async () => {
    const { reads } = await langFor({ profilesLang: 'yo' });
    expect(reads).toContain('customer_profiles');
    expect(reads).not.toContain('profiles');
  });
});

// ── B) plain letters on PDFs ──

const SAMPLES: Record<string, string> = {
  yo: 'Ẹ ṣé o! Rìsíìtì ìsanwó yín — Ìyókù owó: ₦5,000. Ọjà Ẹ̀wà ọ̀rẹ́',
  ig: 'Daalụ maka ụgwọ gị! Rịsịt ụgwọ gị. Ọnụ ụgwọ: ₦2,500. Ụbọchị Ọkpụkpụ',
  tw: 'Meda wo ase! Ɛyɛ adwuma. Ɔdwadifo, BERƐ, Ɔpɔn, GH₵120',
  ha: 'Na gode da biyan kuɗinku! Ƙarshe, Ɗan Kano, ƙa’idoji, Sharuɗɗa',
};

const nonWinAnsi = (s: string) => [...s].filter(ch => !isWinAnsi(ch.codePointAt(0)!));

describe('B) pdfSafeText (Owner decision B, 2026-12-14)', () => {
  it.each(Object.entries(SAMPLES))('%s sample: plain letters, no ? and nothing outside WinAnsi', (_lang, text) => {
    const out = pdfSafeText(text);
    expect(out).not.toContain('?');
    expect(nonWinAnsi(out)).toEqual([]);
  });

  it('gives the expected plain letters', () => {
    expect(pdfSafeText('Ẹ̀ ṣé ọ̀rẹ́ Ìsanwó')).toBe('E se ore Isanwo');
    expect(pdfSafeText('Ɛ ɛ Ɔ ɔ Ɗ ɗ Ƙ ƙ')).toBe('E e O o D d K k');
    expect(pdfSafeText('₦5,000 GH₵120 ₦ 300')).toBe('NGN 5,000 GHS 120 NGN 300');
  });

  it('English text is unchanged', () => {
    const english = 'RECEIPT Reference: ABC-123 · Total — $1,250.50 “Thanks” • £20 €5 Powered by Waaiio\nLine 2';
    expect(pdfSafeText(english)).toBe(english);
  });

  it('anything with no plain letter becomes ?', () => {
    expect(pdfSafeText('Hi 😀 中')).toBe('Hi ? ?');
  });
});

describe('B) receipt render with the yo bundle', () => {
  it('every string drawn is WinAnsi-safe and the yo labels print as plain letters', async () => {
    const drawn: string[] = [];
    const spy = vi.spyOn(PDFDocument.prototype as unknown as { text: (...a: unknown[]) => unknown }, 'text')
      .mockImplementation(function (this: unknown, value: unknown) {
        if (typeof value === 'string') drawn.push(value);
        return this;
      });
    try {
      const labels = getPdfLocalizationBundle('yo').receipt;
      const buf = await generateReceiptPdf({
        businessName: 'Ọjà Ẹ̀wà',
        referenceCode: 'REF-1',
        date: '2026-12-14T10:00:00Z',
        serviceName: 'Ìrun dídì',
        amount: 5000,
        paymentStatus: 'paid',
        customerName: 'Adéọlá',
        customerPhone: '+2348011112222',
        countryCode: 'NG',
        labels,
      });
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(drawn.length).toBeGreaterThan(5);
      for (const s of drawn) expect(nonWinAnsi(s), s).toEqual([]);
      expect(drawn).toContain(pdfSafeText(labels.title));
      expect(drawn.some(s => s.includes('Oja Ewa'))).toBe(true);
      expect(drawn.some(s => s.includes('Adeola'))).toBe(true);
      expect(drawn.some(s => s.includes('NGN 5,000'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('renders a real PDF buffer with the yo bundle (no mocks)', async () => {
    const buf = await generateReceiptPdf({
      businessName: 'Ọjà Ẹ̀wà', referenceCode: 'REF-2', date: '2026-12-14T10:00:00Z', serviceName: 'Ìrun dídì',
      amount: 5000, paymentStatus: 'paid', customerName: 'Adéọlá', customerPhone: '+2348011112222', countryCode: 'NG',
      labels: getPdfLocalizationBundle('yo').receipt,
    });
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-');
  });
});
