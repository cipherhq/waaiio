# Middleman terms — drafting the most protective posture

Use this when drafting Step 4 of a reading. The goal is the lowest-liability posture: **Waaiio is the technology/SaaS middleman; whoever owns the money owns the risk.** Everything here is **DRAFT — for lawyer review**; none of it is legal advice, and nothing below lets you mark a Tier-B feature "allowed" on your own authority. Do not contradict `docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md` (never silently reroute money or remove a payment route) or the "Product decisions" rule.

## Who owns what (the posture to encode)

- **Waaiio** provides software that connects a shop to its own customers and its own payment provider. Waaiio is not the seller, not the merchant of record, not a bank, not a money transmitter, and not a party to the sale.
- **The merchant / rider / seller** owns the money, the goods or service, the customer relationship, and therefore the legal, tax, chargeback, refund, and regulatory-compliance responsibility.
- **The customer** contracts with the merchant, not with Waaiio.

Every drafted clause should move a risk *away from Waaiio* and *onto the party that owns the money*, as far as the law and the custody policy allow.

## Clause checklist (draft only what the feature actually touches)

Draft, label each `DRAFT — for lawyer review`, and include only the ones this feature raises:

1. **Role / "we are only the platform."** Waaiio provides technology; it is not a party to any transaction between merchant and customer, not the merchant of record, and does not take custody of goods or (except where the custody policy says Waaiio holds funds) money.
2. **Merchant/rider responsibility.** The merchant/rider is solely responsible for: the legality of what they sell; licences and permits; tax (collection, VAT, remittance, invoicing); accuracy of prices and descriptions; fulfilment; consumer-law compliance; and all dealings with their customers.
3. **Money, fees and settlement.** Money flows through the merchant's own or Waaiio-supported provider per the custody policy; the merchant bears all payment-gateway fees; Waaiio's platform fee is as the fee model states. Do not draft anything that reroutes money or removes a route — mirror the custody policy.
4. **Chargebacks, disputes and refunds.** The merchant bears chargebacks, disputes and refunds and any resulting cost; Waaiio is not liable for them and does not guarantee any payment. (For split/held-funds cases, follow the custody policy and the `split-payment-refunds-merchant-funds` memory.)
5. **Regulatory compliance is the merchant's.** The merchant warrants it complies with the laws of its country for what it sells and how it charges; it will not use a feature in a way a regulator forbids.
6. **Limitation of liability.** Waaiio's liability is excluded or capped to the maximum the law allows; no liability for the merchant's acts, the customer's loss, or indirect/consequential loss.
7. **Indemnity.** The merchant/rider indemnifies Waaiio against claims, fines and losses arising from their sales, their compliance failures, or their use of a feature.
8. **"As is" / no warranty**, to the extent the law allows.
9. **Change / suspension.** Waaiio may change, disable, or geo-restrict a feature (e.g. keep it OFF where a reading is NOT ALLOWED) without liability.

## Guardrails on the drafting

- **Consumer-protection floor.** A middleman posture cannot waive rights a consumer or merchant has by law (many jurisdictions void such clauses). Where a clause may hit that floor, mark it **UNVERIFIED — lawyer to confirm enforceability** rather than asserting it works.
- **Don't over-reach into unlawful.** If the feature itself is NOT ALLOWED (Step 2), terms cannot cure it — say so; do not draft terms that purport to make an unlawful feature lawful.
- **Match the custody policy exactly** on anything about who holds or settles money.
- **Tier A vs B.** Tooltip/help wording about responsibility is Tier A (recommend as final). Binding contractual terms are Tier B (always `DRAFT — for lawyer review`).

## Plain-language companion

For each binding clause, also offer one plain-language line a merchant actually understands (Owner preference — see the `owner-plain-language-options` memory), e.g. "You handle refunds and tax; Waaiio just runs the software." The binding clause is what the lawyer reviews; the plain line is what the UI may show.

Every output that includes drafted terms still ends with:

> **Recommendation only — NOT legal advice. Requires a qualified lawyer's review and the Owner's signature before anything opens.**
