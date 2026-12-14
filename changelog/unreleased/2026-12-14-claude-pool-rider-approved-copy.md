## 2026-12-14 — Pool rider "approved" message no longer asks for "On duty"

- **What changed:** `RIDER_COPY.approved` in `lib/waaiio-delivery/riders/copy.ts` now reads: "You're approved ✅ We'll message you here when Waaiio deliveries start in your area. Save this number so you don't miss it." (Owner, 2026-12-14). The old W-D62 text told newly approved pool riders to send "On duty" and their location, but going on duty, job assignment and payouts for pool riders are not built yet (planned PR-5/6/7), so "On duty" fell through to the general shared-number bot.
- **Files:** `lib/waaiio-delivery/riders/copy.ts`, `lib/__tests__/waaiio-delivery-riders-route.test.ts` (new exact-text pin).
- **Affects:** only the WhatsApp message sent from Waaiio's platform number when an admin approves a pool rider (`app/api/admin/waaiio-delivery/riders/route.ts`). Shop riders (`lib/rider-dispatch`) are unchanged.
- **What could break:** nothing functional; the message text only. When pool-rider on-duty (PR-5) ships, this message must be revisited so approved riders are told how to go on duty.
