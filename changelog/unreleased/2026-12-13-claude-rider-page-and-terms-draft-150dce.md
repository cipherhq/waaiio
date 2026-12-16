## 2026-12-13 — Rider info/FAQ page, and DRAFT rider terms

- **What changed:** A new public rider information / FAQ page at `/riders`
  (`app/(marketing)/riders/page.tsx`) explaining the Waaiio Delivery program for people who want to ride.
  The page states as live only what is built on origin/main today — pool **sign-up** (RIDER JOIN → details,
  NIN, vehicle papers, bank account, a short quiz, the rider terms, admin approval) — in the present tense.
  Everything not yet built (going on duty, Waaiio hand-assigning jobs, job details / the main-item photo /
  the customer's delivery code, and Waaiio payouts incl. the safety holds) is grouped under a clearly
  labelled "How it will work when deliveries start" (Coming soon) section in the future tense, keeping the
  Owner-approved sentences word for word with only the tense changed (reviewers A/B on PR #1361, Owner
  decision 2026-12-14). "You never carry cash" and "You can refuse banned items" remain as standing rules.
  The CTA prefills RIDER JOIN (the only trigger for pool sign-up) on Waaiio's Nigerian shared number
  (`wa.me/2349066270361`, Owner choice 2026-12-14) — inbound to that number reaches the pool sign-up through
  the Meta webhook (`handlePoolRiderMessage`), gated by either switch since M619 (`waaiio_delivery_enabled` or `waaiio_delivery_rider_signup_enabled`). A render test
  is added (`lib/__tests__/riders-page.test.tsx`). One **DRAFT** legal document is added,
  `docs/legal-drafts/DRAFT-rider-terms.md`, clearly marked "DRAFT — FOR OWNER/LEGAL REVIEW" and not binding.
  The customer "Deliveries and riders" clause is not copied here; it lives only on the terms page (PR #1323).
- **What it affects:** the public marketing site gains one page; the draft is a reference doc only. The
  page is a static server component with no server data, is `robots: { index: false }` and is kept out of
  `app/sitemap.ts` because Waaiio Delivery is a Lagos pilot that is not live yet. It is reachable by link
  but is not added to the global nav or footer. No code, money, database, bot or capability change.
- **Content sources (nothing invented):** the standing Owner decision `docs/WAAIIO_DELIVERY_PILOT.md`, the
  custody rules in `docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md`, the live pool rider copy
  (`lib/waaiio-delivery/riders/copy.ts`), and the Owner-approved "Deliveries and riders" clause in
  PR #1323. (The shops'-own-riders rider-dispatch web copy, `lib/rider-dispatch/web-copy.ts`, is a different
  feature and is NOT a source for this page.) The page publishes **no** pay rate, split or tariff
  (an open decision) and **no** per-zone pay / landmark wording (a display feature on hold, 2026-12-11).
- **Could break:** nothing functional. The rider terms are DRAFT and must not be treated as shippable — the
  draft lists open `PRODUCT DECISION NEEDED` items (R1–R7) for the Owner. The page ships now (Owner
  decision 2026-12-16).
