## 2026-12-10 — Rider invite: "Deliver for {shop}" join text and short waaiio.com/m/{BOTCODE}/r/{code} link

- **What changed (Owner decisions, 2026-12-10):**
  - **Join text.** The invite link now opens WhatsApp prefilled "Deliver for {shop} — press send to accept the invitation. Code: {code}" instead of "RIDER JOIN {code}". The handler accepts both forms through the same `RIDER_JOIN_CODE`, which reads the code after "Code:". The shop name is display only and is never read, so the code alone decides. Refusals are unchanged: wrong number, expired, invalid.
  - **Short link.** New invite links are `waaiio.com/m/{BOTCODE}/r/{code}`, built by the server from the shop's bot code. The riders page shows this link and Copy and Share use it; the WhatsApp "add rider" reply uses it too. The new route refuses, as an invalid link, a code that is not one of that bot code's shop's invites.
  - **Saved number (reviewer P3).** Adding a rider on the dashboard now saves the number in canonical E.164 form (libphonenumber), so "+44 07911 123456" is saved as +447911123456 without the trunk 0. Numbers already saved are unchanged.
  - **Safe links (reviewer B).** The shop name in the join text is cut at 80 whole characters, so an emoji is never split. If a name still cannot be put in the link, the link falls back to "RIDER JOIN {code}" instead of failing. A bot code that the /m links would not accept keeps the long link.
  - **Old links.** `/m/{businessId}/rider/{code}` still works and now opens with the same join text. A shop without a bot code still gets the long link.
- **Files:**
  - `lib/rider-dispatch/ids.ts` (`RIDER_JOIN_CODE`, `riderJoinText`)
  - `lib/rider-dispatch/server.ts` (`riderInviteLink` takes an optional bot code; `shopBotCode`)
  - `app/m/[businessId]/r/[code]/route.ts` (new)
  - `app/m/[businessId]/rider/[code]/route.ts`
  - `app/m/resolve.ts` (returns the shop name, additive)
  - `app/api/riders/route.ts` (short link; saves the canonical number via `canonicalRiderPhone`)
  - `lib/rider-dispatch/inbound.ts` (the add-rider reply link)
  - tests: `lib/__tests__/rider-join-text.test.ts` (new), `rider-dispatch-slice-c-handler.test.ts`, `rider-dispatch-slice-b-routes.pg.test.ts` (+1 test, CI pin 17 → 18), `rider-phone-input-share.test.tsx` (+1 test)
- **Affects:** new rider invite links and what the rider's WhatsApp opens with. Invites already sent keep working.
- **Could break:** a phone that rewrites the prefilled text beyond dash, case and spacing changes would not match. "RIDER JOIN {code}" still works as a fallback.
