import PDFDocument from 'pdfkit';
import type { TaxSnapshot } from '@/lib/tax/calculation';
import { buildReceiptTax } from '@/lib/tax/receipt';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { withPdfSafeText } from './pdf-safe-text';

export interface InvoicePdfData {
  businessName: string;
  referenceCode: string;
  issueDate: string;
  dueDate: string | null;
  customerName: string;
  customerPhone: string | null;
  customerEmail: string | null;
  customerAddress: string | null;
  items: Array<{
    description: string;
    quantity: number;
    unitPrice: number;
    amount: number;
  }>;
  taxSnapshot?: TaxSnapshot | null;
  subtotal: number;
  taxRate: number;
  taxAmount: number;
  discountType: string | null;
  discountValue: number;
  discountAmount: number;
  totalAmount: number;
  amountPaid: number;
  currency: string;
  notes: string | null;
  terms: string | null;
  status: string;
  countryCode: CountryCode;
  whitelabel?: boolean;
  logoUrl?: string | null;
  /** Slice 5B: pre-translated Waaiio-owned labels */
  labels?: import('./localize-pdf').InvoicePdfLabels;
}

function collectPdfBuffer(doc: PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    doc.on('data', (chunk: Uint8Array) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  } catch {
    return iso;
  }
}

function fmtCurrency(amount: number, countryCode: CountryCode, currency?: string): string {
  if (currency) return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);
  return formatCurrency(amount, countryCode);
}

export async function generateInvoicePdf(data: InvoicePdfData): Promise<Buffer> {
  const tax = data.taxSnapshot ? buildReceiptTax({ snapshot: data.taxSnapshot }, 0) : undefined;
  if (tax && (tax.currency !== data.currency || tax.grossAmount !== data.totalAmount)) throw new Error('Invoice tax terms mismatch');
  const money = (amount: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: data.currency }).format(amount);
  const { DEFAULT_INVOICE_LABELS: INV_DEFAULTS } = await import('./localize-pdf');
  const IL = data.labels || INV_DEFAULTS;

  const margin = 50;
  const doc = withPdfSafeText(new PDFDocument({ size: 'A4', margin }));
  const bufferPromise = collectPdfBuffer(doc);

  const pageWidth = doc.page.width;
  const contentWidth = pageWidth - margin * 2;

  // ── Header ──
  let logoOffset = 0;

  if (data.logoUrl) {
    try {
      const logoRes = await fetch(data.logoUrl);
      if (logoRes.ok) {
        const logoBuffer = Buffer.from(await logoRes.arrayBuffer());
        (doc as any).image(logoBuffer, margin, margin, { width: 40, height: 40 });
        logoOffset = 50; // logo width + spacing
      }
    } catch {
      // Logo fetch failed — fall back to text-only header
    }
  }

  doc.fontSize(24).font('Helvetica-Bold').fillColor('#333333')
    .text(IL.title, margin + logoOffset, margin, { width: contentWidth - logoOffset, align: 'left' });

  doc.fontSize(11).font('Helvetica-Bold').fillColor('#555555')
    .text(data.businessName, margin + logoOffset, margin + 30);

  // Reference + dates on right
  const headerRightX = pageWidth - margin - 180;
  doc.fontSize(9).font('Helvetica').fillColor('#666666');
  doc.text(`${IL.lblRef}: ${data.referenceCode}`, headerRightX, margin, { width: 180, align: 'right' });
  doc.text(`${IL.lblIssueDate}: ${formatDate(data.issueDate)}`, headerRightX, margin + 14, { width: 180, align: 'right' });
  doc.text(`${IL.lblDueDate}: ${formatDate(data.dueDate)}`, headerRightX, margin + 28, { width: 180, align: 'right' });

  if (data.status === 'paid') {
    doc.fontSize(12).font('Helvetica-Bold').fillColor('#16a34a')
      .text(IL.lblPaid, headerRightX, margin + 46, { width: 180, align: 'right' });
  }

  // Divider
  let y = margin + 65;
  doc.moveTo(margin, y).lineTo(pageWidth - margin, y).strokeColor('#e5e5e5').stroke();

  // ── Bill To ──
  y += 15;
  doc.fontSize(9).font('Helvetica-Bold').fillColor('#999999')
    .text(IL.lblBillTo, margin, y);
  y += 14;
  doc.fontSize(10).font('Helvetica-Bold').fillColor('#333333')
    .text(data.customerName, margin, y);
  y += 15;

  doc.fontSize(9).font('Helvetica').fillColor('#555555');
  if (data.customerPhone) { doc.text(data.customerPhone, margin, y); y += 13; }
  if (data.customerEmail) { doc.text(data.customerEmail, margin, y); y += 13; }
  if (data.customerAddress) { doc.text(data.customerAddress, margin, y, { width: 300 }); y += 13; }

  y += 10;

  // ── Line Items Table ──
  const colX = {
    num: margin,
    desc: margin + 30,
    qty: margin + contentWidth - 210,
    price: margin + contentWidth - 140,
    amount: margin + contentWidth - 70,
  };
  const colW = {
    num: 25,
    desc: contentWidth - 250,
    qty: 65,
    price: 70,
    amount: 70,
  };

  // Table header
  doc.rect(margin, y, contentWidth, 20).fillColor('#f5f5f5').fill();
  doc.fillColor('#555555').fontSize(8).font('Helvetica-Bold');
  doc.text('#', colX.num + 4, y + 5, { width: colW.num });
  doc.text(IL.colDescription, colX.desc, y + 5, { width: colW.desc });
  doc.text(IL.colQty, colX.qty, y + 5, { width: colW.qty, align: 'right' });
  doc.text(IL.colUnitPrice, colX.price, y + 5, { width: colW.price, align: 'right' });
  doc.text(IL.colAmount, colX.amount, y + 5, { width: colW.amount, align: 'right' });
  y += 22;

  // Table rows
  doc.fillColor('#333333').fontSize(9).font('Helvetica');

  for (let i = 0; i < data.items.length; i++) {
    const item = data.items[i];

    // Page break check
    if (y + 20 > doc.page.height - 100) {
      doc.addPage();
      y = margin;
    }

    // Alternate row background
    if (i % 2 === 1) {
      doc.rect(margin, y - 2, contentWidth, 18).fillColor('#fafafa').fill();
      doc.fillColor('#333333');
    }

    doc.text(String(i + 1), colX.num + 4, y, { width: colW.num });
    doc.text(item.description.slice(0, 50), colX.desc, y, { width: colW.desc });
    doc.text(String(item.quantity), colX.qty, y, { width: colW.qty, align: 'right' });
    doc.text(fmtCurrency(item.unitPrice, data.countryCode, tax ? data.currency : undefined), colX.price, y, { width: colW.price, align: 'right' });
    doc.text(fmtCurrency(item.amount, data.countryCode, tax ? data.currency : undefined), colX.amount, y, { width: colW.amount, align: 'right' });
    y += 18;
  }

  // Divider
  y += 5;
  doc.moveTo(margin, y).lineTo(pageWidth - margin, y).strokeColor('#e5e5e5').stroke();
  y += 10;

  // ── Summary (right-aligned) ──
  const summaryLabelX = pageWidth - margin - 200;
  const summaryValueX = pageWidth - margin - 80;
  const summaryW = 80;

  function summaryRow(label: string, value: string, bold = false) {
    doc.fontSize(9).font(bold ? 'Helvetica-Bold' : 'Helvetica').fillColor('#555555');
    const height = Math.max(16, (doc as PDFDocument & { heightOfString(text: string, options: { width: number }): number }).heightOfString(label, { width: 115 }) + 5);
    if (y + height > doc.page.height - 60) { doc.addPage(); y = margin; }
    doc.text(label, summaryLabelX, y, { width: 115, align: 'right' });
    doc.fillColor(bold ? '#333333' : '#555555');
    doc.text(value, summaryValueX, y, { width: summaryW, align: 'right' });
    y += height;
  }

  if (tax) {
    summaryRow('Before tax (after discounts)', money(tax.netAmount));
    for (const group of tax.groups) summaryRow(group.label, money(group.taxAmount));
    if (data.discountAmount > 0) summaryRow('Discount already applied', money(data.discountAmount));
  } else {
    summaryRow(IL.lblSubtotal, fmtCurrency(data.subtotal, data.countryCode, tax ? data.currency : undefined));
    if (data.taxRate > 0) summaryRow(`${IL.lblTax} (${data.taxRate}%)`, fmtCurrency(data.taxAmount, data.countryCode, tax ? data.currency : undefined));
    if (data.discountAmount > 0) summaryRow(IL.lblDiscount, `-${fmtCurrency(data.discountAmount, data.countryCode, tax ? data.currency : undefined)}`);
  }

  summaryRow(IL.lblTotal, fmtCurrency(data.totalAmount, data.countryCode, tax ? data.currency : undefined), true);

  if (data.amountPaid > 0) {
    summaryRow(IL.lblAmountPaid, fmtCurrency(data.amountPaid, data.countryCode, tax ? data.currency : undefined));
    const balance = data.totalAmount - data.amountPaid;
    summaryRow(IL.lblBalanceDue, fmtCurrency(balance, data.countryCode, tax ? data.currency : undefined), true);
  }

  // ── Notes & Terms ──
  y += 10;

  if (data.notes) {
    if (y + 40 > doc.page.height - 60) { doc.addPage(); y = margin; }
    doc.fontSize(9).font('Helvetica-Bold').fillColor('#555555')
      .text(IL.lblNotes, margin, y);
    y += 14;
    doc.fontSize(9).font('Helvetica').fillColor('#666666')
      .text(data.notes, margin, y, { width: contentWidth - 100 });
    y += (doc as any).heightOfString(data.notes, { width: contentWidth - 100 }) + 10;
  }

  if (data.terms) {
    if (y + 40 > doc.page.height - 60) { doc.addPage(); y = margin; }
    doc.fontSize(9).font('Helvetica-Bold').fillColor('#555555')
      .text(IL.lblTerms, margin, y);
    y += 14;
    doc.fontSize(8).font('Helvetica').fillColor('#888888')
      .text(data.terms, margin, y, { width: contentWidth - 100 });
    y += (doc as any).heightOfString(data.terms, { width: contentWidth - 100 }) + 10;
  }

  // ── Footer ──
  if (!data.whitelabel) {
    y += 20;
    if (y + 20 > doc.page.height - 40) { doc.addPage(); y = margin; }
    doc.fontSize(8).font('Helvetica').fillColor('#aaaaaa')
      .text(IL.footer, margin, y, { width: contentWidth, align: 'center' });
  }

  doc.end();
  return bufferPromise;
}
