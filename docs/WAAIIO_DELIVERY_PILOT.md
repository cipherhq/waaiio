# Waaiio Delivery (Lagos pilot) — Owner standing order

**Status:** Standing Owner product decision, 2026-12-08. Planned feature, **not built yet**. Everything below stays behind the platform switch `waaiio_delivery_enabled` (default **off**) until the go-live gate.
- Source: the final approved requirements, Waaiio Delivery r3.1 (2026-12-08, private Owner work folder), and the Owner's answers to its questions Q1–Q19.
- Operational limits OL1–OL7 and OL9 follow the industry template the Owner chose ("use what existing delivery companies use. follow the template"). The template is a research file of public sources on Bolt Send, Chowdeck, Gokada, Glovo NG and Kwik (`waaiio-delivery-industry-template.md`, 2026-12-08, private Owner work folder).
- New custody rules NR1–NR7 are in [`MERCHANT_PAYMENT_CUSTODY_POLICY.md`](./MERCHANT_PAYMENT_CUSTODY_POLICY.md), section "Waaiio Delivery (pilot)".
- **Nothing here changes without a new, explicit Owner decision.** Technical approval, passing CI, a reviewer's or agent's preference, or an old PR description never overrides it.

## What it is

- Shops without their own riders can choose Waaiio riders ("Waaiio Delivery").
- The shop must have an approved pickup address. Waaiio prices the delivery by road distance from that address to the customer's delivery address. The address is locked once the customer enters it and pays.
- The customer pays the full delivery fee upfront, online, with the goods, before any rider is sent. The delivery fee is Waaiio's money; the shop keeps its product money; Waaiio pays its riders.
- **Waaiio riders never carry cash.** Cash stays allowed at the shop counter and with the shop's own riders. At checkout, cash and Waaiio Delivery exclude each other.
- At launch, a manual dispatch desk: every order alerts the Waaiio admin team, and an admin assigns a rider or books an outside courier. If nobody accepts within 30 minutes, the shop and customer are told, and the customer gets the delivery fee back or switches to pickup.
- Later, pool offers: all on-duty riders near the shop are notified and the first to accept wins. This reuses the rider dispatch step 1 core.
- Offered to shops on Pro, Premium and the 14-day trial.

## Price (Lagos tariff v1)

- Start fee ₦800 + ₦150 per road km, minimum ₦1,200, rounded **up** to the next ₦50.
- Maximum distance 25 km; no top price. Example: 10 km → ₦2,300.
- Rider share 80%, Waaiio 20%. Minimum rider pay ₦800 per job. Rider pay = the larger of ₦800 and 80% of the fee rounded **down** to whole naira (a ₦1,200 job pays the rider ₦960).
- Waaiio pays the Paystack transfer fee on rider pay.
- Waaiio's plan fee on the shop's goods is unchanged. The delivery fee is never in that fee base (NR1).

## Rider pay

- Each confirmed delivery is paid (the customer's delivery code, or for a job confirmed by phone, a second admin's check) from Waaiio's own money, **either by hand** (a bank transfer, recorded by staff, sometimes several jobs in one transfer) **or by automatic payout** from Waaiio's float when that is switched on. No payment time is promised (Owner, 2026-12-16).
- Automatic payouts come from Waaiio's own float, kept in a separate account used only for rider pay and funded only by Waaiio's top-ups, never from money held for merchants. Payments by hand are never from money held for merchants either (NR3).
- There are no rider balances and no wallet.
- When the customer cancels after pickup, or refuses or can't be reached at the door, the rider gets the job's normal pay once the goods are confirmed back at the shop.
- A cancel after the rider accepts but before pickup pays the rider ₦300; the customer gets the fee back minus ₦300.
- VAT on Waaiio's delivery service comes out of Waaiio's 20%.

## Pilot gates

- **Lagos only** until the legal and tax answer.
- **Before go-live (gate G-PILOT):** the prohibited-items list is written by the lawyer (OL4).
- **Before go-live (gate G-PILOT):** Google Maps sits behind an interface and no key exists yet; with no key, no quote is offered. Creating the server-only key (`GOOGLE_MAPS_SERVER_KEY`, separate from the browser key `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY`) and turning on billing are an Owner decision at G-PILOT. Cost: free for roughly the first 10,000 quotes a month, then about ₦15 (≈ $0.01) per quote.
- **Before going wider (gate G-WIDE):** G-WIDE needs the legal and tax sign-off recorded in the private plan before the pilot widens.
- The Owner then re-confirms NR1–NR7 and decides on other cities.

## Operational limits (standing order)

Each limit is an audited setting. **For OL1–OL7 and OL9, any loosening needs the Owner's recorded OK; an admin may tighten them.** None of the template platforms publishes caps on the number of shops, riders, orders or money held, so there are none.

| ID | Limit | Industry template |
|---|---|---|
| OL1 | **Lagos first, one service area** (centre + radius), tariff v1; no quote outside it. Other cities only after G-WIDE. | City by city, Lagos first (Glovo, Gokada); Lagos is Chowdeck's largest market; Kwik: Lagos, Abuja, Ibadan. |
| OL2 | **Desk hours** 8am–8pm Lagos time; quotes only when a named on-call admin is set for the day. | Kwik publishes hours (Mon–Sat 8am–5pm); others none. |
| OL3 | **Goods value ≤ ₦100,000** per order. | Bolt Send caps value and liability at ₦50,000; Kwik's goods-in-transit cover goes to ₦500,000. |
| OL4 | **Prohibited items:** the Waaiio Delivery shop terms carry a prohibited-items list like Bolt Send's and Kwik's (cash, weapons, illegal drugs, hazardous goods). The lawyer writes the exact list, and whether prescription medicine is allowed, before go-live. A rider who suspects a prohibited item calls the desk, which handles it as "problem reported" under the existing outcomes; **no new fee or pay rule** is added for it. | Bolt Send and Kwik publish such lists; Chowdeck's terms bar prescription drugs. |
| OL5 | **Distance:** 25 km maximum (tariff v1); offers to riders within 5 km, widening to 8 km. | Distance-based quotes shown before booking; no platform publishes a maximum. |
| OL6 | **Rider vetting:** 18+, NIN verified, licence for the vehicle, vehicle papers, LASRRA where held, bank name matches the ID, remote orientation, admin approval; no deposit, no guarantor. | Bolt (incl. LASRRA/LASDRI in Lagos), Chowdeck, Glovo, Lagos rules; NIN checked by an admin. |
| OL7 | **Eligible shops:** Waaiio-held route B1 only (custody route B on Waaiio's own Paystack account, no split), Pro/Premium/trial, approved pickup location, no taxed orders. No allow-list and no shop count limit. | Platforms onboard merchants without published caps. |
| OL9 | **Waiting at the door:** 10 minutes, and one call each by the rider and the desk. | Bolt Send: 5 minutes, then cancel; the sender pays the return. |

### OL8 — rider payout guards (engineering settings)

OL8 is **not** an Owner rule. It is a set of engineering fraud guards on instant rider pay. The template platforms publish no such figures, so Waaiio chose its own, so that a normal day is never delayed.

- These guards make a transfer wait for a desk check instead of going out at once:
  - jobs confirmed by phone, and any courier or outside case;
  - a new rider's first paid jobs;
  - a rider's automatic payouts above a daily limit;
  - a hold after a rider changes bank account.
- Each check is done by a different admin from the one who assigned or confirmed the job.
- The guards are fixed defaults. **Any change, in either direction, needs the Owner's recorded OK**, so no single admin can make every payout wait.
- The figures are kept in the private requirements and in the audited settings table.

## Stop conditions

These are safety checks kept by the Owner.
- The city switch turns off **automatically** for the automatic ones. Any desk admin or the Owner can turn it off at any time.
- When it is off, live jobs always finish, riders already owed are still paid, and money already collected follows the normal refund rules.
- Every automatic stop alerts the desk and the Owner (email and the daily report). The reason is shown on the desk page.
- **Turning it back on needs the Owner's recorded OK.**

| ID | Condition | Automatic? |
|---|---|---|
| SC1 | **Daily reconciliation mismatch** (any amount, even 1 kobo): the delivery ledger does not equal the delivery amounts of successful payments minus delivery refunds; or rider earnings do not equal rider transfers paid plus waiting; or the float ledger disagrees with the float account's Paystack transactions and balance. | yes |
| SC2 | Any **cross-business leak** found (a shop or rider sees another's data), or any security finding of P0/P1. | manual (desk/Owner), at once |
| SC3 | A rider's pay is **still not paid 24 hours after it was earned** (delivered, or goods confirmed back), after the automatic retries, for a reason other than the bank-change hold. A payout still waiting for a check after 24 h counts too (checks must not stall). | yes (new quotes pause) |
| SC4 | **3 or more lost/damaged-goods claims** in any 7 days, or one claim over ₦50,000. | yes (pause, Owner decides) |
| SC5 | **Delivery-fee refunds over 15%** of the last 7 days' Waaiio Delivery orders (after at least 20 orders). | yes (pause, Owner decides) |
| SC6 | **No rider within 30 minutes** for more than 25% of the last 7 days' orders (after at least 20). | yes (pause, Owner decides) |
| SC7 | A **chargeback/dispute** on any pilot payment, found by the desk's daily check of Paystack's dispute list and emails (there is no automatic intake). | manual: the desk turns the switch off the same day; Owner decides |
| SC8 | The **lawyer or accountant** advises stopping, or a regulator or provider (Paystack) asks. | manual, at once |
| SC9 | **Float empty:** any rider payout has waited for the float more than **2 hours** within desk hours. | yes (new quotes pause until topped up) |

The daily Owner report covers:
- orders, fees collected, refunds and rider pay sent;
- payouts waiting, and why;
- the float level and top-ups;
- the no-rider rate, claims and any stop.
