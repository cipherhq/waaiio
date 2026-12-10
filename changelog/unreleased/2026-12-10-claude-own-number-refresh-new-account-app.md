## 2026-12-10 — Own number: Reconnect accepts the same number under a new Meta account, then sets the shop up again there (app, needs M612)

**What changed (#1336 r9, Owner-approved 2026-12-10; needs M612, PR #1338, applied first):**
- `app/api/auth/facebook/discover/route.ts` (S2): for a Reconnect, when the stored Meta account is not among the accounts the new key can send for, the first such account (in Meta's order) that holds the shop's own phone id and digits is used, and the sign-in is narrowed to it. The refusal log gains `own_phone_in_new_account` (yes/no only), and its can-send value is worked out inside the log's try.
- `app/api/auth/facebook/callback/route.ts` (S2a, S11): another account passes the check before the one-use sign-in is used up only when a read-only peek (`peekSignupSession`, `lib/whatsapp/embedded-signup-session.ts`) shows discover narrowed the sign-in to exactly that account and the shop's phone. After the reply, a Reconnect that moved accounts runs `afterOwnNumberMove`. That republishes forms (none started after 200 s), then re-creates templates and syncs the catalog (only if the shop had one), both raced to 280 s.
- New `lib/channels/own-number-forms.ts`:
  - the "missing form" rule (S10a);
  - the after-move work (S10, S11);
  - the scheduled pass (S12): one automatic retry where it cannot make a duplicate, then one owner email (new notice kind `forms_missing` in `own-number-notify.ts`, Owner-approved words) and one support alert (failure area `own_number_forms`) per move.
- The scheduled pass reads past the first 200 moves (up to 5 pages). A failure before the owner notice is recorded gives the per-move claim back (M600 `own_number_take_hit` / `own_number_give_back`), so a later pass sends it. An event form is retried and finished only while its event is upcoming and published; `finishKnownNativeForm` checks this as a fresh publish does.
- New cron `app/api/cron/own-number-form-retry` (every 10 minutes, `vercel.json`).
- New admin route `app/api/admin/own-number-forms` (S13 Finish tool: admin with aal2, audited, rate-limited per shop, claim-first; a "Start again" marks its fresh row as the form's one automatic retry, so the retry job never tries it twice), shown in the admin Channel Changes page (`admin/src/components/OwnNumberForms.tsx`). The admin menu is unchanged.
- New route `app/api/whatsapp/forms-missing` (S14) and `components/dashboard/FormsMissingBanner.tsx` on the WhatsApp connect page and the Forms page, with the Owner-approved words. It checks again every 2 minutes for 30 minutes, when the tab is shown again, and right after a Reconnect on the connect page.
- Two route bodies moved into shared functions, with no change in behaviour:
  - `app/api/forms/native-flow/publish/route.ts` → `lib/whatsapp-forms/publish-native-form.ts`;
  - `app/api/catalog/sync/route.ts` → `lib/channels/catalog-sync.ts`.

**What it affects:** only Reconnects where Meta returns the shop's number under a new Messaging Account. A same-account Reconnect, a first connect, connect again, a change of number and leave are unchanged. Own numbers stay closed (mode off) until this passes on staging.

**What could break:**
- If this ships before M612 is applied, a move is refused by the old database function (`number_mismatch`), as today.
- The merchant publish and catalog sync routes now run through shared functions; their existing tests cover them.
