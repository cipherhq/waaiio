import PDFDocument from 'pdfkit';
import { formatCurrency, formatCurrencyCode, type CountryCode } from '@/lib/constants';
import { WAAIIO_WORDMARK_PNG, WAAIIO_WORDMARK_ASPECT } from './brand-assets';
import { loadBusinessLogo } from './merchant-image';
import { buildReceiptTax, type ReceiptTaxSource } from '@/lib/tax/receipt';
import { withPdfSafeText } from './pdf-safe-text';

// ── Types ──

/** One bought item (#889). Amounts are in the same unit as `amount`. */
export interface ReceiptLineItem {
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface ReceiptData {
  businessName: string;
  referenceCode: string;
  date: string;
  serviceName: string;
  amount: number;
  paymentStatus: string;
  customerName: string;
  customerPhone: string;
  countryCode: CountryCode;
  whitelabel?: boolean;
  logoUrl?: string;
  subtotal?: number;
  fees?: number;
  paymentMethod?: string;
  currencyCode?: string;
  /** #889: what was bought. Omitted or empty = no item table. */
  items?: ReceiptLineItem[];
  /**
   * #889 deposit: the full price and what is still owed. Shown only when balanceDue > 0;
   * `amount` is then the amount paid now.
   */
  totalDue?: number;
  balanceDue?: number;
  /** Immutable sale terms and, when known, the saved allocations for this payment. */
  tax?: ReceiptTaxSource;
  /** Slice 5B: deterministic Waaiio-owned labels selected by the caller's authorized language. */
  labels?: import('./localize-pdf').ReceiptPdfLabels;
}

/** A5 has room for this many item rows; the rest are summarised as "+N more". */
export const RECEIPT_MAX_ITEM_ROWS = 6;

export interface HistoryRow {
  date: string;
  serviceName: string;
  businessName: string;
  referenceCode: string;
  amount: number;
  status: string;
}

export interface HistoryData {
  customerName: string;
  customerPhone: string;
  countryCode: CountryCode;
  rows: HistoryRow[];
  whitelabel?: boolean;
  labels?: import('./localize-pdf').HistoryPdfLabels;
}

const BRAND_PURPLE = '#6C2BD9';
const BRAND_PURPLE_LIGHT = '#9F67FF';
const TEXT_PRIMARY = '#1a1a1a';
const TEXT_SECONDARY = '#555555';
const TEXT_MUTED = '#888888';
const DIVIDER = '#e5e5e5';
const BG_LIGHT = '#faf8ff';
const FALLBACK_MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 6) return '***' + digits.slice(-3);
  return digits.slice(0, 3) + '****' + digits.slice(-3);
}

/**
 * Year, month (0-11) and day to show for a receipt date. A date-only value ("YYYY-MM-DD",
 * e.g. a booking's SQL DATE) is a calendar day: JavaScript parses it as UTC midnight, so it
 * is read back in UTC (as formatCalendarDate does), or zones behind UTC show the day before.
 * A full timestamp keeps its existing behaviour: shown in the server's local day.
 */
function calendarParts(iso: string): { year: number; month: number; day: number } | null {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    return { year: d.getUTCFullYear(), month: d.getUTCMonth(), day: d.getUTCDate() };
  }
  return { year: d.getFullYear(), month: d.getMonth(), day: d.getDate() };
}

function formatDate(iso: string, monthShort: readonly string[] = FALLBACK_MONTH_SHORT): string {
  try {
    const p = calendarParts(iso);
    if (!p) return iso;
    const month = monthShort[p.month] || String(p.month + 1);
    return `${month} ${p.day}, ${p.year}`;
  } catch {
    return iso;
  }
}

function localizedStatus(status: string, labels: Record<string, string>): string {
  return labels[status.toLowerCase()] || status;
}

function statusColor(status: string): string {
  const s = status.toLowerCase();
  if (s === 'paid' || s === 'completed' || s === 'confirmed' || s === 'delivered' || s === 'success') return '#22c55e';
  if (s === 'pending') return '#f59e0b';
  if (s === 'cancelled' || s === 'failed' || s === 'refunded') return '#ef4444';
  return BRAND_PURPLE;
}

function fmtAmount(amount: number, countryCode: CountryCode, currencyCode?: string): string {
  if (currencyCode) return formatCurrencyCode(amount, currencyCode);
  return formatCurrency(amount, countryCode);
}

function collectPdfBuffer(doc: PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    doc.on('data', (chunk: Uint8Array) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
}

// ── Single Receipt PDF (A5, Waaiio-branded) ──

export async function generateReceiptPdf(data: ReceiptData): Promise<Buffer> {
  const tax = data.tax ? buildReceiptTax(data.tax, data.amount) : undefined;
  if (tax && data.currencyCode && data.currencyCode !== tax.currency) throw new Error('Receipt currency does not match original tax snapshot');
  const currencyCode = tax?.currency || data.currencyCode;
  const doc: any = withPdfSafeText(new PDFDocument({ size: 'A5', margin: 40 }));
  const bufferPromise = collectPdfBuffer(doc);

  const pageWidth = doc.page.width;
  const pageHeight = doc.page.height;
  const contentWidth = pageWidth - 80;
  const margin = 40;

  doc.rect(0, 0, pageWidth, pageHeight).fillColor(BG_LIGHT).fill();
  doc.rect(0, 0, pageWidth, 5).fillColor(BRAND_PURPLE).fill();
  doc.rect(pageWidth * 0.6, 0, pageWidth * 0.4, 5).fillColor(BRAND_PURPLE_LIGHT).fill();

  let headerY = margin + 8;
  // Same limits as tickets: bucket-only URL, 5 MB cap, re-encoded (WebP works) and downscaled.
  let businessLogo = await loadBusinessLogo(data.logoUrl);

  if (!data.whitelabel) {
    // Owner decision 2026-11-05: Waaiio logo at the top, "Powered by Waaiio" at the bottom.
    const wmH = 24;
    const wmW = wmH * WAAIIO_WORDMARK_ASPECT;
    doc.image(WAAIIO_WORDMARK_PNG, (pageWidth - wmW) / 2, headerY, { width: wmW, height: wmH });
    headerY += wmH + 14;
  } else if (businessLogo) {
    // White-label: no Waaiio branding; the business logo leads the receipt as before.
    try {
      const logoSize = 44;
      doc.image(businessLogo, (pageWidth - logoSize) / 2, headerY, { width: logoSize, height: logoSize, fit: [logoSize, logoSize] });
      headerY += logoSize + 6;
    } catch { /* skip */ }
    businessLogo = null;
  }

  const { DEFAULT_RECEIPT_LABELS } = await import('./localize-pdf');
  const L = data.labels || DEFAULT_RECEIPT_LABELS;

  doc.fontSize(18).font('Helvetica-Bold').fillColor(TEXT_PRIMARY)
    .text(L.title, margin, headerY, { width: contentWidth, align: 'center' });
  headerY += 22;

  doc.fontSize(11).font('Helvetica').fillColor(TEXT_SECONDARY);
  let nameDrawn = false;
  if (businessLogo) {
    // Business's own logo, small, beside its name; the pair is centred. One line only (long names
    // end in "…"), kept inside the margins so it never runs into the status pill below.
    try {
      const size = 18;
      const nameW = Math.min(doc.widthOfString(data.businessName), contentWidth - size - 6);
      const startX = Math.max(margin, (pageWidth - (size + 6 + nameW)) / 2);
      const textX = startX + size + 6;
      doc.image(businessLogo, startX, headerY - 4, { fit: [size, size], align: 'center', valign: 'center' });
      doc.text(data.businessName, textX, headerY, { width: pageWidth - margin - textX, height: 13, ellipsis: true });
      nameDrawn = true;
    } catch { /* name only */ }
  }
  if (!nameDrawn) doc.text(data.businessName, margin, headerY, { width: contentWidth, align: 'center', height: 13, ellipsis: true });
  headerY += 18;

  const sColor = statusColor(data.paymentStatus);
  const statusLabel = localizedStatus(data.paymentStatus, L.statusLabels);
  const statusWidth = doc.widthOfString(statusLabel, { fontSize: 9 }) + 20;
  const statusX = (pageWidth - statusWidth) / 2;
  doc.roundedRect(statusX, headerY, statusWidth, 18, 9).fillColor(sColor).opacity(0.1).fill();
  doc.opacity(1);
  doc.fontSize(9).font('Helvetica-Bold').fillColor(sColor)
    .text(statusLabel, statusX, headerY + 4, { width: statusWidth, align: 'center' });
  headerY += 28;

  doc.moveTo(margin, headerY).lineTo(pageWidth - margin, headerY).strokeColor(DIVIDER).lineWidth(0.5).stroke();

  let y = headerY + 14;
  const labelX = margin;
  const valueX = margin + 100;
  const lineHeight = 22;

  const detailRows: [string, string][] = [
    [L.lblReference, data.referenceCode],
    [L.lblDate, formatDate(data.date, L.monthShort)],
    [L.lblService, data.serviceName],
    [L.lblCustomer, data.customerName],
    [L.lblPhone, maskPhone(data.customerPhone)],
  ];
  if (data.paymentMethod) detailRows.push([L.lblPayment, data.paymentMethod]);

  for (const [label, value] of detailRows) {
    doc.fontSize(8).font('Helvetica-Bold').fillColor(TEXT_MUTED).text(label.toUpperCase(), labelX, y);
    doc.fontSize(10).font('Helvetica').fillColor(TEXT_PRIMARY).text(value, valueX, y, { width: contentWidth - (valueX - labelX) });
    y += lineHeight;
  }

  y += 6;
  doc.moveTo(margin, y).lineTo(pageWidth - margin, y).strokeColor(DIVIDER).lineWidth(0.5).stroke();
  y += 12;

  // #889: item table (Description / Qty / Unit price / Amount), one line per item.
  const items = (tax?.items || data.items || []).filter((item) => item && item.name && item.quantity > 0);
  if (items.length > 0) {
    const descW = 128;
    const qtyX = margin + 132;
    const qtyW = 32;
    const unitX = margin + 168;
    const unitW = 82;
    const amountX = margin + 254;
    const amountW = contentWidth - 254;
    // Numbers and headers never wrap into the next row: the font shrinks until the text fits.
    const fitRight = (text: string, x: number, w: number, size: number) => {
      let fs = size;
      doc.fontSize(fs);
      while (fs > 5 && doc.widthOfString(text) > w) { fs -= 0.5; doc.fontSize(fs); }
      doc.text(text, x, y, { width: w, align: 'right', lineBreak: false });
      doc.fontSize(size);
    };
    doc.fontSize(7).font('Helvetica-Bold').fillColor(TEXT_MUTED);
    doc.text(L.colDescription.toUpperCase(), labelX, y, { width: descW, height: 9, ellipsis: true });
    fitRight(L.colQty.toUpperCase(), qtyX, qtyW, 7);
    fitRight(L.colUnitPrice.toUpperCase(), unitX, unitW, 7);
    fitRight(L.colAmount.toUpperCase(), amountX, amountW, 7);
    y += 14;
    doc.fontSize(9).font('Helvetica').fillColor(TEXT_PRIMARY);
    for (const item of items.slice(0, RECEIPT_MAX_ITEM_ROWS)) {
      doc.text(item.name, labelX, y, { width: descW, height: 11, ellipsis: true });
      fitRight(String(item.quantity), qtyX, qtyW, 9);
      fitRight(fmtAmount(item.unitPrice, data.countryCode, currencyCode), unitX, unitW, 9);
      fitRight(fmtAmount(item.lineTotal, data.countryCode, currencyCode), amountX, amountW, 9);
      y += 15;
    }
    if (items.length > RECEIPT_MAX_ITEM_ROWS) {
      // A number only, so it needs no translation.
      doc.fontSize(8).fillColor(TEXT_MUTED).text(`+${items.length - RECEIPT_MAX_ITEM_ROWS} …`, labelX, y, { width: descW });
      y += 14;
    }
    y += 4;
    doc.moveTo(margin, y).lineTo(pageWidth - margin, y).strokeColor(DIVIDER).lineWidth(0.5).stroke();
    y += 12;
  }

  // Keep the totals on the page, above the footer.
  if (y + 90 > pageHeight - margin - 24) {
    doc.addPage();
    doc.rect(0, 0, pageWidth, pageHeight).fillColor(BG_LIGHT).fill();
    y = margin;
  }

  if (tax) {
    const taxRows: Array<[string, number | undefined]> = [
      ['Full sale before tax', tax.netAmount],
      ...tax.groups.map(group => [group.label, group.taxAmount] as [string, number]),
      ['Full sale tax', tax.taxAmount],
      ['Full sale including tax', tax.grossAmount],
      ...(tax.taxCollected !== undefined ? [['Tax in amount paid', tax.taxCollected] as [string, number]] : []),
    ];
    for (const [label, value] of taxRows) {
      doc.fontSize(8).font('Helvetica');
      const rowHeight = Math.max(lineHeight, doc.heightOfString(label, { width: 205 }) + 8);
      if (y + rowHeight + 100 > pageHeight - margin - 24) {
        doc.addPage(); doc.rect(0, 0, pageWidth, pageHeight).fillColor(BG_LIGHT).fill(); y = margin;
      }
      doc.fontSize(8).font('Helvetica').fillColor(TEXT_SECONDARY).text(label, labelX, y, { width: 205 });
      doc.text(fmtAmount(value!, data.countryCode, currencyCode), margin + 210, y, { width: contentWidth - 210, align: 'right', lineBreak: false });
      y += rowHeight;
    }
    if (tax.taxCollected === undefined) {
      doc.fontSize(8).fillColor(TEXT_MUTED).text('Tax breakdown describes the full sale; collected tax is not available.', labelX, y, { width: contentWidth });
      y += lineHeight * 2;
    }
    if (data.tax?.refundsApplied) {
      doc.fontSize(8).fillColor(TEXT_MUTED).text('Amount paid and collected tax are net of completed refunds.', labelX, y, { width: contentWidth });
      y += lineHeight * 2;
    }
  }

  if (tax && y + 110 > pageHeight - margin - 24) {
    doc.addPage(); doc.rect(0, 0, pageWidth, pageHeight).fillColor(BG_LIGHT).fill(); y = margin;
  }

  if (data.subtotal !== undefined && !tax) {
    doc.fontSize(10).font('Helvetica').fillColor(TEXT_SECONDARY).text(L.lblSubtotal, labelX, y);
    doc.text(fmtAmount(data.subtotal, data.countryCode, currencyCode), valueX + 60, y, { width: 100, align: 'right' });
    y += lineHeight;
  }
  if (data.fees !== undefined && data.fees > 0) {
    doc.fontSize(10).font('Helvetica').fillColor(TEXT_SECONDARY).text(L.lblFees, labelX, y);
    doc.text(fmtAmount(data.fees, data.countryCode, currencyCode), valueX + 60, y, { width: 100, align: 'right' });
    y += lineHeight;
  }

  if (data.subtotal !== undefined || (data.fees !== undefined && data.fees > 0)) {
    doc.moveTo(margin + 80, y - 4).lineTo(pageWidth - margin, y - 4).strokeColor(DIVIDER).lineWidth(0.5).stroke();
    y += 4;
  }
  // #889 deposit: Total (full price), then Amount paid (this payment), then Balance due.
  const showBalance = data.totalDue !== undefined && data.balanceDue !== undefined && data.balanceDue > 0;
  if (showBalance) {
    doc.fontSize(10).font('Helvetica').fillColor(TEXT_SECONDARY).text(L.lblTotal, labelX, y);
    doc.text(fmtAmount(data.totalDue!, data.countryCode, currencyCode), valueX + 40, y, { width: 120, align: 'right' });
    y += lineHeight;
  }
  doc.fontSize(12).font('Helvetica-Bold').fillColor(TEXT_PRIMARY).text(showBalance || tax?.partial ? L.lblAmountPaid : L.lblTotal, labelX, y);
  doc.fontSize(14).font('Helvetica-Bold').fillColor(BRAND_PURPLE)
    .text(fmtAmount(data.amount, data.countryCode, currencyCode), valueX + 40, y - 2, { width: 120, align: 'right' });
  if (showBalance) {
    y += lineHeight + 4;
    doc.fontSize(10).font('Helvetica').fillColor(TEXT_SECONDARY).text(L.lblBalanceDue, labelX, y);
    doc.text(fmtAmount(data.balanceDue!, data.countryCode, currencyCode), valueX + 40, y, { width: 120, align: 'right' });
  }

  if (!data.whitelabel) {
    const footerY = pageHeight - margin - 10;
    doc.moveTo(margin, footerY - 12).lineTo(pageWidth - margin, footerY - 12).strokeColor(DIVIDER).lineWidth(0.5).stroke();
    doc.fontSize(7).font('Helvetica').fillColor('#bbbbbb')
      .text(`${L.footer}  ·  waaiio.com`, margin, footerY, { width: contentWidth, align: 'center' });
  }

  doc.end();
  return bufferPromise;
}

// ── Transaction History PDF (A4, table layout) ──

export async function generateHistoryPdf(data: HistoryData): Promise<Buffer> {
  const { DEFAULT_HISTORY_LABELS } = await import('./localize-pdf');
  const HL = data.labels || DEFAULT_HISTORY_LABELS;

  const doc: any = withPdfSafeText(new PDFDocument({ size: 'A4', margin: 40 }));
  const bufferPromise = collectPdfBuffer(doc);
  const pageWidth = doc.page.width;
  const contentWidth = pageWidth - 80;
  const rows = data.rows.slice(0, 50);

  doc.rect(0, 0, pageWidth, doc.page.height).fillColor('#fefefe').fill();
  doc.rect(0, 0, pageWidth, 4).fillColor(BRAND_PURPLE).fill();

  doc.fontSize(18).font('Helvetica-Bold').fillColor(TEXT_PRIMARY)
    .text(HL.title, 40, 44, { width: contentWidth, align: 'center' });
  doc.fontSize(10).font('Helvetica').fillColor(TEXT_SECONDARY)
    .text(`${data.customerName}  ·  ${maskPhone(data.customerPhone)}`, 40, 68, { width: contentWidth, align: 'center' });
  doc.fontSize(9).font('Helvetica').fillColor(TEXT_MUTED)
    .text(`${HL.lblGenerated} ${formatDate(new Date().toISOString(), HL.monthShort)}`, 40, 83, { width: contentWidth, align: 'center' });

  let y = 108;
  const cols = {
    date: { x: 40, w: 75 }, service: { x: 115, w: 130 }, business: { x: 245, w: 110 },
    ref: { x: 355, w: 75 }, amount: { x: 430, w: 70 }, status: { x: 500, w: 55 },
  };

  doc.rect(40, y - 3, contentWidth, 18).fillColor(BRAND_PURPLE).opacity(0.06).fill();
  doc.opacity(1).fillColor(TEXT_SECONDARY).fontSize(8).font('Helvetica-Bold');
  doc.text(HL.colDate, cols.date.x, y, { width: cols.date.w });
  doc.text(HL.colService, cols.service.x, y, { width: cols.service.w });
  doc.text(HL.colBusiness, cols.business.x, y, { width: cols.business.w });
  doc.text(HL.colRef, cols.ref.x, y, { width: cols.ref.w });
  doc.text(HL.colAmount, cols.amount.x, y, { width: cols.amount.w, align: 'right' });
  doc.text(HL.colStatus, cols.status.x, y, { width: cols.status.w });
  y += 20;

  const rowHeight = 18;
  let totalAmount = 0;
  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx];
    if (y + rowHeight > doc.page.height - 60) { doc.addPage(); y = 40; }
    if (idx % 2 === 1) doc.rect(40, y - 3, contentWidth, rowHeight).fillColor('#faf8ff').fill();

    doc.fillColor(TEXT_PRIMARY).fontSize(8).font('Helvetica');
    doc.text(formatDate(row.date, HL.monthShort), cols.date.x, y, { width: cols.date.w });
    doc.text(row.serviceName.slice(0, 25), cols.service.x, y, { width: cols.service.w });
    doc.text(row.businessName.slice(0, 20), cols.business.x, y, { width: cols.business.w });
    doc.text(row.referenceCode || '-', cols.ref.x, y, { width: cols.ref.w });
    doc.text(formatCurrency(row.amount, data.countryCode), cols.amount.x, y, { width: cols.amount.w, align: 'right' });
    doc.fillColor(statusColor(row.status));
    doc.text(localizedStatus(row.status, HL.statusLabels), cols.status.x, y, { width: cols.status.w });
    totalAmount += row.amount;
    y += rowHeight;
  }

  y += 10;
  if (y + 40 > doc.page.height - 40) { doc.addPage(); y = 40; }
  doc.moveTo(40, y).lineTo(pageWidth - 40, y).strokeColor(DIVIDER).lineWidth(0.5).stroke();
  y += 10;
  doc.fillColor(TEXT_PRIMARY).fontSize(10).font('Helvetica-Bold').text(`${HL.lblTotalTransactions} ${rows.length}`, 40, y);
  doc.fillColor(BRAND_PURPLE).text(`${HL.lblTotal} ${formatCurrency(totalAmount, data.countryCode)}`, 300, y, { width: contentWidth - 260, align: 'right' });

  if (!data.whitelabel) {
    y += 30;
    doc.fontSize(7).font('Helvetica').fillColor('#bbbbbb').text(`${HL.footer}  ·  waaiio.com`, 40, y, { width: contentWidth, align: 'center' });
  }

  doc.end();
  return bufferPromise;
}

// ── Annual Statement PDF (A4, grouped by month) ──

export interface AnnualStatementData {
  customerName: string;
  customerPhone: string;
  countryCode: CountryCode;
  year: number;
  businessName?: string;
  rows: HistoryRow[];
  whitelabel?: boolean;
  labels?: import('./localize-pdf').AnnualStatementPdfLabels;
}

export async function generateAnnualStatementPdf(data: AnnualStatementData): Promise<Buffer> {
  const { DEFAULT_ANNUAL_LABELS } = await import('./localize-pdf');
  const AL = data.labels || DEFAULT_ANNUAL_LABELS;

  const doc: any = withPdfSafeText(new PDFDocument({ size: 'A4', margin: 40 }));
  const bufferPromise = collectPdfBuffer(doc);
  const pageWidth = doc.page.width;
  const contentWidth = pageWidth - 80;

  doc.rect(0, 0, pageWidth, doc.page.height).fillColor('#fefefe').fill();
  doc.rect(0, 0, pageWidth, 4).fillColor(BRAND_PURPLE).fill();

  doc.fontSize(18).font('Helvetica-Bold').fillColor(TEXT_PRIMARY)
    .text(`${AL.title} — ${data.year}`, 40, 44, { width: contentWidth, align: 'center' });

  if (data.businessName) {
    doc.fontSize(11).font('Helvetica').fillColor(TEXT_SECONDARY)
      .text(data.businessName, 40, 68, { width: contentWidth, align: 'center' });
  }

  const subHeaderY = data.businessName ? 85 : 68;
  doc.fontSize(10).font('Helvetica').fillColor(TEXT_SECONDARY)
    .text(`${data.customerName}  ·  ${maskPhone(data.customerPhone)}`, 40, subHeaderY, { width: contentWidth, align: 'center' });
  doc.fontSize(9).font('Helvetica').fillColor(TEXT_MUTED)
    .text(`${AL.lblGenerated} ${formatDate(new Date().toISOString(), AL.monthShort)}`, 40, subHeaderY + 15, { width: contentWidth, align: 'center' });

  const grouped = new Map<number, HistoryRow[]>();
  for (const row of data.rows) {
    const month = calendarParts(row.date)?.month ?? new Date(row.date).getMonth();
    if (!grouped.has(month)) grouped.set(month, []);
    grouped.get(month)!.push(row);
  }
  const sortedMonths = Array.from(grouped.keys()).sort((a, b) => a - b);
  const cols = {
    date: { x: 40, w: 75 }, service: { x: 115, w: 140 }, business: { x: 255, w: 110 },
    ref: { x: 365, w: 70 }, amount: { x: 435, w: 70 }, status: { x: 505, w: 50 },
  };

  let y = subHeaderY + 38;
  let grandTotal = 0;
  const rowHeight = 18;

  for (const monthIdx of sortedMonths) {
    const monthRows = grouped.get(monthIdx)!;
    if (y + 40 > doc.page.height - 60) { doc.addPage(); y = 40; }

    doc.fontSize(12).font('Helvetica-Bold').fillColor(BRAND_PURPLE)
      .text(`${AL.monthNames[monthIdx] || String(monthIdx + 1)} ${data.year}`, 40, y);
    y += 20;

    doc.rect(40, y - 3, contentWidth, 18).fillColor(BRAND_PURPLE).opacity(0.06).fill();
    doc.opacity(1).fillColor(TEXT_SECONDARY).fontSize(8).font('Helvetica-Bold');
    doc.text(AL.colDate, cols.date.x, y, { width: cols.date.w });
    doc.text(AL.colService, cols.service.x, y, { width: cols.service.w });
    doc.text(AL.colBusiness, cols.business.x, y, { width: cols.business.w });
    doc.text(AL.colRef, cols.ref.x, y, { width: cols.ref.w });
    doc.text(AL.colAmount, cols.amount.x, y, { width: cols.amount.w, align: 'right' });
    doc.text(AL.colStatus, cols.status.x, y, { width: cols.status.w });
    y += 20;

    let monthTotal = 0;
    for (let i = 0; i < monthRows.length; i++) {
      const row = monthRows[i];
      if (y + rowHeight > doc.page.height - 60) { doc.addPage(); y = 40; }
      if (i % 2 === 1) doc.rect(40, y - 3, contentWidth, rowHeight).fillColor('#faf8ff').fill();

      doc.fillColor(TEXT_PRIMARY).fontSize(8).font('Helvetica');
      doc.text(formatDate(row.date, AL.monthShort), cols.date.x, y, { width: cols.date.w });
      doc.text(row.serviceName.slice(0, 28), cols.service.x, y, { width: cols.service.w });
      doc.text(row.businessName.slice(0, 20), cols.business.x, y, { width: cols.business.w });
      doc.text(row.referenceCode || '-', cols.ref.x, y, { width: cols.ref.w });
      doc.text(formatCurrency(row.amount, data.countryCode), cols.amount.x, y, { width: cols.amount.w, align: 'right' });
      doc.fillColor(statusColor(row.status));
      doc.text(localizedStatus(row.status, AL.statusLabels), cols.status.x, y, { width: cols.status.w });
      monthTotal += row.amount;
      y += rowHeight;
    }

    y += 4;
    doc.fillColor(TEXT_PRIMARY).fontSize(9).font('Helvetica-Bold')
      .text(`${AL.lblSubtotal} ${formatCurrency(monthTotal, data.countryCode)}`, 40, y, { width: contentWidth, align: 'right' });
    y += 20;
    grandTotal += monthTotal;
  }

  if (y + 60 > doc.page.height - 40) { doc.addPage(); y = 40; }
  doc.moveTo(40, y).lineTo(pageWidth - 40, y).strokeColor(DIVIDER).lineWidth(0.5).stroke();
  y += 12;
  doc.fillColor(TEXT_PRIMARY).fontSize(11).font('Helvetica-Bold').text(`${AL.lblTotalTransactions} ${data.rows.length}`, 40, y);
  doc.fillColor(BRAND_PURPLE).text(`${AL.lblGrandTotal} ${formatCurrency(grandTotal, data.countryCode)}`, 300, y, { width: contentWidth - 260, align: 'right' });

  y += 25;
  doc.fontSize(8).font('Helvetica').fillColor(TEXT_MUTED)
    .text(AL.taxDisclaimer, 40, y, { width: contentWidth, align: 'center' });

  if (!data.whitelabel) {
    y += 25;
    doc.fontSize(7).font('Helvetica').fillColor('#bbbbbb')
      .text(`${AL.footer}  ·  waaiio.com`, 40, y, { width: contentWidth, align: 'center' });
  }

  doc.end();
  return bufferPromise;
}
