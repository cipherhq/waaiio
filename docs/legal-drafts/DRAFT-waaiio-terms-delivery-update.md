# DRAFT — FOR OWNER / LEGAL REVIEW — NOT FINAL, NOT BINDING

**Document:** Draft update to Waaiio's Terms of Service for Waaiio Delivery (deliveries and riders).
**Status:** DRAFT. Nothing here is live, approved or binding. It is a starting point for the Owner and a lawyer.
**Drafted:** 2026-12-13.
**Do not publish without:** a lawyer's review and an explicit Owner decision (see §13 of the live Terms — material changes need the "Last updated" date set and 30 days' notice).

---

## 0. What this draft is, and what it is *not*

This draft covers the **customer-facing** Waaiio Terms of Service — the agreement between Waaiio and the
people and businesses who use the platform. It proposes a "Deliveries and riders" clause for the public
terms page at `app/(marketing)/terms/page.tsx`.

It does **not** cover the separate **rider agreement** (the contract between Waaiio and a rider). That is a
different document — see [`DRAFT-rider-terms.md`](./DRAFT-rider-terms.md) — and it is published into the
`rider_terms` database table under an Owner step-up, not onto this page.

### Overlap with the already-held work — read first

There is an **existing open PR, #1323** ("docs(terms): Deliveries and riders — Waaiio not liable for goods
or door cash"), held for legal review. It adds the exact six-point clause below to §9 of the live terms
page, with a test and a changelog fragment. **The wording in Section A of this draft is a verbatim copy of
that Owner-approved clause (approved 2026-12-09).** This draft does not change it.

**Decision for the Owner:** do not merge two copies of the same clause.
- **Option A (recommended):** merge the already-reviewed **#1323** for the customer-terms clause, and treat
  *this* file only as the companion reference for the rider-terms draft. This file ships no code.
- **Option B:** fold #1323's clause into the rider-page PR instead and close #1323.

This draft file assumes **Option A** and therefore proposes **no code change** to the live terms page.

---

## Section A — The "Deliveries and riders" clause (as Owner-approved on 2026-12-09, via PR #1323)

> Placed as a subsection under **§9 "Limitation of Liability"** of the Terms, with the anchor `#deliveries`
> (the pay-on-delivery WhatsApp message IR-W61 links to `waaiio.com/terms#deliveries`).

**Deliveries and riders**

1. Waaiio is a platform that connects shops with riders and with their customers. Waaiio is not a delivery
   company, does not employ riders, and does not carry, hold or own any goods.
2. Riders, including Waaiio Delivery riders, are independent. The shop, the rider and the customer are
   responsible to each other for the delivery.
3. Waaiio is not liable for goods that are damaged, lost, stolen, late or not delivered, or for anything a
   rider, shop or customer does or fails to do.
4. When a delivery fee or any other amount is paid in cash or by transfer at the door, it is paid directly
   between the customer and the rider, outside Waaiio. Waaiio does not receive, hold or refund that money
   and is not liable for it. Waaiio may record whether it was paid, for tracking only.
5. Any claim about damaged, lost or late goods, or about money paid at the door, must be settled between the
   shop, the rider and the customer.
6. This doesn't change your rights over payments made online through Waaiio, which are refunded online under
   our refund rules.

*(Source of truth: PR #1323 diff. If the Owner changes any word, change it there, not here.)*

---

## Section B — Points this draft surfaces for the Owner / lawyer (NOT yet written into the clause)

The six points above cover **liability**. The delivery pilot (standing Owner decision in
[`docs/WAAIIO_DELIVERY_PILOT.md`](../WAAIIO_DELIVERY_PILOT.md)) introduces facts the *customer* terms may
also need to state. None of these is written yet. Each is a **PRODUCT DECISION NEEDED / lawyer to confirm**.

> **PRODUCT DECISION NEEDED (B1): Who holds the delivery fee, in the customer terms.**
> The pilot decides: the customer pays the full delivery fee upfront, online; "the delivery fee is Waaiio's
> money; the shop keeps its product money; Waaiio pays its riders." Point 6 already protects the customer's
> online-payment refund rights, but the customer terms do not yet *state* that Waaiio (not the shop) holds
> the delivery fee for a Waaiio Delivery order. Options: A) add a short "Waaiio Delivery fee" line to §5
> (Payment Terms); B) leave it to the refund policy and the checkout screen. Recommendation: A, one plain
> line, lawyer to word it.

> **PRODUCT DECISION NEEDED (B2): The cancellation / no-rider refund rule, customer-facing.**
> The pilot decides concrete outcomes (no rider in 30 min → delivery fee back or switch to pickup; cancel
> after accept, before pickup → fee back minus a fixed amount). The live Refund Policy and §5.4 of the
> terms do not mention delivery-fee refunds. Decision: where does the customer read these? Recommendation:
> one "Waaiio Delivery refunds" paragraph in the Refund Policy, referenced from §5.4. Lawyer to word; do not
> invent amounts on the public page.

> **PRODUCT DECISION NEEDED (B3): Prohibited items, customer-facing.**
> The pilot (OL4) says a prohibited-items list (cash, weapons, illegal drugs, hazardous goods; prescription
> medicine TBD) is written **by the lawyer before go-live** and carried in the *shop* terms. Decision: does
> the customer-facing terms page also reference it, and does the lawyer's final list live in one canonical
> place? Recommendation: lawyer writes the list once; reference it from the shop terms and link it from the
> delivery checkout.

> **PRODUCT DECISION NEEDED (B4): Geographic / pilot scope wording.**
> Waaiio Delivery is Lagos-only during the pilot and behind a default-off switch. Decision: should the terms
> say the delivery service is offered only where Waaiio makes it available, and may be paused or withdrawn?
> Recommendation: yes — a short availability line, lawyer to word.

> **PRODUCT DECISION NEEDED (B5): "Last updated" date and the §13 notice.**
> When any delivery clause goes live, §13 requires the "Last updated" date to be set and 30 days' notice by
> email or in-app. This is a release-time step, flagged here so it is not missed.

---

## What is intentionally NOT in this draft

- No change to the liability wording, the arbitration clause, the fee model, or any other section of the
  live terms.
- No pay rate, split, or tariff (the pilot's Lagos tariff v1 exists but publishing it is a separate
  decision).
- Nothing about the on-hold per-zone rider pay / landmark display feature.
- No new liability for Waaiio. The six approved points stand as the liability position; Section B only
  surfaces questions, it does not answer them.
