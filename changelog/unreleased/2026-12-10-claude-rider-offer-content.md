## 2026-12-10 — Rider job messages: pickup and drop-off areas, map links, order note, first name, item photo

- **What changed (Owner decisions 2026-12-10, PR 1 of 4, no migration):**
  - **Offer** (before Accept): shows "📍 Pick up: {shop neighbourhood, city}" and "🏠 Drop off: {street, area} ({zone})", never a house number. It replaces the single "Area: {zone}" line.
  - **Job accepted:** each address gets a 🗺️ Google Maps search link, the order note appears when there is one, and the customer is shown by first name only (the phone stays).
  - **Item photo:** after the job message, one WhatsApp image of the main item (highest quantity × price), sent only when that product has a photo. It is best effort, so a failed photo never resends the job.
- **Files:**
  - `lib/rider-dispatch/places.ts` (new: areas, map link)
  - `lib/rider-dispatch/job-view.ts` (shop neighbourhood/city, order note, first name, main item photo)
  - `lib/rider-dispatch/whatsapp-copy.ts` (S-W10 offer, S-W12 job, photo caption)
  - `lib/rider-dispatch/outbox.ts` (rendering, photo send)
  - tests: `lib/__tests__/rider-offer-content.test.ts` (new), `rider-dispatch-slice-c.pg.test.ts` (+1, CI pin 21 → 22)
- **Affects:** rider WhatsApp offer and job messages only. The rider web page is unchanged in this PR.
- **Could break:** an address written without commas gives a shorter area, or none (then only the zone shows). The photo is +1 message per accepted job, counted toward the fair-use limit.
