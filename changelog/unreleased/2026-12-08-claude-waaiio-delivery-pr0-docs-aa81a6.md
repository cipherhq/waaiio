## 2026-12-08 — Waaiio Delivery PR-0: pilot custody rules, standing order and provider checks (docs only)

**What changed:**
- `docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md`: a new section, "Waaiio Delivery (pilot) — new custody rules NR1–NR7", marked "pilot, re-confirm after legal answer".
  - The rule texts are the Owner-approved words of 2026-12-08.
  - The shop's goods money, its custody route and fee rule 4 stay unchanged outside NR2 and NR6.
  - No existing rule was edited.
- New `docs/WAAIIO_DELIVERY_PILOT.md`, the Owner standing order for the Lagos pilot. It covers:
  - what the service is, the Lagos tariff v1, rider pay (an instant transfer per job from Waaiio's own float), and the pilot gates;
  - operational limits OL1–OL7 and OL9, sourced from the industry-template research;
  - the OL8 payout guards, recorded as engineering settings that change only with the Owner's OK (figures kept private);
  - stop conditions SC1–SC9.
- `RELEASE_GATE_V2.md` §4: new Paystack acceptance rows for rider payouts (resolve account number, Check Balance, one transfer per earning, transfer webhooks and routing by kind, the transfer fee). New §4.4 for Google Maps Platform (server-only key, Geocoding, Routes `computeRoutes`, safe failure, caching terms).
- `docs/contracts/736-capability-e2e-contract.md` §5.3: a row for ordering + Waaiio Delivery (online only, quote-bound, S5 paid proof + quote lock, depends on rider dispatch step 1). The §1.2 33-capability count is unchanged.

**What it affects:** documentation only. No code, migration or setting changes. Waaiio Delivery is not built and stays behind `waaiio_delivery_enabled` (default off). Migration numbers for the build are assigned at build start.

**What could break:** nothing at runtime. `lib/__tests__/fee-invoice-cron-off.test.ts` reads the custody policy; the strings it checks are untouched.
