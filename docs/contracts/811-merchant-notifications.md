# Merchant operational notifications — #811

> **Renumbered 2026-11-04 (Owner decisions: option A, staging plan S1).** M499, M502 and M510 (earlier M507) are now M511, M512 and M513, above the Release V3 lock. Evidence below that names the old numbers describes the same SQL under its old file name.

Base: `d02a4139bafd673c21de2119a277b48b326e8a04`. Implementation authorized by Owner; no merge, hosted migration, deployment or live provider send authorized.

## Accepted design

Multiple owner-managed recipients per business. Each destination is a separate recipient record (`whatsapp` or `email`), with label, event preferences, active/revoked state and its own verified consent. Recipients gain no dashboard permissions. Events: `sale`, `payment`, `appointment`, `booking`.

Onboarding success and dashboard settings share the same recipient manager. Setup is optional and pending verification never blocks business creation. WhatsApp link and optional QR are alternative entry points to the same flow; the recipient sends a prefilled message to prove phone ownership and opt in. Email consent uses a separate confirmation link. Neither link GET nor QR display activates a recipient.

New feature data is service-write-only with owner-scoped reads. Owner-authenticated APIs validate all management operations. Invitation token hashes are stored, bounded by expiry, recipient and intended sender channel; atomic verification binds actual WhatsApp sender or email confirmation to the intended recipient. Address changes require new verification. Removing/disabling a recipient suppresses pending delivery. STOP suppresses merchant alerts for that sender/channel while preserving existing customer consent handling; START does not silently reactivate recipients.

Durable notification intents are captured from authoritative committed source state. Fanout is unique per source event/recipient/channel. Only verified enabled recipients receive future events; no historical backfill. Paid notifications require authoritative success/finalization. Appointment versus booking derives from the actual booking type. An unpaid order must not claim payment. Notifications do not change payment fees, custody, settlement, customer confirmation or fulfillment authority.

Use existing guarded sender and approved utility templates, not unrestricted free text. Email is independent of WhatsApp. Persist a dispatch fence before provider submission; recover pre-provider failures with bounded retries, but retain ambiguous submissions for reconciliation rather than blindly resending. Accepted requires a real provider ID; dev-email results are not delivery. Expose status accurately. Legacy notification compatibility must be explicit and avoid duplicate sends to destinations enrolled in the new system, without turning off existing unenrolled recipients.

## Shared API contract

`/api/settings/merchant-notifications?business_id=UUID`: GET lists recipients and readiness; POST adds `{business_id,label,channel,address,events}`; PATCH updates `{business_id,id,enabled,events}`; DELETE revokes `{business_id,id}`. Owner-only. Recipient fields: `id`, `business_id`, `label`, `channel`, `address`, `events`, `enabled`, `verified_at`, `revoked_at`, `created_at`.

`/api/settings/merchant-notifications/enrollment`: POST `{business_id,id}` issues invitation; WhatsApp returns `{url,expires_at}`, email queues/sends verification and returns `{sent:true,expires_at}` only on provider acceptance. Rate limited. `/notifications/confirm` presents email confirmation and explicit POST acceptance; GET never consumes tokens. WhatsApp command (Owner decision 2026-11-29, #1200): `Hi Waaiio! Please send {Business}'s sale, payment, appointment and booking alerts to this number. Reply STOP to unsubscribe. (Code: XXXXXX)`, a 6-character code bound to the invited number and channel; the old `WAAIIO ALERTS <token>` text is still accepted.

Migration M499 reserved locally for this lane after main/registry/open PR inventory; not applied. All worker changes remain in this worktree.

## Acceptance ledger

- [x] Independent Phase A source audits and production aggregate settings read
- [x] Multi-recipient owner APIs and channel-specific confirmation
- [x] Reusable onboarding/settings UI; pending, active, revoked and failure states
- [x] Durable source capture, deduplication, guarded template/email dispatch and safe recovery
- [x] Legacy compatibility and STOP/START regressions
- [x] Real PostgreSQL grants/RLS/claim/rollback/replay evidence
- [x] Behavioral HTTP and rendered UI tests
- [ ] Typecheck/build and affected regressions
- [x] Independent source review across enrollment, dispatch and legacy compatibility
- [ ] Exact-head CI (not run; local evidence is not CI evidence)
- [ ] Separate authorized staging/provider acceptance and production rollout

Production observation on 2026-11-01: 46 whatsapp_config records, all email enabled, zero WhatsApp alerts enabled. Settings are not delivery evidence. No active-production defect severity assigned.

## Rollout configuration (separate authorization required)

1. Apply the full reviewed M499 to staging, verify the RPC grants/owner reads, then exercise consent and source capture there. This reservation is **not an applied migration**.
2. In every sending Meta account, obtain an approved **UTILITY**, `en` template named `name_waaiio_merchant_alert_v1`. This matches the Owner's submitted template in Waaiio Bot; leave that submission in review. Body: `Waaiio merchant update for {{1}}. Event: {{2}}. Reference: {{3}}. Details: {{4}}. You requested operational updates for this business. Open your Waaiio dashboard to review. Reply STOP to stop these alerts.` The four body parameters are business name, event title, source reference, and operational detail. Example values: `Acme Salon`, `Appointment confirmed`, `APT-1042`, `View your dashboard for the schedule and customer details`. No marketing content or customer personal details. Merchant alerts explicitly pass `en`; unrelated callers retain the existing `en_US` default. Static opening text avoids a dangling opening variable; Meta makes the final category/approval decision.
3. Configure working `RESEND_API_KEY` and verified `EMAIL_FROM`, then explicitly enable server-only `MERCHANT_NOTIFICATIONS_ENABLED=true` in the intended environment. Default is off; the disabled feature preserves legacy sends. Missing provider/template readiness retries before submission up to five attempts and then exposes failure.
4. `/api/cron/merchant-notifications` uses existing `CRON_SECRET` authentication and runs every minute, claiming up to 20 destinations per invocation. No browser endpoint sends alerts directly.
5. Verify each destination by email confirmation POST or sending the WhatsApp opt-in command from that phone. A link and QR are alternative ways to open the same WhatsApp message; displaying/opening one does not opt in. The sender channel is consent-bound.
6. Staging provider acceptance must verify real IDs and delivery receipts separately. Queue `accepted` means the provider accepted a submission, **not delivered or read**. `unknown`/`dispatched` require reconciliation; they are never automatically replayed. Operator queries of `merchant_notification_deliveries` show per-destination outcome and bounded reason codes. Delivery-receipt synchronization is not claimed by this implementation.

Source rules: order `confirmed` or `paid_pending_approval` transitions generate one sale event with unpaid-safe wording; pending approval explicitly requests merchant approval. Confirmed scheduling bookings become appointments unless the service is a class; classes, table bookings, and accommodation reservations become bookings. Pending checkout records are not confirmed notifications. Payments require `status=success` plus completed finalization and canonical source foreign keys; cross-tenant conflicting bindings do not fan out. No historical enrollment backfill. Source capture and rollback are in the originating database transaction; notification dispatch never changes payment or settlement state. A capture failure never fails the merchant's write: the alert is skipped and a database warning is raised (Owner decision 2026-11-05). The dispatch fence locks the business row before the recipient row, and takes no lock that conflicts with the foreign-key locks merchant writes hold. Both merchant provider-custody routes remain unchanged.

WhatsApp destinations share the existing per-business monthly allowance (free 50; growth/business 999999) with legacy alerts through an atomic reservation RPC when this feature is enabled. Email delivery is independent. Twenty active destinations per business is the technical abuse bound. Disabling, changing event preferences, STOP, source cancellation, or re-verifying consent prevents stale queued sends before the dispatch fence.

## Local verification checkpoint — 2026-11-01

- Combined application run: 132 passed across eight files, zero skipped. Includes owner-authenticated HTTP handlers, rendered enrollment/onboarding, guarded dispatch and payment compatibility.
- STOP compatibility helper: nine passed, zero skipped. Missing-schema compatibility and fail-closed database errors exercised separately from owner-alert tests.
- Disposable PostgreSQL M499 fixture: 21 passed, zero skipped. Includes real grants/RLS, invitation replay/expiry, transaction rollback, tenant scope, concurrent claims/allowance, STOP lineage and cancellation. This is database evidence, not hosted HTTP/provider certification. The isolated database server was stopped after verification.
- Independent source review identified and corrected five integration gaps before release: owner-authorization key consistency, campaign payment capture, STOP of pending invitations, duplicate legacy invoice/donation payment notices, and legacy sends after STOP. No current production defect classification is asserted by this feature review.
- Full repository TypeScript verification reported 520 test-file diagnostics and zero application-code diagnostics. Two new fixture typing errors were corrected; the affected 40 tests passed again with zero skips. The other 518 diagnostics are in unchanged test files; a clean whole-repository typecheck/build has not been certified. Targeted ESLint found no errors and one ref-cleanup warning in the recipient UI. Initial build could not fetch Google Fonts in the restricted environment. The network-enabled production bundle compiled successfully; its redundant full typecheck was stopped because the separate repository check already identified the test errors. No successful full build is claimed.
- No hosted migration, deployment, live notification send or provider delivery test performed. CI has not run for this branch. Do not mark the feature production-ready from local test counts alone.

## Owner-authorized release-blocker follow-up

On 2026-11-01 the Owner authorized fixing the remaining validation blockers and preparing this feature for release. Main was refreshed to `7f81b7b3`; the unpushed feature branch was rebased onto it. Test-fixture corrections must preserve assertions and security gates, without disabling TypeScript, excluding tests, or changing runtime payment behavior. Final exact-head tests/CI and independent review remain required.

Initial read-only provider/database verification after the Owner selected Waaiio Cipherhq Inc.: the four active shared production country channels reference the Waaiio Bot messaging account; the new template was initially absent. Subsequent read-only review confirmed the Owner submitted `name_waaiio_merchant_alert_v1`, language `en`, Utility, with four body parameters; status was Pending. The corrected contract above supersedes the earlier name/language instructions. No agent provider mutation or template submission has been performed. Template-format reference: https://www.twilio.com/docs/whatsapp/tutorial/message-template-approvals-statuses .

### Follow-up validation and release prerequisites

The repository-wide TypeScript check now exits successfully with no diagnostics. Existing assertions remain intact; fixes update test mocks, required fixture fields, response narrowing and current API signatures. Three trial-date declarations now accept `null`, matching M372 and existing runtime policy, while the original null fixtures are preserved. No runtime trial or payment rule changed.

Local canonical CI bootstrap applied all 433 migration files successfully, including M499, to a disposable database. Independent review checked the fixture corrections. Latest per-file results: cohort A 2,044 passed with three pre-existing intentionally disabled Flutterwave cases; cohort B 1,326 passed with no skips; surface cohort 1,283 passed with no skips plus 78 isolated Engage database tests. Affected nullable-trial/policy rerun: 408 passed (overlaps the surface count). These are local results, not exact-head CI evidence. The full build and wider suite remain separate release checks.

Read-only configuration checks: Resend reports `waaiio.com` verified with sending enabled; Vercel lists a production `RESEND_API_KEY`. The complete project environment-variable metadata list (zero hidden production variables) does not list `CRON_SECRET`, `EMAIL_FROM` or `MERCHANT_NOTIFICATIONS_ENABLED`. `EMAIL_FROM` has the existing verified-domain fallback; `CRON_SECRET` must be configured for authenticated cron dispatch. The new feature flag intentionally defaults off. Configure the secret and enable the flag only in the authorized rollout after schema/template readiness and controlled delivery acceptance.

### PR #813 review corrections

The Owner authorized correcting both P2 review findings. Merchant template readiness and the guarded send now use the submitted `name_waaiio_merchant_alert_v1` / `en` contract. The shared sender accepts an optional language; omitted callers keep their existing `en_US` provider default. Literal provider-contract rejection cases and a real sender/cloud adapter test verify the payload without live egress. Local targeted application evidence: 24 passed, zero skipped.

M499 now verifies all nine privileged function definitions and their search paths, public/anonymous/authenticated execution denial, required service-role RPC execution, and all three tables' RLS before COMMIT. The existing 21 PostgreSQL cases remain intact; nine new cases execute the real verification block against deliberately altered catalogs, prove transaction abort, and prove rollback restores valid state. Local PostgreSQL evidence: 30 passed, zero skipped. This modifies only the new, unmerged migration; no hosted schema changes were made. Final corrected-SHA CI and review evidence are recorded on PR #813.

### Invitation lifetime — Owner decision, 2026-11-01

New email and WhatsApp invitations expire 48 hours after issuance once M502 is applied. Existing invitation timestamps are unchanged; expired or replaced invitations are not revived. Resending still invalidates earlier unconsumed tokens and retains the 60-second issuance throttle. Consumption still requires the bound destination/channel and explicit consent; successful replay remains idempotent, and STOP/revocation cannot be bypassed. M502 replaces only the issuing RPC and preserves service-only execution and its pinned search path. Apply M502 before deploying the corresponding 48-hour email copy. No hosted application is claimed by this source change.

## PR #813 correction checkpoint — 2026-11-02

Owner authorized Codex implementation as an exception to the Claude implementation role. Independent architecture/evidence review agreed to four bounded corrections: assignment-aware shared notification transport with dedicated-business compatibility, platform-scoped consent control replies, complete template pagination, and typed pre-emission recovery.

M507 is a forward migration and is not applied to hosted environments. It records the allowance reservation month atomically at dispatch and provides service-only, claim-bound recovery. Only explicitly proven pre-emission transient failures are eligible; unknown provider or financial outcomes remain terminal for reconciliation. Recovery refunds once in the original accounting month, preserves the attempt bound/backoff, and never revives historical unknown deliveries. M499 remains unchanged.

Local user-visible consent wording uses “business”; provider-owned approved template name/body and internal identifiers are unchanged. Real WhatsApp consent/delivery/STOP and isolated automatic scheduling acceptance remain separate from application/PostgreSQL tests. No global jobs, hosted schema, provider access or production changes are authorized by this checkpoint.

### Rich new-order alert — Owner decision, 2026-12-10 (amends "no customer personal details")

The Owner approved (picker answer "Approve as in mock-up", 2026-12-10) a second UTILITY `en` template, `waaiio_order_alert_v1`, for new-order alerts (`event='sale'` from `orders`, including the inline `new_order` kind). This amends the earlier rule that alerts carry no customer personal details, for this template only:
- **Allowed:** the customer's **first name** (first word of `profiles.first_name`, letters only, ≤40 characters, otherwise "a customer") and the **delivery area** (`orders.delivery_zone_name`). Every confirmed recipient of order alerts sees them, including extra staff numbers already signed up.
- **Never sent:** phone number, email, street address, last name.
- Other values: shop name, order reference, items ("Q × Name (variant)", five at most then "… and N more", ≤300 characters on one line), total, payment words (paid ✅ / deposit paid, balance due / paid, waiting for your approval / not paid yet / free) and "Pickup at your shop", "Delivery to {area}", "Delivery" or "Delivery details in your dashboard". Body, footer ("Reply STOP to stop these alerts") and fixed "View orders" button are defined in `lib/merchant-notifications/order-alert.ts`, which also holds the pre-submit Meta rule check.
- The order is read before the dispatch fence, scoped to the alert's business. If the template is not approved on the sending account, or the order cannot be read, the v1 alert is sent. After the fence there is exactly one send. Price, consent, STOP, fence and billing are unchanged.
- v1 no longer shows a double full stop: trailing full stops are removed from its fourth variable.
- Known limits: an order alert that is captured from a payment row (`event='payment'`) stays v1; the inline price-accepted (`new_order`) alert shows the order template's fixed wording instead of its own title/detail; an order a merchant confirms with no successful payment row reads "not paid yet".
- Creating the template on any Meta account needs a separate Owner OK (staging first).

### Rich confirmed-booking alert — Owner decision, 2026-12-15

The Owner approved ("Approve (Recommended)", 2026-12-15) a third UTILITY `en` template, `waaiio_booking_alert_v1`, for confirmed bookings and appointments (`event` `appointment` or `booking` with `source_table='bookings'`). After the premise was corrected, the Owner chose "Confirmed now, others later": cancelled and rescheduled booking alerts do not exist today and would be new paid alerts, so they are a separate change.
- **Layout:** heading "📅 *Booking confirmed for {shop}*", then "Booking {ref} for {first name}.", then the service, when ("Tue 16 Dec, 2:00 PM", as stored, with no timezone shift) and payment lines, then "Please open your Waaiio dashboard to see or manage this booking."
- **Footer and button:** the footer is "Reply STOP to stop these alerts". The button is "View bookings", linking to `/dashboard/reservations` (the Bookings page).
- **Privacy:** the same first-name rule as the order alert. The source is `profiles.first_name`, or the booking's guest name when there is no profile. Phone, email and last name are never sent.
- **Service:** `services.name`, or `appointments.name` for appointment bookings, both scoped to the business.
- **Payment words:** taken from the canonical #381 balance (`getEntityBalance`: successful payments minus refunds), never the configured deposit alone. They read "paid ✅", "deposit paid, balance due", "not paid yet", or "see your dashboard" when no price is known. A booking covered by an active package redemption, with no payment of its own, reads "paid ✅". A hand-confirmed deposit counts only when the booking has no payment history. A missing service or date also shows "see your dashboard", and so does a drop-off item (`metadata.is_dropoff`) in place of its placeholder date and time.
- **Fallback:** the booking is read before the dispatch fence, scoped to the alert's business. If the template isn't approved, or the read fails, v1 is sent. Reservations (the `reservations` table and `bookings` with `flow_type='table_reservation'`) stay on v1. Charged-alert counts include the new template name.
- Creating the template on any Meta account needs a separate Owner OK (staging first).
