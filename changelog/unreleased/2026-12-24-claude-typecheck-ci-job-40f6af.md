## 2026-12-24 — CI now type-checks the whole project, test files included (94 pre-existing errors fixed)

**What changed.** A new `typecheck` CI job runs `tsc -p tsconfig.json --noEmit`
over everything `tsconfig.json` includes — app code **and** test files — so a
type error in a test can no longer reach `main` behind a green `next build`.
Getting there required fixing the 94 pre-existing type errors that already
lived in 30 test files (they were invisible because `next build` only
type-checks files reachable from the app's import graph, and test files sit
outside that graph). All fixes are real type fixes — narrowing, guards, correct
annotations, or `as unknown as <the real expected type>` where a mock stands in
for a strict type; no `as any`, `@ts-expect-error` or `@ts-ignore` was used to
silence anything, and no runtime assertion was weakened.

**Why.** `next build` passing meant "the app compiles", not "the whole project
type-checks". Test files could accumulate type errors forever and CI stayed
green, so a refactor that broke a test's types gave no signal until someone ran
`tsc` by hand. This closes that gap with a genuinely blocking job.

**Which files.**

- `package.json` — new `"typecheck": "tsc -p tsconfig.json --noEmit"` script.
- `scripts/ci-typecheck.sh` (new, executable) — runs `npm run typecheck` with
  `NODE_OPTIONS=--max-old-space-size=6144` (the whole-project check OOMs on
  Node's default ~4 GB heap; the Build step already uses the same bump). The
  body lives in a script to keep `ci.yml` lean, matching
  `scripts/ci-verify-m681-group-storage.sh`.
- `.github/workflows/ci.yml` — new `typecheck` job ("Typecheck (whole
  project)") that calls `bash scripts/ci-typecheck.sh`. The file is 433,724
  bytes, 78,276 under GitHub's 512,000-byte hard limit.
- 30 test files fixed, grouped by error class:
  - **Non-callable `vi.fn()` mocks (TS2348):** a local
    `type FnMock = Mock<(...args: any[]) => any>` in `late-payment-l4-routes`;
    `vi.fn<any[], Promise<any>>()` → `vi.fn<(...args: any[]) => Promise<any>>()`
    (the current vitest single-type-arg form) in `link-payment-next-steps-menu`
    and `updates-optin-payment-menu`.
  - **Route handlers inferred `| undefined` (TS18048/TS2531):** a
    `must<T>(v: T | undefined): T` guard wrapping the call sites in
    `late-payment-l4-routes`.
  - **Mock-return / mock-implementation shape:** added the parameters the
    production signature expects, or cast the implementation to its real
    parameter type via `as unknown as Parameters<typeof fn>[0]`, in
    `refund-handler`, `refund-modal-split`, `mfa-rollout-notice`,
    `late-payment-immediate-notice`, `late-payment-customer-notice`,
    `owner-alert-template`, `saved-card-pin-back`, `own-number-s6a-pass-db`,
    `whatsapp-title-hint`.
  - **Seeded in-memory lookups (`.find()` possibly undefined):** non-null `!`
    where the test guarantees the row exists
    (`automation-triggers-wiring`, `onboarding-checklist-alerts`,
    `own-number-transfer-hold-595`).
  - **Object-literal / tuple / excess-property and narrowing (TS2353/TS2322/
    TS2345/TS2352):** correct annotations, `as unknown as <type>` double-casts
    (TS's own suggested fix for insufficient-overlap conversions), and widened
    helper element/param types in `admin-search-route`,
    `payout-history-explanation-762`, `genuine-batch-authority-641`,
    `tables-and-sections-ui`, `donation-paid-by`, `fair-use-602-handlers`,
    `ordering-late-payment-reentry`, `late-payment-hand-close-db`,
    `late-payment-reopen-db`, `assisted-catalog-1352-merchant`,
    `auth-callback-route-437`, `customer-promo-pickup-675`,
    `own-number-objects-565-db`, and the shared helper
    `lib/__tests__/helpers/passkey-pg-cleanup.ts`.
  - **Regex ES-target (TS1501):** the `s` flag replaced with `[\s\S]` in
    `refund-request-amount-cents-597`.

**What it affects.** CI only, plus the types written in those 30 test files.
No production code changed. `tsc -p tsconfig.json --noEmit` now exits 0 on the
branch. The 21 non-DB test suites among the 30 still pass (458 tests); the 8
DB-gated suites still fail-hard at their `TEST_DATABASE_URL` env guard when the
database is absent (by design — security/DB tests must fail, not skip, when
their config is missing), and run normally in CI where the DB is provided.

**What could break.** A type fix that changed what a test asserts would be a
real regression — none does: every assertion is byte-for-byte unchanged, the
fixes only satisfy the type checker (e.g. `donation-paid-by` routes literals
through a typed wrapper because production `paidByLabel` deliberately ignores
`payment_method`; `fair-use-602-handlers` adds the required-but-unused `due`
field, which `replyPriceLines` never reads). Future work should keep
`tsc -p tsconfig.json --noEmit` green locally before pushing — CI now blocks on
it. Whether this `typecheck` check should become a required `protect-main`
status context is left as an Owner/ruleset decision (see the PR description).
