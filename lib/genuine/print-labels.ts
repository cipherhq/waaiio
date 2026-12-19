import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import QRCode from 'qrcode';
import { formatPromoCode } from '@/lib/promotions/normalize';
import { MAX_PRINT_ROWS, PrintExportError, type PrintRow } from './print-rows';

export const PRINT_LABEL_MM = {
  small: { width: 35, height: 45 },
  medium: { width: 50, height: 60 },
  large: { width: 70, height: 85 },
} as const;
const SHEET_MM = {
  a4: { width: 210, height: 297 },
  letter: { width: 215.9, height: 279.4 },
} as const;

export type PrintSize = keyof typeof PRINT_LABEL_MM;
export type PrintPaper = keyof typeof SHEET_MM;
export type PrintLayout = 'sheet' | 'individual';
export interface PrintOptions {
  size: PrintSize;
  paper: PrintPaper;
  layout: PrintLayout;
  format: 'pdf' | 'png';
  count: number;
}
export type PrintPlacement = 'visible' | 'hidden';

const points = (mm: number) => mm * 72 / 25.4;
const BLACK = rgb(0, 0, 0);
const WHITE = rgb(1, 1, 1);
const GUIDE = rgb(0.60, 0.60, 0.60);
const QUIET_MODULES = 4;
const MIN_MODULE_MM = 0.4;
const MAX_PDF_BYTES = 4_000_000;

export function parsePrintOptions(body: Record<string, unknown>): PrintOptions | null {
  if (body.size !== 'small' && body.size !== 'medium' && body.size !== 'large') return null;
  if (body.paper !== 'a4' && body.paper !== 'letter') return null;
  if (body.layout !== 'sheet' && body.layout !== 'individual') return null;
  if (body.format !== 'pdf' && body.format !== 'png') return null;
  if (typeof body.count !== 'number' || !Number.isSafeInteger(body.count) || body.count < 1 || body.count > MAX_PRINT_ROWS ||
      (body.format === 'png' && body.count !== 1)) return null;
  return { size: body.size, paper: body.paper, layout: body.layout, format: body.format, count: body.count };
}

interface LabelPlan {
  heading: string;
  headingSize: number;
  codeLines: string[];
  codeSize: number;
  lineHeight: number;
  qr: ReturnType<typeof QRCode.create>;
  moduleSize: number;
  qrSize: number;
  bodyBottom: number;
  bodyTop: number;
}

function wrapCode(code: string, font: PDFFont, fontSize: number, width: number): string[] {
  const lines: string[] = [];
  let current = '';
  for (const group of formatPromoCode(code).split('-')) {
    const candidate = current ? current + '-' + group : group;
    if (font.widthOfTextAtSize(candidate, fontSize) <= width) current = candidate;
    else {
      if (current) lines.push(current);
      current = group;
    }
  }
  if (current) lines.push(current);
  if (lines.length < 1 || lines.length > 2 || lines.some(line => font.widthOfTextAtSize(line, fontSize) > width)) throw new PrintExportError('fit');
  return lines;
}

function planLabel(row: PrintRow, width: number, height: number, placement: PrintPlacement, font: PDFFont, headingFont: PDFFont): LabelPlan {
  const heading = placement === 'hidden' ? 'Scratch to reveal' : 'Scan to verify';
  const headingSize = width <= points(35) ? 9 : width <= points(50) ? 11 : 13;
  const codeSize = width <= points(35) ? 8 : width <= points(50) ? 10 : 12;
  const padding = points(2.5);
  const availableWidth = width - 2 * padding;
  if (headingFont.widthOfTextAtSize(heading, headingSize) > availableWidth) throw new PrintExportError('fit');
  const codeLines = wrapCode(row.code, font, codeSize, availableWidth);
  const lineHeight = codeSize + 2;
  const bodyBottom = points(2.5);
  const bodyTop = height - points(7);
  const qr = QRCode.create(row.url, { errorCorrectionLevel: 'M' });
  const modules = qr.modules.size + QUIET_MODULES * 2;
  const qrSize = Math.min(availableWidth, bodyTop - bodyBottom - codeLines.length * lineHeight - points(3));
  const moduleSize = qrSize / modules;
  if (!Number.isFinite(moduleSize) || moduleSize < points(MIN_MODULE_MM)) throw new PrintExportError('fit');
  return { heading, headingSize, codeLines, codeSize, lineHeight, qr, moduleSize, qrSize, bodyBottom, bodyTop };
}

function centerText(page: PDFPage, text: string, x: number, width: number, y: number, font: PDFFont, size: number) {
  page.drawText(text, { x: x + (width - font.widthOfTextAtSize(text, size)) / 2, y, font, size, color: BLACK });
}

/** Fill all horizontal dark runs as one vector path. Adjacent dark cells
 * share exact edges and are rasterized together, avoiding antialias seams.
 * The white quiet zone is part of the symbol geometry. */
function drawLabel(page: PDFPage, plan: LabelPlan, x: number, y: number, width: number, height: number,
  placement: PrintPlacement, font: PDFFont, headingFont: PDFFont, cutGuide: boolean) {
  if (cutGuide) page.drawRectangle({ x, y, width, height, borderColor: GUIDE, borderWidth: 0.45 });
  centerText(page, plan.heading, x, width, y + height - points(4.5) - plan.headingSize / 2, headingFont, plan.headingSize);
  if (placement === 'hidden') {
    // This outline indicates where an opaque physical scratch-off coating or
    // seal must go. The PDF still prints the QR and manual code underneath.
    page.drawRectangle({
      x: x + points(1.5), y: y + points(1.5), width: width - points(3),
      height: plan.bodyTop - points(1.5), borderColor: BLACK, borderWidth: 0.5,
      borderDashArray: [2, 2],
    });
  }
  const qrX = x + (width - plan.qrSize) / 2;
  const qrY = y + plan.bodyTop - points(1) - plan.qrSize;
  const matrix = plan.qr.modules;
  const darkRuns: string[] = [];
  for (let row = 0; row < matrix.size; row++) {
    for (let col = 0; col < matrix.size;) {
      if (!matrix.get(row, col)) { col++; continue; }
      const start = col;
      while (col < matrix.size && matrix.get(row, col)) col++;
      const left = QUIET_MODULES + start;
      const right = QUIET_MODULES + col;
      const top = QUIET_MODULES + row;
      darkRuns.push(`M ${left} ${top} L ${right} ${top} L ${right} ${top+1} L ${left} ${top+1} Z`);
    }
  }
  page.drawRectangle({ x: qrX, y: qrY, width: plan.qrSize, height: plan.qrSize, color: WHITE });
  page.drawSvgPath(darkRuns.join(' '), { x: qrX, y: qrY + plan.qrSize, scale: plan.moduleSize, color: BLACK });
  const firstCodeBaseline = qrY - points(1) - plan.codeSize;
  plan.codeLines.forEach((code, index) => centerText(page, code, x, width,
    firstCodeBaseline - index * plan.lineHeight, font, plan.codeSize));
}

export async function renderPrintLabels(rows: PrintRow[], options: PrintOptions, placement: PrintPlacement): Promise<Uint8Array> {
  if (rows.length < 1 || rows.length > options.count || rows.length > MAX_PRINT_ROWS) throw new PrintExportError('invalid');
  if (options.format === 'png') {
    if (rows.length !== 1) throw new PrintExportError('invalid');
    return QRCode.toBuffer(rows[0].url, {
      errorCorrectionLevel: 'M', margin: QUIET_MODULES, scale: 12,
      color: { dark: '#000000', light: '#ffffff' },
    });
  }

  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.CourierBold);
  const headingFont = await pdf.embedFont(StandardFonts.HelveticaBold);
  const dimensions = PRINT_LABEL_MM[options.size];
  const width = points(dimensions.width);
  const height = points(dimensions.height);
  const plans = rows.map(row => planLabel(row, width, height, placement, font, headingFont));
  if (options.layout === 'individual') {
    for (const plan of plans) drawLabel(pdf.addPage([width, height]), plan, 0, 0, width, height, placement, font, headingFont, false);
  } else {
    const sheet = SHEET_MM[options.paper];
    const sheetWidth = points(sheet.width);
    const sheetHeight = points(sheet.height);
    const margin = points(10);
    const gap = points(2);
    const columns = Math.floor((sheetWidth - margin * 2 + gap) / (width + gap));
    const perColumn = Math.floor((sheetHeight - margin * 2 + gap) / (height + gap));
    const capacity = columns * perColumn;
    if (capacity < 1) throw new PrintExportError('fit');
    const left = (sheetWidth - columns * width - (columns - 1) * gap) / 2;
    const top = (sheetHeight + perColumn * height + (perColumn - 1) * gap) / 2;
    for (let offset = 0; offset < plans.length; offset += capacity) {
      const page = pdf.addPage([sheetWidth, sheetHeight]);
      plans.slice(offset, offset + capacity).forEach((plan, index) => {
        const x = left + (index % columns) * (width + gap);
        const y = top - Math.floor(index / columns) * (height + gap) - height;
        drawLabel(page, plan, x, y, width, height, placement, font, headingFont, true);
      });
    }
  }
  const result = await pdf.save();
  if (result.length > MAX_PDF_BYTES) throw new PrintExportError('fit');
  return result;
}
