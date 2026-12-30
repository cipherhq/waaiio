## 2026-12-30 — PDF library upgraded to pdfkit 0.21 by hand

- **What changed:**
  - `pdfkit` goes from ^0.15.0 to ^0.21.0 (`package.json`, `package-lock.json`). The lockfile was made with the project's pinned npm 11.6.2.
  - PDFKit 0.21 loads its standard fonts from `js/standard-fonts/*.cjs` with a runtime require. Every PDF route's `outputFileTracingIncludes` in `next.config.mjs` now bundles that folder as well as `js/data`.
  - `lib/pdf/__tests__/pdfkit-packaging-config.test.ts` checks both folders for every route.
  - The Dependabot hold on `pdfkit` (`.github/dependabot.yml`) is removed, since the reason for it is fixed.
- **What it affects:** every generated PDF: receipts, invoices, contracts, tickets and statements.
- **Proof:**
  - A production `next build` traces `pdfkit.node.mjs`, all 14 standard-font files and the sRGB profile for the receipt, invoice and Stripe-webhook routes.
  - A sample receipt rendered correctly.
  - All 13 PDF test files pass (153 tests).
- **What could break:** a PDF route that is not in the tracing list would fail on Vercel with a missing-font error. That risk was already there before this change, and the packaging test lists the reachable routes. Patch and minor updates of `pdfkit` now come through Dependabot again.
