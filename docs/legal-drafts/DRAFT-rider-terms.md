# DRAFT — FOR OWNER / LEGAL REVIEW — NOT FINAL, NOT BINDING

**Document:** Draft Waaiio Rider Terms (the agreement between Waaiio and a rider).
**Status:** DRAFT. Nothing here is live, approved or binding. It is a starting point for the Owner and a lawyer.
**Drafted:** 2026-12-13.

**How these terms go live (do not change this process):** the rider terms are **not** a code file or a web
page. They are a text **body** published into the append-only `rider_terms` database table under an Owner
step-up, with an Owner OK reference (see `lib/waaiio-delivery/riders/step-up-params.ts` and the
`rider_terms` rules in `lib/__tests__/waaiio-delivery-605.pg.test.ts`). A rider reads and agrees to the
latest version on WhatsApp during sign-up (`lib/waaiio-delivery/riders/copy.ts`: "Please read the Waaiio
rider terms" → "Do you agree to the Waaiio rider terms?"). So the text below is a **draft of that body**,
for the lawyer to finish and the Owner to publish — it must not be pasted in as-is.

**Grounding:** every factual statement below traces to the standing Owner decision in
[`docs/WAAIIO_DELIVERY_PILOT.md`](../WAAIIO_DELIVERY_PILOT.md), the custody rules in
`MERCHANT_PAYMENT_CUSTODY_POLICY.md`, and the live rider sign-up / orientation copy. **Nothing is invented.**
Where a rule is not yet decided, it is marked **PRODUCT DECISION NEEDED** and left blank, not guessed.

**Scope note:** this draft deliberately contains **no** per-zone rider pay and **no** landmark wording —
those are a display feature the Owner put on hold (2026-12-11).

---

## DRAFT body text — "Waaiio Rider Terms (vN — DRAFT)"

> Plain language, because the Owner wants rider and customer wording a 10-year-old could follow. A lawyer
> must review tone against enforceability and local law before this is published.

**1. Who you are to Waaiio.** You ride as an **independent rider**. You are not an employee of Waaiio.
Waaiio connects you with shops and their customers; it does not employ you, set your hours, or own the
goods you carry. You decide when you go on duty and which jobs you accept.

**2. Online-paid orders only — no cash.** Every Waaiio Delivery order is paid online, up front, before you
are sent. **You must never take cash or a transfer from a customer for an order, the goods, or the delivery
fee.** If a customer offers to pay you, say no.

**3. How you are paid.** Waaiio pays you by bank transfer for each confirmed delivery — confirmed by the
customer's delivery code, or, for a job confirmed another way, after a Waaiio check. There is no wallet. You give Waaiio the bank account to pay you into when you join, and you can change it from
WhatsApp (a safety hold applies after certain changes).

> **PRODUCT DECISION NEEDED (R1): How much the rider terms *state* about pay.**
> The pilot sets a concrete Lagos tariff (start fee, per-km rate, minimum, an 80/20 rider/Waaiio split, a
> minimum rider pay per job, and who pays the transfer fee). Decision: do the rider terms **quote the
> tariff**, or say "your pay for each job is shown before you accept it, under the rate card in force"?
> Recommendation: the latter — keep exact figures in the (changeable) tariff, not frozen into the terms.
> Lawyer to word. **No figure is written into this draft on purpose.**

> **PRODUCT DECISION NEEDED (R8): Legal wording for how riders are paid.**
> **Settled by the Owner (2026-12-16):** "it can be both offline or the float. that why i said either case
> works". A rider may be paid by hand (a bank transfer outside Waaiio, recorded afterwards) or automatically
> from Waaiio's float, and both stay supported. §3 promises no timing. **Still open, wording only:** how the
> rider terms describe the two routes, including that one hand transfer may cover several jobs. **Lawyer to word.**

**4. Confirming a delivery.** You confirm a delivery with the customer's 4-digit code at the door. Do not
mark a job delivered without it. If you cannot reach the customer, call them and wait the time Waaiio tells
you, then take the goods back to the shop — never leave a parcel with anyone else.

**5. Banned items.** You must refuse any parcel you believe holds banned goods (for example cash, weapons,
illegal drugs or hazardous goods) and tell Waaiio. Waaiio handles it from there; you are not paid less for
refusing a banned item.

> **PRODUCT DECISION NEEDED (R2): The exact prohibited-items list.**
> The pilot (OL4) says **the lawyer writes the exact list** — including whether prescription medicine is
> allowed — **before go-live**. This draft names only the examples the Owner already used in the rider
> orientation. The final list must be inserted here by the lawyer.

**6. What you need to ride, and keeping it current.** To ride you must be 18 or older, pass Waaiio's checks
(including your NIN), and keep valid papers for what you ride (bike, keke or car). You must wear a helmet on
the road and ride safely and lawfully. Waaiio may ask you to re-confirm your details.

**7. Your safety and the public's.** You are responsible for riding safely and obeying the law of the road.

> **PRODUCT DECISION NEEDED (R3): Insurance and liability between rider and Waaiio.**
> The customer terms say Waaiio is not liable for goods or for what a rider does (PR #1323, points 2–3 and
> 5). The **rider** terms have not yet stated: (a) whether the rider must hold insurance (third-party /
> goods-in-transit); (b) who bears the cost of a damaged, lost or stolen parcel as between rider and Waaiio;
> (c) the rider's indemnity, if any. The industry template references goods-in-transit cover; the pilot caps
> goods value at ₦100,000 per order (OL3) and pauses on claims thresholds (SC4). **Lawyer decision — do not
> guess.**

> **PRODUCT DECISION NEEDED (R4): Tax status of rider pay.**
> As an independent rider you are likely responsible for your own tax. The pilot is Lagos-only "until the
> legal and tax answer" (gate G-WIDE). The terms should say what, if anything, Waaiio withholds or reports.
> **Lawyer / accountant decision.**

**8. Your data.** When you sign up you give Waaiio your name, date of birth, ID/NIN, vehicle papers, photos,
bank details and an emergency contact. Waaiio uses them to approve you, assign jobs, pay you and keep the
service safe.

> **PRODUCT DECISION NEEDED (R5): Rider privacy terms.**
> How rider data is stored, shared (e.g. first name / location shown to a shop or customer for a live job),
> and kept or deleted is not written here. Decide whether riders are covered by the main Privacy Policy or a
> short rider-specific notice. **Lawyer to confirm against the Privacy Policy and local law.**

**9. Going off duty, leaving, and being removed.** You can go off duty or leave a shop at any time from
WhatsApp or the rider page. You must finish any job you have already accepted first. Waaiio may pause or end
your access — for example if you break these terms, take cash, carry banned items, or fail a check.

> **PRODUCT DECISION NEEDED (R6): Deactivation, appeals and final pay.**
> Not yet written: notice (if any) before removal, how a rider appeals, and confirmation that pay already
> earned is still paid when access ends (the pilot's stop conditions say riders already owed are still paid
> — SC/stop-conditions section). **Owner + lawyer to confirm the rider-facing wording.**

**10. Where and when Waaiio Delivery runs.** Waaiio Delivery runs only where and when Waaiio makes it
available (Lagos first, during the pilot) and may be paused or withdrawn. Jobs are offered only while the
service is on.

**11. Changes to these terms.** Waaiio may update these terms. A new version is published with an Owner
approval, and you may be asked to agree to the latest version to keep riding.

> **PRODUCT DECISION NEEDED (R7): Governing law / disputes for riders.**
> The main terms use Delaware law and AAA arbitration — almost certainly wrong for a Lagos rider agreement.
> **Lawyer decision — do not copy the platform terms' governing-law clause into the rider terms.**

---

## Checklist before any rider-terms version is published

- [ ] A lawyer has reviewed the whole body and resolved R1–R8.
- [ ] The prohibited-items list (R2) is final and inserted.
- [ ] Insurance / liability / indemnity (R3) is decided and worded.
- [ ] Governing law and disputes (R7) fit the pilot's jurisdiction.
- [ ] The Owner has given the step-up OK and the body is published into `rider_terms` (not pasted from this
      draft without review).
- [ ] The WhatsApp sign-up "read the terms / agree" flow points at the published version.
