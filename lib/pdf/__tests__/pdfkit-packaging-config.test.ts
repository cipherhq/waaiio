import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const config = readFileSync(resolve(process.cwd(), 'next.config.mjs'), 'utf8');

const BOTH_GLOBS = "['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*']";

describe('PDFKit serverless packaging config', () => {
  it('externalizes PDFKit using the Next.js 15 config surface', () => {
    expect(config).toContain("serverExternalPackages: ['pdfkit']");
  });

  // PDFKit 0.21 loads its standard fonts through a runtime require the file tracer
  // cannot follow, and many routes reach a generator indirectly (for example payment
  // confirmation -> handlePostCompletion -> generateReceiptPdf). A per-route list missed
  // 11 of them, so every route traces both folders.
  it('traces PDFKit data and standard fonts for every route', () => {
    expect(config).toContain(`'/**': ${BOTH_GLOBS}`);
  });

  it('has no per-route PDFKit entries that could drift from the catch-all', () => {
    const traced = config.match(/'[^']+': \[[^\]]*pdfkit[^\]]*\]/g) || [];
    expect(traced).toEqual([`'/**': ${BOTH_GLOBS}`]);
  });
});
