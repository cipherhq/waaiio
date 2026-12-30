## 2026-12-30 — PDF library upgraded to pdfkit 0.21 by hand

- **What changed:**
  - `pdfkit` goes from ^0.15.0 to ^0.21.0 (`package.json`, `package-lock.json`). The lockfile was made with the project's pinned npm 11.6.2.
  - PDFKit 0.21 loads its standard fonts from `js/standard-fonts/*.cjs` with a runtime require that the file tracer can't follow. The hand-kept list of 17 routes in `next.config.mjs` `outputFileTracingIncludes` missed 11 entry points that reach a PDF generator indirectly, such as the web-shop receipt download and several payment-confirmation paths that send receipts. It is replaced by one `'/**'` entry that bundles `js/data` and `js/standard-fonts` with every server route, about 190 KB per function.
  - `lib/pdf/__tests__/pdfkit-packaging-config.test.ts` checks that the catch-all entry exists and that no per-route entry is left to drift.
  - The Dependabot hold on `pdfkit` (`.github/dependabot.yml`) is removed, since the reason for it is fixed.
- **What it affects:** every generated PDF: receipts, invoices, contracts, tickets and statements.
- **Proof:**
  - In a production `next build`, all 734 traced server files that load `pdfkit.node.mjs` also carry the 14 standard-font files, the glyph-names chunk and the sRGB profile. That includes `/api/web-shop/order/[id]/receipt`, the BYO and Titan DVA webhooks, public booking create and `/payment-success`.
  - A sample receipt rendered correctly.
  - All 13 PDF test files pass (153 tests).
- **What could break:**
  - Every serverless function is about 190 KB larger, including the ones that never make a PDF.
  - If a future pdfkit release moves its font folder again, the build would still pass but PDFs would fail to load their fonts. The font-loading test and a staging receipt check catch that.
  - Patch and minor updates of `pdfkit` now come through Dependabot again.
