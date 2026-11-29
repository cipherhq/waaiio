## 2026-11-29 — Settings saves no longer undo alert switches or checklist skips (businesses.metadata merge)

**What changed:**
- **The bug** (reviewer-b on PR #1198): dashboard screens saved the whole `businesses.metadata` object from the copy loaded with the page. A stale copy (another tab, another device, or a server write after page load such as the first WhatsApp alert agreement setting `notification_preferences`, or a checklist Skip writing `onboarding_checklist`) overwrote every newer key.
- **New owner-only route** `app/api/business/metadata/route.ts` (POST `{ business_id, set?, unset? }`): it checks ownership with `authenticateRequest`, rejects cross-origin and non-JSON requests, and allows only the listed top-level keys the owner's screens already saved. Server-managed keys such as `onboarding_checklist` are refused. It merges with a compare-and-swap on `businesses.updated_at`, up to 3 attempts. A concurrent write is re-read and kept, never overwritten.
- **New helper** `lib/business-metadata/merge.ts` (`mergeBusinessMetadata`, `OWNER_EDITABLE_METADATA_KEYS`). It uses the same pattern as the onboarding checklist route and `mergeBookingMetadata`.
- **New browser helper** `lib/business-metadata/save.ts` (`saveBusinessMetadata`). It returns `{ error }`, so each screen keeps its existing success and failure handling and wording.
- **Screens switched to send only their own keys:**
  - Settings → Notifications (`notification_preferences`)
  - Settings → Features: queue, ordering, and daily reply limit (blank removes `customer_daily_reply_limit`)
  - Settings → Business: time format and booking settings
  - Settings → Payments: bank transfer switch, checkout settings and shipping
  - Waitlist auto-notify, Referrals settings and Loyalty settings (`app/dashboard/{waitlist,referrals,loyalty}/page.tsx`)
- **Server:** `app/api/queue/toggle-pause/route.ts` now flips `queue_paused` through `mergeBusinessMetadata`, decided on the re-read metadata. Its notifications and response are unchanged.
- **Not changed:** `app/api/onboarding/checklist/route.ts` already had compare-and-swap. The SQL alert functions (M562/M563) use an atomic `jsonb_set`. No migration, RLS, trigger or grant change. Owners keep exactly the access they had (RLS `owner_id = auth.uid()`). No wording or UI change.
- **Tests:**
  - `lib/__tests__/business-metadata-merge-route.test.ts`: real handler, real ownership check, real compare-and-swap. Covers 401, 403 not-owner, 400 unknown or server-managed key, cross-origin, concurrent write preserved, persistent conflict leaves data unchanged, and toggle-pause preserving a concurrent write.
  - `lib/__tests__/business-metadata-tab-saves.test.tsx`: each screen rendered and saved; the body holds only its keys and there is no direct `businesses` write.
  - `business-tab-pre-booking-types`, `business-tab-special-requests-table-only` and `p1-queue-toggle-pause-route` now read the save from the new route. Their assertions are unchanged.

**What it affects:** every merchant dashboard save listed above, and pausing or resuming the queue.

**What could break:**
- A save now fails, with the screen's existing error handling, if three concurrent writes in a row race it.
- An admin impersonating a business now gets a failed save instead of a silent no-op, because RLS never let admins write `businesses`.
- `notification_preferences` is still saved as one whole value from the screen's state. An alert default set by the first WhatsApp agreement after the Notifications screen loaded is replaced when that screen is saved. This matches the switches the merchant saw.
- A new dashboard screen that saves a metadata key must add the key to `OWNER_EDITABLE_METADATA_KEYS`.
