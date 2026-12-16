## 2026-12-16 — Rider pay docs: by hand or automatic from the float, no timing promise

- **What changed:** Owner decision 2026-12-16: "it can be both offline or the float. that why i said either case works". `docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md` NR3 (one sentence) and `docs/WAAIIO_DELIVERY_PILOT.md` "Rider pay" now say each confirmed delivery is paid from Waaiio's own money, by hand (a bank transfer recorded by staff, sometimes several jobs in one) or by automatic payout from the float when that is switched on. "Usually within minutes", "instant" and "no weekly batch" are removed from those places. `docs/legal-drafts/DRAFT-rider-terms.md` R8 records the decision and stays open for legal wording only. The riders test now matches the two pay strings exactly.
- **What it affects:** documents and one test. No code, money or database change. Custody is unchanged: rider pay is never money held for merchants.
- **Could break:** nothing functional.
