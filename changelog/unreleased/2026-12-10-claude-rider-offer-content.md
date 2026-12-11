## 2026-12-10 — Rider job messages: pickup and drop-off areas, map links, order note, first name, item photo

- **What changed (Owner decisions and approved wording 2026-12-10, PR 1 of 4, no migration):**
  - **Offer** (S-W10, before Accept): "📍 Pick up: {shop neighbourhood, city}" and "🏠 Drop off: {street, area} ({zone})", never a house number. It replaces the "Area: {zone}" line, and a line with no data is left out.
  - **Job accepted** (S-W12): a 🗺️ Google Maps search link under each address, "📝 Note: …" when the order has a customer note (cut to 300 characters; the bot's "Pickup order" marker is not a note), and the customer's first name only (the phone stays).
  - **Item photo:** one WhatsApp image of the main item (highest quantity × price) right after the job message, only when that product has an https photo. It is best effort: a failed photo never resends the job.
  - **Picked up** (S-W13): the drop-off address and its map link are repeated.
  - **Rider web page:** the offer line shows "pickup area → drop-off area"; the job card gets "Open map" links, the note, the first name and the photo.
  - Translations (pcm, yo, ig) keep addresses, links, names and notes protected.
- **Files:**
  - `lib/rider-dispatch/places.ts` (new)
  - `job-view.ts`, `whatsapp-copy.ts`, `outbox.ts`, `web.ts`, `web-copy.ts`
  - `components/rider/RiderWeb.tsx`
  - tests:
    - `lib/__tests__/rider-offer-content.test.ts` (new), with fixtures freezing every other message as on main 81cc2bac9 and helper `lib/__tests__/helpers/render-copy.ts`
    - `rider-dispatch-slice-c.pg.test.ts` (+1, CI pin 21 → 22)
    - `rider-web-session.pg.test.ts`
    - `rider-web-ui.test.tsx`
- **Affects:** what riders see on WhatsApp and the rider web page. No other message changes (a test proves this).
- **Could break:** an address written without commas gives a shorter area, or none (then only the zone shows). The photo adds 1 message per accepted job, counted toward the fair-use limit.
