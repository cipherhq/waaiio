## 2026-12-10 — Rider web hardening (switched off; M611)

**What changed.** Follow-up to slice D (#1334), from its final reviews. Rider dispatch stays switched off.
- A failed session read now answers 503 and keeps the rider's cookie. Only the database's "no session" answers 401 and signs out. Files: `lib/rider-dispatch/web.ts` (`RiderSessionUnavailable`), `app/api/rider/session/route.ts`, `app/api/rider/action/route.ts`, `lib/rider-dispatch/web-http.ts`.
- Limits: each rider gets 60 a minute, keyed by their session or sign-in cookie, so riders behind one address no longer share a bucket. Each address has a ceiling of 600 a minute. A per-minute refusal answers `slow_down`; the database's hourly sign-in limits still answer `too_many` (S-W64). File: `web-http.ts`.
- Page (`components/rider/RiderWeb.tsx`):
  - shows a note when a refresh fails (W1);
  - shows a message when a tap is refused (W2);
  - shows "wait a minute" for the per-minute limit (W3).
  - W1–W3 wording was approved by the Owner on 2026-12-10, in English (`lib/rider-dispatch/web-copy.ts`).
  - Sign-in polling runs one request at a time, ignores late answers, and keeps waiting on 429/5xx.
  - Coming back to the tab reads once.
  - Only the server-built shop link is tappable (`ActionResult.link`).
- Block check: the page asks the database (`svc_rider_barred_shops`, the same rule as dispatch) instead of reading whole block and opt-out lists. A web invite answer for a shop that is not shown is refused (S-W46).
- Repeat RIDER LOGIN: sending the same code again re-sends the S-W54 prompt. The newest prompt is the one that confirms (`lib/rider-dispatch/inbound.ts`).
- M611 (`supabase/migrations/611_rider_web_hardening.sql`, rollback `docs/ops/611-rider-web-hardening-rollback.sql`):
  - the index `messaging_opt_outs (business_id) WHERE resubscribed_at IS NULL`;
  - `private.rider_barred_shops` and its `svc_` wrapper, service_role only;
  - `rider_web_login_start` releases an expired code before an insert;
  - `rider_web_login_prompt_sent` stores the newest prompt for a pending sign-in.
- PG17 catalog delta: `supabase/catalog-deltas/611_rider_web_hardening.json` (5 changes).
- A refused tap with no server message (any 4xx/5xx, or offline) shows W2.
- F71 "Message shop" is deferred by the Owner (2026-12-10) and not built.

**What it affects.** Only `/rider` and `/api/rider/*`, and RIDER LOGIN on Waaiio's shared numbers, all of which are behind `rider_dispatch_enabled` (off). The new index on `messaging_opt_outs` serves every reader of a shop's opt-outs.

**What could break.**
- Applying M611 takes a short write lock on `messaging_opt_outs` while the index builds.
- Customer suspension now also hides every shop on the rider page, because the page uses dispatch's rule. Dispatch already sent no offers to a suspended number.
- Tests: `rider-web-session.pg.test.ts` (22), `rider-web-ui.test.tsx` (29), `rider-web-gate.test.ts` (4), and the M599 rollback test, which now rolls M611 back first.
