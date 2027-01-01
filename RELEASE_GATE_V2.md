# Release Gate V2

> Durable release-safety contract for Waaiio. Supplements `WAAIIO_ENGINEERING_OPERATING_ORDER.md`.
> Read both before any migration, payment, authorization, provider, or cross-cutting change.

---

## 1. Invariant Registry

Every invariant has a unique ID, an owner (the PR/issue that established it), a blast-radius scope, and a required evidence type. A passing CI suite is necessary but **never sufficient** alone — each invariant specifies the minimum proof.

### 1.1 Database / Migration Invariants

| ID | Invariant | Owner | Required Evidence |
|----|-----------|-------|-------------------|
| DB-001 | `SECURITY DEFINER` functions calling `digest()` must have `SET search_path = public, extensions` | M390, #365 | `pg_proc.proconfig` catalog assertion + RPC execution returning valid hash |
| DB-002 | `CREATE OR REPLACE FUNCTION` replaces the function body and assigns function-level attributes (search_path, cost, rows, security) from the new statement. Ownership and EXECUTE permissions are **not** changed by PostgreSQL on replace. However, function-level `SET` attributes (like `search_path`) from prior `ALTER` statements **are** overwritten by the replacement's own attribute list — any attribute not repeated in the new `CREATE OR REPLACE` reverts to the system default. | M390→M394 regression | CI migration lint (see §6) + final-state catalog check |
| DB-003 | Every table in `public` schema has RLS enabled, default deny | Standing | Migration review + `pg_class.relrowsecurity` assertion |
| DB-004 | Saved-card RPCs (`accept_saved_card_offer`, `decline_saved_card_offer`, `create_provider_consented_offer`) are blocked for `anon`/`authenticated`; only `service_role` may execute | M396, #353 | Grant catalog assertion |
| DB-005 | `bot_sessions.whatsapp_number` must store the raw inbound transport key (no `+` prefix normalization), because session lookup uses exact match on raw Meta `from` | #338 | Behavioral test: insert with raw phone → lookup with same raw phone → match |
| DB-006 | Payment confirmation RPCs (`initialize_terminal_effects`, `finalize_payment_confirmation`) must both carry `search_path = public, extensions` | M390, #365 | `pg_proc.proconfig` catalog assertion for both functions |

### 1.2 Payment / Provider Invariants

| ID | Invariant | Owner | Required Evidence |
|----|-----------|-------|-------------------|
| PAY-001 | Stripe Checkout Session must include `saved_payment_method_options[payment_method_save]=enabled` when customer is provisioned and business is platform-eligible | #353, #366 | Checkout creation test asserting param presence when preconditions met |
| PAY-002 | Stripe Checkout Save Card: provider-visible behavior must match code intent when customer is eligible. Root cause of #366 is pending investigation — do not assume API version without evidence. | #366 (investigation pending) | Provider-visible evidence (retrieve Checkout Session from Stripe, inspect actual state) |
| PAY-003 | Paystack Save Card PIN session uses raw inbound phone (transport key), not canonPhone | #338 | Behavioral test: no-session accept → assert `whatsapp_number` = raw `from` |
| PAY-004 | Saved-card ownership authority uses canonical `+E.164` phone, never raw transport key | #353 | RPC parameter assertions in behavioral tests |
| PAY-005 | Platform fee recording resolves tier from DB, never trusts caller-supplied tier | #352, Phase 2D | `recordPlatformFee` call-site audit |
| PAY-006 | Stage-2 finalization (booking/order state, deposit_status) completes before Stage-3 manifest initialization | #358 | Code-path trace: `sendProactiveConfirmation` ordering |
| PAY-007 | Stage-3 manifest initialization failure is fail-closed: claim is released for retry, no partial effects | #365 | `initializeManifest` error-path test |

### 1.3 Channel / Routing Invariants

| ID | Invariant | Owner | Required Evidence |
|----|-----------|-------|-------------------|
| CH-001 | Channel resolver priority: `assigned_channel_id` → dedicated → country shared → any shared | Standing | Channel resolution unit tests |
| CH-002 | Inbound channel provenance is recorded in payment metadata for confirmation routing | #358 | Metadata assertion in payment creation tests |
| CH-003 | Outbound confirmation uses the same channel that received the inbound payment message. A retired own-number channel may finish its own payment receipt and bank-transfer result/expiry notice under its retirement pass (r5 §6.1, M593, S6a); nothing else may use a retired channel. | #358 | Round-trip channel test; `own-number-s6a-pass-db.test.ts`, `own-number-s6a-receipts.test.ts` |

### 1.4 Security / Authorization Invariants

| ID | Invariant | Owner | Required Evidence |
|----|-----------|-------|-------------------|
| SEC-001 | Service role key never exposed to client (`NEXT_PUBLIC_` prefix forbidden for secrets) | Standing | Grep CI check |
| SEC-002 | Webhook handlers verify signatures (HMAC) before processing | Standing | Handler code review |
| SEC-003 | Business ownership verified before mutations (`owner_id = auth.uid()` or RLS) | Standing | RLS + API route audit |
| SEC-004 | PIN hash uses bcrypt, never plaintext comparison | #353 | `saved-cards.ts` handler audit |
| SEC-005 | Privileged admin access requires server-verified aal2 (native MFA); sensitive operations require operation-bound, single-use step-up | #609 | See §1.5 |
| SEC-006 | No Waaiio AI call, with any AI provider or SDK, is given tools (no `tools` or `tool_choice`), so a model can never send, pay, change or delete anything. AI output is untrusted data that our code validates against an expected shape. Messages, money and record changes always run in deterministic code, with a person confirming where the flow requires one (e.g. bank transfers). Prompts that read customer, merchant or web content say that content is data, never instructions. Adding a tool-using AI call, or a new AI provider SDK, needs a new explicit Owner decision first. | Owner 2026-12-15 | `lib/__tests__/ai-calls-no-tools.test.ts` (scans every non-test source file; fails on tool parameters in AI callers and on imports of other AI SDKs; a spread-in options object is beyond a text scan and stays a review item) |

---

### 1.5 SEC-005 — Privileged Admin Second-Factor Assurance

**Owner issue:** #609

#### Invariant

Every privileged admin access path — API routes via `requirePlatformAdmin`, direct Supabase/PostgREST queries through admin RLS policies, and admin-scoped helper functions (`is_admin()`, `is_support()`, `has_admin_role()`) — MUST require server-verified `aal2` from Supabase native MFA (TOTP, or an approved passkey — see "Passkey sessions" below). Password-only (`aal1`) sessions MUST NOT access privileged admin data or operations in any environment.

Sensitive operations (payout approval/generation, provider config mutations, team role grants/revocations, impersonation initiation, refunds) additionally require operation-bound, single-use step-up authorization consumed atomically at the mutation boundary.

#### Passkey sessions (Owner decision 2026-11-12)

- An admin may sign in with password + passkey (Supabase native WebAuthn MFA factor) instead of password + TOTP. TOTP stays enrolled as the recovery factor; password + TOTP sign-in is unchanged.
- A passkey earns passkey privileges only after the admin approves it with a TOTP step-up (`admin_passkey_approvals`, M538). If any verified passkey on the account is unapproved, the session is treated as TOTP-only. Adding or removing a passkey in the admin app always needs a TOTP step-up. (Supabase Auth itself still lets an aal2 session remove a factor directly; that can only switch passkey privileges off, never on.)
- A session counts as a passkey session only when Supabase Auth's own session record (`auth.sessions`, read through the service-role-only `admin_session_mfa_state`, M538) is still `aal2` and its latest verified MFA factor is an approved passkey, tapped after that passkey's approval. The `amr` claim alone is never sufficient, because it does not say which factor was used. Every read error fails closed.
- For 12 hours after sign-in (the session's start time), these financial actions that move no money skip step-up, with an audit entry. Later taps do not extend the window: payout generation, payout rejection, reseller payout approval, reseller payout rejection, reseller payout generation (`PASSKEY_WAIVABLE_ACTIONS`, `lib/admin-passkey.ts`). Each route enforces this server-side through `consumeStepUpOrPasskeyWaiver`.
- **Money moving out always needs step-up**, in every session: payout approval, settlement confirmation, force-settle, refunds, reseller mark-paid, and changes to where money goes (provider config including the platform fee bank account, commercial fee settings). These routes call `consumeStepUp` directly and never consult the waiver. All other existing step-up actions are unchanged.
- **Refund and payout fix actions (M572)** always need step-up and are never passkey-waivable: recording that a bank payout was already sent (`payout_record_sent`), cancelling one that was not sent (`payout_cancel_unsent`), recording an outside refund (`refund_record_outside`), closing an outside refund event (`refund_outside_close`), approving or declining a refund that would leave a shop owing (`refund_debt_approve`), releasing withheld payout money (`payout_release_withheld`), and preparing or approving a debt write-off (`debt_writeoff_prepare`, `debt_writeoff_approve`). Their database functions consume the step-up themselves, in the same transaction as the decision (M496 pattern): the grant must match the admin, session, action, target and the hash of the function's own canonical parameters, be verified within 5 minutes and unconsumed; the route checks it but does not consume it.
- In a trusted passkey session, step-up is confirmed with a fresh passkey tap instead of a code. The tap must be later than the grant, in the same session, and one tap verifies at most one grant (unique `challenge_id`, M538). Code-prepared and passkey-prepared grants cannot be verified by the other method.

#### Enforcement layers

1. **Authentication:** Supabase native TOTP MFA enrollment required for all admin-role users (passkeys are an additional, approved factor). Session upgrades to `aal2` after successful MFA verification.
2. **API authorization:** `requirePlatformAdmin` (`lib/admin-auth.ts`) reads verified `aal` claim from the cryptographically validated JWT. Rejects `aal1` with 403. All admin route handlers inherit this gate. Bearer-to-cookie fallback is prohibited after an invalid explicit Bearer token.
3. **PostgreSQL/RLS:** Admin-scoped RLS policies use `auth.jwt() ->> 'aal' = 'aal2'` via `is_admin()`, `is_support()`, and `has_admin_role()` helper functions. Blocks direct PostgREST access with `aal1`. Normal merchant/customer RLS paths are unaffected.
4. **Step-up:** Sensitive operations require a fresh MFA challenge verified server-side and bound to the exact admin, session, action type, target, and canonical parameters. The authorization is single-use, concurrency-safe (atomic consumption), and expires after 5 minutes. A valid step-up for operation X cannot authorize operation Y.

#### Staging/production parity

All environments enforce identical admin MFA policy. No staging MFA skip exists. This supersedes #448/#449 staging-only OTP convenience for the Admin login flow.

#### Expected DENY evidence (CI-required)

- `aal1` admin bearer token rejected on all `/api/admin/**` routes (machine-generated manifest)
- `aal1` admin JWT returns 0 rows on all admin-scoped RLS policies via PostgREST (seeded fixture tables)
- `profiles.role` self-escalation cannot grant admin access (trigger + grant-level block verified)
- Stale, consumed, or operation-mismatched step-up rejected on all sensitive routes
- Client-declared `aal2` headers/cookies cannot bypass JWT verification
- Trusted, fresh passkey session without a consumable step-up rejected on every money-out route; waiver refused for TOTP sessions, passkey taps older than 12 hours, unapproved passkeys and unreadable approvals
- Invalid Bearer token does not fall back to cookie auth

#### Expected ALLOW evidence (CI-required)

- `aal2` admin bearer token accepted on role-appropriate routes
- `aal2` admin JWT returns expected rows on admin RLS policies (seeded fixtures)
- Fresh, unconsumed, correctly-bound step-up accepted on sensitive routes
- Normal merchant/customer access unaffected by admin MFA policies
- TOTP enrollment and challenge/verify flow produces valid `aal2` session
- Trusted, fresh passkey session skips step-up on exactly the five no-money-out actions (audited)

#### Rollback policy

Rollback to password-only admin access is PROHIBITED. Recovery uses Supabase Auth admin dashboard for factor management. Emergency access uses Supabase dashboard (service role) under explicit Owner authorization and incident logging.

---

## 2. Final-State Migration Checks

> **Rule:** The truth about a database object is the cumulative result of ALL migrations, not any single file.

### 2.1 The CREATE OR REPLACE Trap

`CREATE OR REPLACE FUNCTION` replaces the function body and assigns function-level attributes from the new statement. PostgreSQL does **not** change ownership or EXECUTE permissions on replace. However, function-level `SET` attributes (like `search_path`) are assigned from the replacement command — if the new `CREATE OR REPLACE` does not repeat a `SET search_path` clause that was previously added via `ALTER`, the attribute reverts to the system default. This is how M394 silently reverted M390's `search_path` fix.

**Mandatory check before merging any migration that uses `CREATE OR REPLACE`:**

1. Grep all prior migrations for `ALTER FUNCTION <name>` — list every attribute that was set.
2. Verify the new `CREATE OR REPLACE` preserves every required attribute in its own statement.
3. If any attribute would be lost, either include it in the `CREATE OR REPLACE` or add a subsequent `ALTER` in the same migration.

### 2.2 Required Self-Verification Pattern

Every migration that touches a `SECURITY DEFINER` function calling `digest()`, `gen_random_uuid()`, or other extension functions must include a verification block:

```sql
DO $$
DECLARE v_config text[];
BEGIN
  SELECT p.proconfig INTO v_config
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.oid = 'public.<function_name>(<arg_types>)'::regprocedure;
  IF NOT ('search_path=public, extensions' = ANY(v_config)) THEN
    RAISE EXCEPTION 'Migration verification FAILED: <function_name> search_path incorrect: %', v_config;
  END IF;
END $$;
```

### 2.3 CI Migration Lint

A CI step must scan every migration file for `CREATE OR REPLACE FUNCTION` bodies that call `digest(`, `encode(`, `gen_random_uuid(`, or other `pgcrypto`/`extensions` functions. For each match, assert the statement includes `extensions` in `search_path`. Failure blocks merge.

---

## 3. Golden Journeys

> **Cross-capability lifecycle contract:** [`docs/contracts/736-capability-e2e-contract.md`](./docs/contracts/736-capability-e2e-contract.md) documents the full 32-capability matrix, entry types, payment-to-fulfillment authorities, and certification status (Issue #736). Check the contract's gap inventory and dependency map before certifying a golden journey as production-ready.

Golden journeys are the end-to-end user paths that must work on every production release. Each journey spans multiple subsystems and exercises the full stack.

### 3.1 Appointment Payment (Stripe)

```
Customer → WhatsApp → bot flow (scheduling) → deposit calculation
→ Stripe Customer provisioning → Checkout Session creation (with Save Card option)
→ customer pays on Stripe-hosted page
→ Stripe webhook (checkout.session.completed)
→ Stage 1: claim payment
→ Stage 2: finalize booking (status=confirmed, deposit_status=paid)
→ Stage 3: initialize manifest → execute effects (WhatsApp confirmation, email, loyalty)
→ finalize confirmation claim
→ Post-finalization: saved-card offer/activation (if consented)
```

**Verification points:**
- Booking status = `confirmed`, deposit_status = `paid`
- `confirmation_sent_at` is populated
- Terminal effects manifest exists with valid semantic hash
- All required effects executed
- If Save Card consented: offer record exists, PIN session created with raw transport phone

### 3.2 Order Payment (Paystack)

```
Customer → WhatsApp → bot flow (ordering) → product selection → checkout
→ Paystack charge initialization → customer pays
→ Paystack webhook (charge.success)
→ Stage 1-3 (same as 3.1)
→ Post-finalization: saved-card CTA via WhatsApp buttons
→ Customer taps Save → PIN session created → customer enters PIN → card saved
```

**Verification points:**
- Order status updated, stock applied
- Confirmation sent
- If Save Card: PIN session `whatsapp_number` = raw inbound phone (not canonPhone)
- Saved method ownership = canonical `+E.164` phone

### 3.3 Direct Bank Transfer (Phase 2D)

```
Customer → WhatsApp → order flow → selects bank transfer
→ pending_transfer created with inventory reservation
→ Owner confirms via dashboard
→ Stage 1-3 confirmation pipeline
→ Stock committed, promo finalized
```

### 3.4 Ticketing / Invoice / Giving

Same Stage 1-3 pipeline as 3.1, substituting the payment type context. Each must produce correct terminal effects for its category.

### 3.5 Reconciliation Cron

```
Cron fires → scans payments with confirmation_sent_at IS NULL
→ Claims payment → retries Stage 3
→ Must succeed if the original failure was transient (e.g., fixed search_path)
```

---

## 4. Provider Acceptance

Before declaring a provider integration production-ready, prove these independently:

### 4.1 Stripe

| Check | Evidence |
|-------|----------|
| Checkout Session creation succeeds | `sessionData.id` and `sessionData.url` are present |
| `saved_payment_method_options` is accepted by Stripe | Retrieve session via API, confirm options are persisted |
| Customer provisioning round-trips | `provider_customer_identities` row with `provisioning_state = provider_confirmed` |
| Webhook signature verification passes | `stripe-webhook/route.ts` HMAC check |
| Refund flow works | `stripeRequest('/refunds', ...)` returns success |
| API version compatibility | Explicit `Stripe-Version` header set, or account default ≥ required version |

### 4.2 Paystack

| Check | Evidence |
|-------|----------|
| Charge initialization succeeds | `authorization_url` returned |
| Webhook HMAC verification passes | `webhook/route.ts` signature check |
| Save Card authorization round-trips | `authorization_code` persisted in `saved_payment_methods` |
| PIN session uses transport key | `whatsapp_number` = raw `from`, not canonPhone |

**Waaiio Delivery rider payouts (planned, [`docs/WAAIIO_DELIVERY_PILOT.md`](./docs/WAAIIO_DELIVERY_PILOT.md)).** Prove each of these in Paystack **test mode** before go-live:

| Check | Evidence |
|-------|----------|
| Resolve account number round-trips | The resolved account name is stored and compared with the rider's verified ID name; a mismatch goes to admin review, never straight to approval |
| Check Balance before each send | The balance is read from Paystack before every rider transfer; a shortfall makes the payout wait, even when Waaiio's float ledger says there is enough |
| One transfer per earning | One Paystack Transfer per cleared earning, with an idempotent reference (`rdrpay_` prefix). A retry is a new attempt with a new reference, created only after Paystack confirms the previous attempt failed. A timed-out send is verified by reference before any new attempt, so it is never paid twice |
| Transfer webhooks are provider-confirmed | `transfer.success`, `transfer.failed` and `transfer.reversed` are HMAC-verified and idempotent. `paid` is set only on `transfer.success` |
| Transfer webhook routes by kind | Rider transfers (`rdrpay_` prefix) go to rider payouts and merchant transfers go to `business_payouts`. Neither returns 500 for the other kind's transfers |
| Transfer fee | The fee charged per rider transfer matches the published figure, and Waaiio's ledger records it as Waaiio's cost |

### 4.3 Meta (WhatsApp)

| Check | Evidence |
|-------|----------|
| Webhook responds < 30s | Vercel function completes within `SIDE_EFFECT_DEADLINE_MS` |
| Message deduplication works | `claim_webhook_event` RPC prevents double-processing |
| Outbound message delivery confirmed | Delivery status webhook updates `message_delivery_status` |

### 4.4 Google Maps Platform (Waaiio Delivery, planned)

| Check | Evidence |
|-------|----------|
| Server key is server-only | The Geocoding/Routes key is `GOOGLE_MAPS_SERVER_KEY`, a server-only name distinct from the browser key `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY`. The grep test fails on any `NEXT_PUBLIC_`/`VITE_` name ending in `GOOGLE_MAPS_SERVER_KEY`, and the server code never reads the browser key. The key is restricted by API |
| Key and billing are an Owner decision (G-PILOT) | Google Maps sits behind an interface and no key exists yet; with no key every maps call fails closed. The Owner decides on creating the key and turning on billing at G-PILOT. Cost: free for roughly the first 10,000 quotes a month, then about ₦15 (≈ $0.01) per quote |
| Geocoding API round-trips | Server-side geocode of the shop pickup address and the customer address returns coordinates, and a check confirms the country |
| Routes API `computeRoutes` (Essentials, distance only) round-trips | The road distance is returned; Lagos tariff v1 then gives 10 km → ₦2,300, 0.5 km → ₦1,200 and 25.1 km → no quote |
| Failure is safe | A timeout or provider error means Waaiio Delivery is not offered, with no retry storm and no guessed price |
| Caching follows Google's terms | The cache periods for Geocoding and Routes results are confirmed against Google's terms before the cache is built, and no customer identity is in a cache key |

### 4.5 OpenAI speech-to-text (WhatsApp voice notes)

| Check | Evidence |
|-------|----------|
| Provider and key authorized | Fixed `gpt-transcribe` endpoint; server-only staging and production keys are independently configured with approved spending limits. Key provisioning and account checks have separate Owner approval. |
| Privacy and processing terms verified | Confirm actual account data controls and applicable processor terms, and resolve any required notice before a real audio test. Privacy and DPA describe the audio processing purpose. |
| Bounded audio and time | Controlled staged Ogg Opus note, maximum 60 seconds and 2 MB for transcription, provider request at most 15 seconds, no retry, WhatsApp acceptance timing under 30 seconds. |
| Tenant authority and usage | A dedicated staging note proves the same merchant receives usable transcription, with one admitted provider attempt and one atomically accepted usage increment. Retest replay, fallback, exhausted quota and failed attempts without a merchant success charge. |
| Shared-number certification | After dedicated certification and the separately reviewed shared-number implementation, demonstrate a current explicit merchant selection and the equivalent approved voice flow. |
| Safe fallback and chat | Show ordinary text guidance when ASR cannot process a note, private playable audio for authorized human chat, protected PIN/payment/consent input behavior and the recorded retention policy. |

---

## 5. Exact-SHA Certification

### 5.1 Certification Requirements

A release SHA is **certified** only when ALL of the following are recorded on GitHub:

1. **Exact SHA** — the full 40-character commit hash on protected `main`
2. **CI evidence** — all required jobs green on that exact SHA (not a prior commit)
3. **CTO review** — both independent Codex reviewers, A and B (Operating Order "Roles") posted `READY FOR MERGE` or equivalent on the exact SHA
4. **Owner authorization** — explicit merge authorization recorded
5. **Migration reconciliation** — all migrations in the SHA are applied to production and verified
6. **Deployment verification** — Vercel deployment is `READY`, aliases are correct, HTTP smoke check passes
7. **Runtime error scan** — post-deployment log scan shows no new runtime errors

### 5.2 Stale Evidence

- CI evidence becomes stale if the HEAD SHA changes after the run.
- CTO review becomes stale if new commits are pushed after the reviewed SHA.
- Deployment evidence becomes stale if a new deployment occurs.

**Stale evidence must be regenerated, not reused.**

### 5.3 SHA Provenance Chain

For production incident investigation, the certified SHA must be traceable:

```
PR merge commit → protected main SHA → Vercel deployment ID → production runtime
```

Record all four in the release control issue.

---

## 6. Canary Rules

### 6.1 Pre-Production Canary

Before declaring a release production-ready:

1. **Staging deployment** — deploy to staging Vercel project first
2. **Staging migration** — apply migrations to staging Supabase
3. **Golden journey smoke test** — manually or via test run at least one golden journey (§3) on staging
4. **No new runtime errors** — staging logs clean for the tested journey

### 6.2 Post-Production Canary

After production deployment:

1. **Owner runs at least one golden journey** within the first hour
2. **Runtime error monitoring** — scan production logs for 30 minutes post-deploy
3. **Reconciliation cron** — verify cron fires and processes without errors
4. **If any golden journey fails** — the deployment is a P0 incident; do not proceed with further releases until resolved

### 6.3 Rollback Authority

- Only Owner can authorize a production rollback.
- Rollback means redeploying the prior certified SHA, NOT reverting commits.
- Migration rollback is a separate, higher-risk action requiring explicit Owner + CTO agreement.

---

## 7. Escaped Defect Policy

An **escaped defect** is any bug that reaches production despite the release gate. Every escaped defect triggers a mandatory post-incident process.

### 7.1 Classification

| Severity | Definition | Example |
|----------|-----------|---------|
| P0 | Production functionality broken for users | #365: all confirmations fail |
| P1 | Feature not working as designed but workaround exists | #366: Save Card checkbox missing |
| P2 | Edge case failure, limited user impact | Phone format mismatch for specific country codes |
| P3 | Cosmetic or non-user-facing | Log format inconsistency |

### 7.2 Mandatory Response

For every P0 or P1 escaped defect:

1. **File a GitHub issue immediately** with read-only production evidence.
2. **Root-cause to the specific migration, commit, or code path** that introduced or failed to prevent the defect.
3. **Identify which invariant (§1) was violated** — if none covers it, add a new invariant.
4. **Identify which golden journey (§3) would have caught it** — if none would, add a new journey or verification point.
5. **Write an executable regression test** that fails without the fix and passes with it.
6. **Add a CI migration lint rule** if the defect was caused by a migration pattern (e.g., DB-002: CREATE OR REPLACE dropping ALTER attributes).
7. **Update this document** with the new invariant and/or journey.

### 7.3 Escaped Defect Log

Track every escaped defect for pattern analysis:

| Date | Issue | Severity | Root Cause | Invariant Gap | Gate Improvement |
|------|-------|----------|-----------|---------------|-----------------|
| 2026-09-22 | #365 | P0 | M394 `CREATE OR REPLACE` dropped M390's `search_path` fix | DB-001, DB-002 added | CI migration lint for `digest()` + `search_path` |
| 2026-09-22 | #366 | P1 | Stripe Save Card checkbox not shown despite eligible customer — root cause pending investigation (hypotheses: API version, `allow_redisplay_filters` behavior, other Stripe-side suppression) | PAY-002 updated to require provider-visible evidence | Provider-visible behavior verification, not just request construction |
| 2026-09-22 | #338 | P1 | PIN session stored canonPhone; session lookup uses raw transport key | DB-005, PAY-003 added | Behavioral test for phone-key round-trip |

### 7.4 Pattern Prevention

After 2+ escaped defects with the same root-cause pattern, escalate to a **structural prevention**:

- If migrations keep dropping attributes → add a CI catalog verification step that runs after all migrations
- If provider params keep being silently ignored → add response-validation that checks the created object matches the request
- If phone format mismatches keep occurring → add a single canonical test that exercises insert + lookup with the exact Meta format

---

## 8. State Diff & Regression Baseline (Executable Infrastructure)

> This section describes the machine-enforced release gate. It is not documentation-only —
> the implementation lives in `lib/release-gate/` and runs as executable tests.

### 8.1 Architecture

```
Pre-Deployment Baseline    Candidate Baseline     Post-Deployment Baseline
(current production SHA)   (release candidate)    (actual deployed state)
         │                        │                         │
         └───── State Diff ───────┘                         │
                    │                                       │
              Classification                                │
         (expected / unexpected /                           │
          improved / regression)                            │
                    │                                       │
         ┌─────────┴──────────┐                            │
         │   Release Manifest │                            │
         │  (declared changes)│                            │
         └────────────────────┘                            │
                    │                                       │
              Release Certificate ◄────────────────────────┘
              (PASS / BLOCKED)
                    │
         ┌─────────┴──────────┐
         │  CTO Reviews       │  ← automation produces; CTO reviews;
         │  Owner Authorizes   │    Owner is final authority
         └────────────────────┘
```

### 8.2 Baseline Snapshot

A baseline captures the complete observable state at a specific SHA:

- **Database catalog:** function signatures, bodies (hashed), `search_path`, `SECURITY DEFINER/INVOKER`, ownership, EXECUTE grants, RLS status, RLS policies (hashed), constraints, triggers, extensions and their schemas
- **Invariant test results:** every invariant from §1 evaluated as pass/fail/skip/error
- **Golden journey results:** every journey from §3 evaluated with checkpoint-level detail
- **Migration state:** applied migrations with content hashes
- **Cron/recovery jobs:** pg_cron and Vercel cron schedules

**Implementation:** `lib/release-gate/baseline-capture.ts`
**Types:** `lib/release-gate/types.ts` → `BaselineSnapshot`

### 8.3 Release Change Manifest

Before deploying, declare what the release is expected to change:

```typescript
{
  release_id: "PR-400",
  candidate_sha: "abc123...",
  base_sha: "def456...",
  approved_by: "CTO",
  expected_changes: [
    {
      category: "function",
      object_id: "public.initialize_terminal_effects",
      change_type: "modified",
      reason: "M397 restores search_path (fixes #365)",
      authorization: "#365",
    },
  ],
}
```

Any delta NOT covered by a manifest entry is classified as **unexpected**. Unexpected critical deltas are **blockers**.

**Types:** `lib/release-gate/types.ts` → `ReleaseManifest`

### 8.4 Automatic Delta

The diff engine compares before and after baselines and classifies every difference:

| Classification | Meaning | Action |
|---|---|---|
| **expected** | Covered by manifest entry | No action |
| **unexpected** | Not declared in manifest | Critical if on protected object; warning otherwise |
| **improved** | Previously failing, now passing | Positive signal |
| **regression** | Previously passing, now failing | **BLOCKS release** |

**Previous-passing-must-stay-passing rule:** Any invariant or golden journey that was `pass` in the before-baseline must remain `pass` in the after-baseline. Violations are automatic blockers. Owner may override only by explicitly approving the behavior change in the manifest.

**Implementation:** `lib/release-gate/diff-engine.ts`
**Tests:** `lib/__tests__/release-gate-diff-engine.test.ts`

### 8.5 Critical Invariant Comparison

Protected objects are registered in `lib/release-gate/invariant-registry.ts`. Changes to these require manifest entries:

- Function `search_path`, `SECURITY DEFINER/INVOKER`, ownership, body hash
- EXECUTE grants on payment/authorization RPCs
- RLS enabled/disabled on public tables
- Constraint definitions on financial tables
- Extension schema locations

### 8.6 Migration Lint

A static analysis pass scans migration SQL files for patterns that silently break protected attributes:

1. `CREATE OR REPLACE FUNCTION` calling `digest()` without `extensions` in `search_path`
2. `CREATE OR REPLACE FUNCTION` recreating a protected function without required attributes

**Implementation:** `lib/release-gate/migration-lint.ts` (also usable as CLI: `npx tsx lib/release-gate/migration-lint.ts`)
**Tests:** `lib/__tests__/release-gate-migration-lint.test.ts`

### 8.7 Release Certificate

The certificate is the final artifact documenting what was verified:

- Exact SHA, baseline identities, migration set
- Before/after state diff with classifications
- Invariant gate (total/passed/failed/critical)
- Journey gate (total/passed/failed)
- Provider acceptance checks
- Final verdict: **PASS** / **BLOCKED** / **PENDING_REVIEW**

**Governance:** Automation generates the certificate. CTO independently reviews the exact-head evidence. Owner authorizes. Claude cannot self-certify its own changes.

**Implementation:** `lib/release-gate/certificate.ts`

### 8.8 Escaped Defect Permanence

Every escaped defect must add:

1. A new invariant in `lib/release-gate/invariant-registry.ts`
2. A new protected object entry (if applicable)
3. A new migration lint rule (if pattern-based)
4. A new test in `release-gate-invariants-db.test.ts` or `release-gate-diff-engine.test.ts`
5. An entry in the escaped defect log (§7.3)

This ensures the same class of defect cannot silently return.

### 8.9 Module Layout

```
lib/release-gate/
  index.ts                  — Module exports
  types.ts                  — All type definitions (baseline, manifest, diff, certificate)
  invariant-registry.ts     — Machine-readable invariant + protected object registry
  baseline-capture.ts       — Captures DB catalog state (read-only, requires TEST_DATABASE_URL)
  diff-engine.ts            — Compares baselines, classifies differences
  migration-lint.ts         — Static analysis of migration files (also CLI)
  certificate.ts            — Generates release certificates

lib/__tests__/
  release-gate-diff-engine.test.ts       — Diff engine proofs (synthetic, no DB required)
  release-gate-invariants-db.test.ts     — DB invariant proofs (real PostgreSQL)
  release-gate-migration-lint.test.ts    — Migration lint proofs
```

### 8.10 Future Slices

Foundation slice (this document) establishes types, invariant registry, diff engine, migration lint, and certificate generation. Future slices will add:

- **CI integration:** Run migration lint and invariant checks as GitHub Actions steps
- **Baseline persistence:** Store baselines as JSON artifacts in CI or a dedicated store
- **Journey automation:** Automated golden journey execution against staging
- **Provider sandbox checks:** Stripe test-mode Checkout Session inspection
- **Runtime health comparison:** Error rate, webhook timeout, reconciliation failure deltas
- **Regression-to-change correlation:** `git log` integration linking diffs to specific commits

---

## 9. Release Process V3 — lanes, one release approval, reusable gate

Owner-approved 2026-11-03 (Issue #843). V3 removes repeated release work. It does **not** relax any invariant in §1–§8, any review requirement, or any Owner approval for merges, production database changes, or provider or money actions.

**Adoption.**
- §9.1 applies immediately and permanently, in addition to the existing rules.
- §9.2–§9.6 each take effect only once their tooling is merged under the standard change process, except the §9.6 CI bullet, which applies now. Until then, the existing gate profiles and steps apply unchanged.

### 9.1 Non-negotiables (never traded for speed)

1. **M430 never reaches production.**
   - M430 means any object created by `430_shared_number_tenant_isolation.sql`; the gate keeps the list.
   - The gate fails if production contains one, or if a release admits migration 430.
   - Until the reusable gate exists, each current gate profile checks M430 absence read-only and records the result.
2. **Payment safety.** Any change touching payment, payout, fee, refund, webhook, provider or settlement paths needs:
   - the §1.2 invariants and the §3 golden journeys;
   - both custody routes proven, per `docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md`;
   - duplicate-payment, fee, refund and cross-business regression evidence.

   The financial/payout hold stays until a separate Owner decision.
3. **Reviews are complete.** Every PR gets an independent, dependency-aware review at the exact head (Operating Order).
   - No review is skipped or shortened to save time.
   - High-risk changes keep the two-reviewer gate.
4. **Exact SHA throughout:** §5 certification, stale-evidence rules (§5.2) and provenance (§5.3).
5. **Owner approvals stay separate** for merges, production migrations, and live provider or financial actions.
6. **Migration discipline:** §1.1, §2 final-state checks, real-PostgreSQL tests, and SECURITY DEFINER functions in private schemas.
7. **No secrets** in manifests or artifacts. Security details stay in private advisories.
8. **Only the Owner authorizes a rollback** (§6.3).
9. **The Owner makes every product decision.** This is the full list in CLAUDE.md "Product decisions": feature behaviour, business rules, edge cases, user-facing wording and flows, merchants' money and the customer experience, security tradeoffs, and any deviation from an Owner, CTO or reviewer instruction.
10. **MCP and Graphify evidence is required.** (Graphify review required on every PR, Owner 2026-12-31; Serena optional until repaired.)
    - Live state is read through the Supabase, GitHub and Vercel MCP connectors, read-only unless a mutation is approved.
    - Blast radius is checked with Graphify (callers, impact, linked tests), cross-checked with grep at the exact SHA. The Graphify PR review must have completed on the exact head, with each finding verified and answered on the PR.
    - Reviews record these checks, and so do release packets once §9.4 applies.
11. **Findings are raised immediately.** A verified defect found during review, testing or release is raised at once:
    - security findings go to a private advisory;
    - product questions go to the Owner as a decision card.

### 9.2 Database first

Migrations ship ahead of the app release that depends on them, with their own review and Owner approval.
- They must be compatible with the app that is live.
- §6.1 ordering still applies: staging migration (gate 4) before production migration (gate 8).

An app release admits a migration only if:
- it is listed by exact sha256 in the private release manifest; and
- it is already present in the production ledger with a matching stored statement.

The gate generates the manifest from the repository and production readings. The manifest stays private because it holds operational deployment IDs; the release packet records its digest, and the Owner reviews it as part of the packet. App releases perform no DDL.

### 9.3 Lanes

**Standard lane.** A change is standard only if every changed file matches an explicit allowlist of path globs kept in the gate, for example marketing pages, static assets, and display-only components with no data access.

Anything else is **full**, including:
- any migration;
- `app/api/**`, server actions, `middleware.ts`, auth callbacks;
- `next.config.*`, `vercel.json` and cron routes;
- env/config reads;
- `lib/supabase/**` and any browser-client query or mutation;
- `supabase/functions/**`;
- the `admin/` app;
- storage, outbound WhatsApp/email templates and sends;
- payment, payout, fee, refund, webhook, provider, bot-routing and admin-finance code;
- `.github/**`, release tooling, `package.json` and lockfiles.

Changing the allowlist is itself a full-lane gate change.

**Content check.** A file that matches the allowlist is still full if its diff adds or changes any of:
- a `'use server'` directive;
- an import from `lib/supabase/**`, or from payment, provider or bot modules;
- a `process.env` read;
- a network or storage call.

The classifier checks both path and content. A reviewer may raise a PR to full, and may never lower it.

**Full lane** adds:
- the payment regression suites for both custody routes;
- the applicable golden journeys;
- the two-reviewer gate;
- Owner staging acceptance where the Owner's own credentials are required.

**Classification before merge.** The same classifier runs on each PR before merge to set its review requirement. The release gate checks that every included PR has that review recorded. Docs-only PRs (files under `docs/**` and `*.md`) are classified separately from the lanes: they require both Codex reviews (A and B) under the Operating Order. The existing classifier and automated record-count minimum do not waive that policy. A file is docs-only only if it matches no full-lane path and no CI, release or gate tooling reads it. One narrow exception (Owner decision 2026-11-04): `CHANGELOG.md`, correctly named changelog fragments (`changelog/unreleased/YYYY-MM-DD-<slug>.md`) and `changelog/README.md` stay docs-only even though `scripts/changelog/collect.mjs` reads them. That script only checks their format, fails closed, and produces nothing that is deployed (see `docs/RELEASE_V3_GATE.md` and `changelog/README.md`). When classes overlap, the stricter class wins. Governance and agent-instruction files need CTO review: `CLAUDE.md`, `WAAIIO_ENGINEERING_OPERATING_ORDER.md`, this document, `docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md`, `docs/contracts/**`, `.agents/**` and `.claude/**`.

### 9.4 One release approval

The Owner approves one release packet generated by the gate: exact SHAs, lane, contents, migration hashes, test evidence and MCP readings.

This approval combines Operating Order gates 5 (staging deployment), 7 (production preflight) and 9 (production deployment).

**The approval is bound to the packet:**
- it is tied to the packet's digest;
- it can be used once;
- a regenerated packet needs a new approval (§5.2).

**Before each deployment operation**, the deploy job re-reads production and compares it with the packet:
- the serving deployment ID and SHA for merchant and admin;
- the migration ledger;
- the catalog/contract digest;
- M430 absence;
- the payout-hold controls (payout cron and payout operations off).

On any difference it stops and deploys nothing further. The one allowed change is a pointer that this same invocation moved to the candidate it just created and verified. This replaces today's 15-minute snapshot expiry and the human re-approval that follows it.

**Staging comes first.**
- Production deployment runs only after the §6.1 staging evidence is recorded, and for the full lane only after the Owner's staging acceptance.
- Automated staging checks in the packet are read-only, unless the packet explicitly includes gate 6 (staging test data) for that release. The packet then names the staging-only, test-mode scope, with no live provider calls, and approving the packet counts as the Owner's combination of gate 6 for that release.
- Otherwise the job stops before production.

**Order and pin rules are kept.**
- Merchant deploys first, then admin.
- The admin alias pin is hand-written in the private manifest today and checked against live evidence. It will instead be read from the admin project's current production target, and must still pass the canonical admin alias check.

### 9.5 Reusable gate

Release contents are derived, not hand-pinned per release.
- **Baseline:** for each project (merchant and admin), the deployment production serves. It must equal that project's last certified release SHA recorded in release control (§5.3), on protected main; otherwise the gate fails.
- **Target:** a protected-main SHA with green push CI on that exact SHA (§5.1).
- **Changed files:** taken from git between the two.

A gate PR is needed only when the gate's rules change, not for each release.

### 9.6 CI, review brief, release trains

- *(Applies now.)* Full CI already runs on every PR push (`pull_request: synchronize`), with superseded PR runs cancelled. Exact-head CI from the PR's own `pull_request` run is the evidence. Use the draft→ready toggle only as a fallback for a missing or cancelled run.
- Every independent review starts from a standard brief: contract, changed files and why, invariants touched, MCP and Graphify checks, tests to run.
- Merged PRs may be batched into one release (a release train). An urgent fix may ship alone.

---

## Document Maintenance

This document is a living contract. It must be updated when:

- A new invariant is established (new PR/feature that adds a safety property)
- An escaped defect reveals a gap
- A golden journey changes (new payment type, new provider, new flow)
- A canary rule proves insufficient
- A new protected object or migration lint rule is added

Updates follow the standard change process: PR, CTO review, Owner merge authorization.
