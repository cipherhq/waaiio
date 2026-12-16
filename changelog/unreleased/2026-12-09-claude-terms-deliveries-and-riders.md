## 2026-12-09 — Terms: "Deliveries and riders" section (Owner-approved wording)

- **What changed:** `app/(marketing)/terms/page.tsx` §9 "Limitation of Liability" gains a "Deliveries and riders" subsection (anchor `#deliveries`) with the six points the Owner approved on 2026-12-09: Waaiio only connects shops, riders and customers; riders are independent; Waaiio is not liable for damaged, lost, stolen, late or undelivered goods; money paid at the door is between customer and rider and Waaiio only records whether it was paid; claims are settled between shop, rider and customer; online payments are still refunded online. New test `lib/__tests__/terms-deliveries-riders.test.tsx` renders the page and checks the exact text and anchor.
- **What it affects:** the public terms page only. The pay-on-delivery move message (IR-W61, not built yet) will link to `waaiio.com/terms#deliveries`. No code, money or database change.
- **Could break:** nothing functional.
- **Go-live (Owner decision 2026-12-16):** publish now. "Last updated" is December 16, 2026. No email is sent, and the Owner knowingly does not give the 30-day notice that §13 of the Terms describes. No lawyer review was done.
