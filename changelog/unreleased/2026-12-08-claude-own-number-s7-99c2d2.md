## 2026-12-08 — Own number S7a: leave an own number (screen, route, email, M596), connect again (database only), left-number answers, daily key erase, broadcast stop, S6a follow-ups

**What changed.**
- **M596** adds thirteen new functions and changes nothing that exists.
  - **Leave.** `own_number_leave` lets the owner leave their own number with the emailed code. The shop goes back to the shared number, just as at sign-up.
  - **Change.** `own_number_start_change` and `own_number_change` change to a new number that has proved it receives messages. Both steps happen in one transaction: the old number is retired and the new one promoted. If promote refuses, nothing changes.
  - **Connect again.** `own_number_start_again` and `own_number_connect_again` let a shop that left connect an own number again by itself, as the first time, with the emailed code. A suspended shop, one needing support, or one whose number was stolen is still refused. A left number still in its 30 days keeps its receipt pass; the new number is a new row.
  - **Webhook lookup.** `own_number_retired_number` tells the webhook when a message arrives on a left number.
  - **Daily job.** `own_number_keys_to_erase`, `own_number_erase_key` and `own_number_counters_clean` support the daily clean-up.
  - **Support way out.** `private.own_number_way_out` is support only (database owner, two named people).
  - **Retiring a number** writes the `own_number_retirements` record. That starts 30 days in which receipts can still go out (M593) and 30 days in which no other shop can connect the number. It also starts the M595 7-day transfer hold. Retiring ends the shop's bot sessions, follow-ups and conversation bindings on that number, fails its open connect attempts, and cancels its scheduled or sending broadcasts. The number's row is kept with its key and Meta id, inactive, with its digits cleared.
- **Leave screen and route.** WhatsApp Setup's number card gains **Leave** for an own number. The screen shows what changes (approved words W1–W9), then asks for the emailed code and leaves (`GET`/`POST /api/whatsapp/own-number-leave`). Owner only; the database checks owner, session and code again. If no shared number is available, the owner is told (W9) and nothing changes. After leaving, the owner is emailed (W12) at the notice address and the account email.
- **A customer who messages a left number.** For 30 days, STOP and START are recorded for that shop, with the same words and rows as the bot. While the receipt window is open, they get today's STOP/START answer (W11) and any other message gets "{Shop} has moved: {link}" (W10, waaiio.com/m link) once per customer in 24 hours, sent from the left number as a service reply on the shop's Meta account (Meta may charge). Blocked or opted-out customers get no "has moved" answer. No bot or session starts.
- **Daily job.** The cleanup cron now finds left numbers whose 30 days have ended. It unlinks Waaiio's app from that Meta account unless another Waaiio number still uses it, then erases the stored key. The key is erased even if Meta refuses the unlink. The job also removes limit counters nobody has touched for 31 days.
- **Scheduled broadcasts.** A broadcast cancelled before it starts is no longer sent; until now a lost start lock went unnoticed. A broadcast cancelled while sending stops at its next check, every 25 recipients, keeps its "cancelled" status and records what went out.
- **S6a follow-up 1.** A receipt that Meta rate-limits on a left number, or that the pass check blocks before sending, is now retried while delivery attempts remain. When none remain, the owner and Waaiio get the approved "receipt not sent" alert. Until now it was finalized without a receipt and without an alert.
- **S6a follow-up 2.** Bank-transfer notices sent from a left number no longer say "Send *Hi*". That number takes no new chats.

**Files.**
- Migration and ops: `supabase/migrations/596_own_number_leave_change.sql`, `supabase/catalog-deltas/596_own_number_leave_change.json`, `docs/ops/596-own-number-leave-change-rollback.sql`, `docs/MIGRATION_REGISTRY.md`.
- App: `lib/channels/own-number-erase.ts` (new), `lib/channels/own-number-left-inbound.ts` (new), `lib/channels/own-number-leave.ts` (new), `app/api/whatsapp/own-number-leave/route.ts` (new), `components/whatsapp/OwnNumberLeave.tsx` (new), `components/whatsapp/YourWhatsAppNumberCard.tsx`, `lib/own-number-setup-words.ts`, `lib/channels/own-number-connect.ts` (W9 refusal), `lib/channels/channel-resolver.ts` (comment), `app/api/webhook/meta-cloud/route.ts`, `app/api/cron/cleanup/route.ts`, `lib/channels/own-number-cleanup.ts` (comment), `app/api/cron/scheduled-broadcasts/route.ts`, `lib/channels/own-number-receipt.ts`, `lib/payments/send-confirmation.ts`, `app/api/dashboard/pending-transfers/[id]/route.ts`, `app/api/cron/expire-transfers/route.ts`.
- Tests:
  - New: `lib/__tests__/own-number-leave-change-596.pg.test.ts` (with and without M430; both custody routes) `lib/__tests__/own-number-s7-app-db.test.ts` (leave routes, left-number answers, daily job) and `lib/__tests__/own-number-s7-leave-screen.test.tsx` (rendered leave screen).
  - Updated: the S6a receipt tests (rate limit is now retried and then alerted), the broadcast consent tests (new stop cases), the M565 rollback test (runs M596's rollback first) and the M568 test (`own_number_change` may also write a connect record).
  - `ci.yml`.

**Affects.** Leave works for any shop with an own number connected through Facebook, whatever the switch says; while the switch is off, no shop can connect one. Change (S7c) and the connect-again screens come later; their database part is here. Broadcasts and the follow-up fixes apply now. No amount, fee, payout, refund, payer or custody change on any route: leaving only lets receipts finish on the old number and starts the transfer hold.

**Could break.**
- After the 30 days, a left number's Meta account stays linked to Waaiio if Meta refuses the unlink. The refusal is reported and the key is erased anyway, so Waaiio can no longer send from it.
- Up to 25 broadcast messages can go out on a number after its shop left, before the next check stops the broadcast.
- A rate-limited receipt on a left number is retried up to the 3 delivery attempts, within the 30 days; after that the owner is told instead.
- If the leave email cannot be sent, the leave still stands; the failure is reported, not retried.
- A left number's answers are sent from that number on the shop's Meta account, as a service reply (Meta may charge).
- Rollback cannot un-leave a shop. It drops the new functions only (see the rollback file).
