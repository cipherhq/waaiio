/**
 * A date-only value (a booking's SQL DATE, "YYYY-MM-DD") is a calendar day, not an
 * instant. The receipt, history and annual-statement PDFs printed it one day early on
 * a machine behind UTC (reproduced 2026-12-30 on US Eastern: "2026-12-30" printed
 * "Dec 29, 2026"). Each case runs under zones behind and ahead of UTC.
 * Real PDFKit output, read back with pdfjs.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  generateReceiptPdf, generateHistoryPdf, generateAnnualStatementPdf, type ReceiptData,
} from '../receipt-generator';

const squash = (s: string) => s.replace(/\s+/g, '');

async function pdfText(buf: Buffer): Promise<string> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(buf), verbosity: 0 }).promise;
  let text = '';
  for (let p = 1; p <= pdf.numPages; p++) {
    const content = await (await pdf.getPage(p)).getTextContent();
    text += ' ' + content.items.map((i: any) => i.str).join(' ');
  }
  return squash(text);
}

const RECEIPT: ReceiptData = {
  businessName: 'Bolu Salon', referenceCode: 'WA-BK-1234', date: '2026-12-30',
  serviceName: 'Braids', amount: 5500, paymentStatus: 'paid', customerName: 'Chiamaka Obi',
  customerPhone: '+2348012345678', countryCode: 'NG', currencyCode: 'NGN', whitelabel: true,
};

const row = (date: string) => ({
  date, serviceName: 'Braids', businessName: 'Bolu Salon', referenceCode: 'WA-BK-1', amount: 5500, status: 'paid',
});

// Behind UTC (where the bug showed) and ahead of UTC (Nigeria; a far-ahead zone).
const ZONES = ['America/New_York', 'Pacific/Honolulu', 'Africa/Lagos', 'Pacific/Auckland'];

describe.each(ZONES)('date-only values keep their calendar day (TZ=%s)', (zone) => {
  const originalTz = process.env.TZ;
  beforeEach(() => { process.env.TZ = zone; });
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('the process really runs in this zone', () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
  });

  it('receipt prints the booking date as given', async () => {
    const t = await pdfText(await generateReceiptPdf(RECEIPT));
    expect(t).toContain('Dec30,2026');
    expect(t).not.toContain('Dec29,2026');
  });

  it('history prints each date-only row as given', async () => {
    const t = await pdfText(await generateHistoryPdf({
      customerName: 'Chiamaka Obi', customerPhone: '+2348012345678', countryCode: 'NG',
      rows: [row('2026-12-30'), row('2026-01-01')], whitelabel: true,
    }));
    expect(t).toContain('Dec30,2026');
    expect(t).toContain('Jan1,2026');
    expect(t).not.toContain('Dec29,2026');
    expect(t).not.toContain('Dec31,2025');
  });

  it('annual statement files a first-of-month booking under its own month', async () => {
    const t = await pdfText(await generateAnnualStatementPdf({
      customerName: 'Chiamaka Obi', customerPhone: '+2348012345678', countryCode: 'NG', year: 2026,
      rows: [row('2026-03-01')], whitelabel: true,
    }));
    expect(t).toContain('March2026');
    expect(t).toContain('Mar1,2026');
    expect(t).not.toContain('February2026');
    expect(t).not.toContain('Feb28,2026');
  });

  it('a full timestamp is still shown in the local day, as before', async () => {
    // 10:30Z is 00:30 in Honolulu (UTC-10) and 23:30 in Auckland (UTC+13): Dec 30 in every zone here.
    const t = await pdfText(await generateReceiptPdf({ ...RECEIPT, date: '2026-12-30T10:30:00Z' }));
    expect(t).toContain('Dec30,2026');
  });
});

describe('full timestamps are unchanged: still formatted in the local zone', () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('late-evening UTC instant rolls to the next local day ahead of UTC', async () => {
    process.env.TZ = 'Pacific/Auckland';
    const t = await pdfText(await generateReceiptPdf({ ...RECEIPT, date: '2026-12-30T23:30:00Z' }));
    expect(t).toContain('Dec31,2026');
  });

  it('early-morning UTC instant rolls to the previous local day behind UTC', async () => {
    process.env.TZ = 'America/New_York';
    const t = await pdfText(await generateReceiptPdf({ ...RECEIPT, date: '2026-12-30T02:00:00Z' }));
    expect(t).toContain('Dec29,2026');
  });
});
