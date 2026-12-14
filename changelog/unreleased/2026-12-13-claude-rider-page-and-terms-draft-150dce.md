## 2026-12-13 — Rider info/FAQ page, and DRAFT delivery terms for Owner/legal review

- **What changed:** A new public rider information / FAQ page at `/riders`
  (`app/(marketing)/riders/page.tsx`) explaining the Waaiio Delivery program for people who want to ride —
  how a delivery works (on duty → accept → pick up with a code → deliver with the customer's 4-digit code →
  paid by transfer on confirmation), what stays true on every job (online-paid only, never carry cash, a
  code confirms delivery, refuse banned items), and a rider FAQ. A render test is added
  (`lib/__tests__/riders-page.test.tsx`). Two **DRAFT** legal documents are added under `docs/legal-drafts/`
  — `DRAFT-waaiio-terms-delivery-update.md` and `DRAFT-rider-terms.md` — both clearly marked
  "DRAFT — FOR OWNER/LEGAL REVIEW" and not binding.
- **What it affects:** the public marketing site gains one page; the drafts are reference docs only. The
  page is a static server component with no server data, is `robots: { index: false }` and is kept out of
  `app/sitemap.ts` because Waaiio Delivery is a Lagos pilot that is not live yet. It is reachable by link
  but is not added to the global nav or footer. No code, money, database, bot or capability change.
- **Content sources (nothing invented):** the standing Owner decision `docs/WAAIIO_DELIVERY_PILOT.md`, the
  custody rules in `docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md`, the live rider copy
  (`lib/waaiio-delivery/riders/copy.ts`, `lib/rider-dispatch/web-copy.ts`), and the Owner-approved
  "Deliveries and riders" clause from held PR #1323. The page publishes **no** pay rate, split or tariff
  (an open decision) and **no** per-zone pay / landmark wording (a display feature on hold, 2026-12-11).
- **Could break:** nothing functional. The terms are DRAFT and must not be treated as shippable — they need
  a lawyer review and an explicit Owner decision before any live terms change (the drafts list the open
  `PRODUCT DECISION NEEDED` items, including the overlap with PR #1323, which should not be merged twice).
