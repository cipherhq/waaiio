## 2026-12-24 — Scoped staging acceptance coverage for the Titan DVA account-ready flow

**What changed.** Added a server-only, staging-only acceptance seam and tests
that exercise the Titan dedicated-virtual-account (DVA) "account-ready" flow end
to end: one controlled "lost provider response" after a genuine sandbox account
assignment, so the existing M670 read-only reconciliation path can be verified
without a real outage.

**Which files.**
- `lib/payments/titan-dva/ready-notice-qa.ts` (new) — `withDvaReadyQaLostResponse`,
  a provider wrapper that, only for one pre-authorized synthetic test customer,
  withholds the response of a single already-validated sandbox assignment.
- `lib/payments/titan-dva/account-service.ts` — exports the `AccountProvider`
  type so the wrapper can reuse it (no behavior change).
- `lib/bot/titan-dva/account-entry.ts` — `makeService` now threads the customer
  scope and a live-scope check into the wrapper at the one existing call site.
- `lib/payments/titan-dva/__tests__/ready-notice-qa.test.ts` (new) and
  `lib/bot/titan-dva/__tests__/account-entry.test.ts` (added cases).
- `.github/workflows/ci.yml` — the Titan account-ready unit job now also runs
  `ready-notice-qa.test.ts`; its zero-skip assertion rises 43 → 78.

**What it affects.** The seam is inert outside staging. It activates only when
`TITAN_DVA_READY_QA_LOST_ACK_PIN`, `TITAN_DVA_READY_NOTICES_ENABLED=true` and
the Titan entry flag are all set, the provider domain is `test`, the integration
id, secret and HMAC match the live staging config, the business/customer ids are
the configured synthetic pair, and an unexpired time-boxed pin is present. Any
mismatch returns the ordinary provider unchanged. The genuine provider still
makes its real assignment first; only the response is dropped, and M658's durable
dispatch claim prevents a second POST.

**What could break.** Nothing in production: with the pin env unset the wrapper
is a no-op. In staging a false arming check only yields the ordinary provider, so
the flow behaves normally. No non-test code path, money movement or customer-
facing behavior changes.
