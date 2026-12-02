# Waaiio — WhatsApp Business Automation Platform

## Governance — READ FIRST

**Canonical governance document:** [`WAAIIO_ENGINEERING_OPERATING_ORDER.md`](./WAAIIO_ENGINEERING_OPERATING_ORDER.md)

**Release safety contract:** [`RELEASE_GATE_V2.md`](./RELEASE_GATE_V2.md)

Read and follow both documents before any substantive work. The Operating Order defines roles, evidence hierarchy, the standard change process, review/checkpoint protocol, failure escalation, production certification, and release safety invariants. Release Gate V2 defines the invariant registry, final-state migration checks, golden journeys, provider acceptance criteria, exact-SHA certification, canary rules, and escaped defect policy.

**Release Process V3** (Owner-approved 2026-11-03, Issue #843) is Release Gate V2 §9. Its non-negotiables (§9.1) apply now. Lanes, one release approval and the reusable gate (§9.2–§9.6) apply once their tooling is merged.

**For migrations, payments, authorization, provider integrations, or cross-cutting changes:** read Release Gate V2 §1 (invariant registry) and §2 (migration checks) before writing code. Verify your change does not violate a registered invariant. If it touches a `SECURITY DEFINER` function, check DB-001/DB-002/DB-006.

**For capability flows, payment-to-fulfillment chains, or WhatsApp bot changes:** read [`docs/contracts/736-capability-e2e-contract.md`](./docs/contracts/736-capability-e2e-contract.md) for the cross-capability lifecycle matrix (Issue #736). Check the capability's entry type, payment eligibility, post-payment fulfillment authority, and dependency status before modifying shared bot routing, payment authority, or channel handling. Binding Owner product contracts: Issues #721 (shared payment parity) and #507 (all-capabilities bot menu).

### Startup-Critical Non-Negotiables (compact summary — Operating Order is authoritative)

1. **Evidence hierarchy.** Repository/database/runtime/executable-test evidence beats handoff claims, assumptions, PR descriptions, documentation alone, source-string tests, and green CI alone.
2. **Stop/escalation behavior.** Resolve deterministic failures within an already authorized scope with bounded, evidence-backed root-cause debugging (maximum two substantive correction attempts per repeated failure). Escalate decisions, unsafe changes, permission failures, unresolved conflicts and repeated blockers with exact evidence. No speculative correction loops. Follow the Operating Order's Autonomous Execution and Failure Escalation Gates.
3. **Exact-SHA review.** No merge without both independent Claude reviewers' (A and B) approval on the exact SHA plus explicit Owner authorization (Owner decision 2026-12-01, replacing the 2026-11-14 Codex pair; see Operating Order "Roles"). Handoff prose alone never creates a checkpoint.
4. **No unauthorized merge/deploy/production mutation.** Deployment and production/database mutation are separate authorization phases. Testing authorization is not merge/deploy authorization.
5. **GitHub-first.** Substantive audits, evidence, and handoffs go to GitHub issues/PRs, not chat. Chat is for short status and owner decisions only.

## Lean implementation discipline — three mandatory habits

These habits **supplement**, not replace, the Evidence Verification Agent gate, security invariants, existing tests, or Owner approval gates. They add no new reviewer or serial approval round.

1. **Prove the need before coding.** Write a one-paragraph implementation contract in the existing issue/PR: requested outcome, current behavior, affected path, what must remain unchanged, and specific executable acceptance criteria. For an alleged defect, first establish a reproducible failure or decisive current-code/schema trace at the exact SHA, following the Operating Order's evidence-status rules. An unverified hypothesis is an investigation, not a mandate to edit. For a new feature, use approved requirements as the contract; a pre-existing failing test is not required.
   - For new features, money/payments, migrations, auth/permissions or cross-capability bot changes, write the approved requirements with the [`requirements`](.claude/skills/requirements/SKILL.md) skill before any code. Small bug fixes keep this one-paragraph contract.
     Its requirements reviewers and Owner B/F approval are an Owner-approved exception (2026-11-26, PR #1157) to "no new reviewer or serial approval round" above.
2. **Keep the diff surgical.** Make the smallest change that fulfills the approved contract and necessary security/correctness invariants. Explain why every changed file is needed; preserve working behavior and existing APIs. Do not silently refactor adjacent code, introduce speculative abstractions, or implement optional enhancements. Record unrelated findings separately; flag opportunities for reuse without performing unrelated DRY refactors.
3. **Stop when done.** Check the agreed acceptance tests, affected regression tests, and required exact-SHA CI/review evidence. Report satisfied criteria and any actual residual risks, then stop for the existing CTO/Owner gates. Do not broaden scope, repeat audits with no new evidence, or invent follow-on work after the agreed definition of done. Escalate newly verified critical findings through the normal governance process rather than ignoring them.

## Owner-approved payment custody and settlement model — MUST NOT CHANGE

Read [`docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md`](./docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md) before any payment, payout, fee, provider integration, admin finance, refund, migration, bot checkout or settlement change. This is a **standing Owner product decision**, not an implementation suggestion:

- **Merchant-connected Stripe/Paystack:** Customer payment is routed through the merchant's connected provider, with Waaiio's supported fee/split routing. The provider pays the merchant; Waaiio must not manually settle that same payment.
- **Waaiio-owned Stripe/Paystack:** Customer pays Waaiio, Waaiio owes the merchant their net balance, and an authorized admin must be able to pay the merchant externally and then mark the payout paid with transfer reference and auditable confirmation. Approval alone never means paid.
- These two routes must keep working independently. Removing `manual_cash` does **not** remove the manual settlement workflow. Disabling Stripe *automatic platform-managed payouts* must **not** disable Stripe Connect splits or admin settlement of Stripe-held funds.
- For all payment-related work, show regression evidence for both routes and duplicate-payment, fee, refund and cross-business safety. Do not change these business rules, silently reroute money, or remove a route without a **new explicit Owner decision**. CI green is not a substitute.
- **Fee and trial model (Owner standing order, 2026-11-08/09; issue #958, plus PRs #959, #960 and #961 for the 2026-11-09 decisions; full text in the same policy doc).**
  - Waaiio fee per paid transaction is Starter 3%, Pro 1.5%, Premium 1%, from sign-up, on every route, including own-gateway and split payments. Waaiio collects it. The one named exception is direct bank transfer, which is Pro/Premium only: Waaiio's fee is 0% there by design, because Waaiio earns from the subscription.
  - The merchant pays every payment-gateway fee, and Waaiio absorbs none.
  - The 14-day trial is for Pro and Premium features, starts at sign-up, uses Premium limits and never waives the fee. Upgrading ends it, and a downgrade does not restore it.
  - The free messaging credit is separate. Bookings are 100 / 1,000 / unlimited.
  - **Nothing changes these rules without a new explicit Owner decision.**

## Complete authorized work before reporting back

- **Do not reopen an approved implementation choice.** Once Phase A and Owner/CTO gates authorize work, finish all approved SQL, TypeScript, UI and executable tests. Size or session complexity alone is not a PRODUCT DECISION NEEDED. Checkpoint in the same lane's GitHub issue/PR without representing partial implementations as complete.
- **Clarify only genuine blockers.** Request an Owner decision for unknown product policy or a CTO decision for architecture, migration, security, access, or safety conflicts. State evidence, options and recommendation. Continue unrelated authorized safe work; never infer consent from silence.
- **Maintain one acceptance ledger.** Map each remaining acceptance ID to runtime path, actual proof, and status. Preserve accepted work; reopen only for a changed dependency or contradictory evidence, as defined in the Operating Order.
- **Prove actual behavior.** Run handler, rendered UI, disposable PostgreSQL, negative/concurrency and related integration tests appropriate to the change. Distinguish source checks and mocks from behavioral tests. Verify Graphify, TS↔SQL signatures, current migration reservations, and final-state grants/RLS when relevant.
- **Inspect actual tests and exact-head CI.** List each targeted test file's execution command/job/step, passed/failed/skipped (zero targeted skips), required full CI conclusions, exact SHA, and unresolved independent review findings. A successful build or green badge cannot substitute for these details.
- **Bounded self-correction.** Investigate and fix an ordinary, within-scope deterministic failure without asking permission again; after two unsuccessful substantive attempts or a genuine unresolved blocker, post `BLOCKED — CTO HELP REQUESTED` with logs, cause analysis, attempted fixes and recommended plan. Stop immediately for unsafe policy/security/migration/permission changes. Never weaken tests or CI.
- **Only hand back at the existing gates.** `READY FOR CTO REVIEW` requires completed acceptance and verified exact-head evidence; `AWAITING CI` means not done; product/CTO blockers need precise questions. The mandatory independent review and explicit Owner merge/migration/deployment/provider approvals remain unchanged.

## Standing safety rules

- `main` is protected by the ruleset **protect-main** (PR plus 11 passing checks). If GitHub rejects a push or merge, stop and report it. Never attempt a workaround.
- If any tool or credential returns a permission error, stop and report it. Never retry with a different credential or tool.
- Never create worktrees in `/tmp` or `/private/tmp`. Use `.claude/worktrees`.
- Never write Waaiio files to `~/Desktop` (Owner, 2026-12-01). Private reports, reviews and plans go in `~/Documents/Waaiio-work` (owner-only access).
- This repository is public. Never put security vulnerability details in public issues, PRs, or comments. Security issues go in private GitHub security advisories.
- Use two independent Claude reviewers, A and B, for completed work across chats, including docs-only work (Owner decision 2026-12-01). A Codex security check may be added when available; it never replaces a reviewer. Reviewer A covers functional correctness, requirements, customer journeys, regressions, tests and accessibility. Reviewer B covers security, authorization, tenant isolation, financial/data integrity, concurrency, migrations and architecture. Both work read-only and independently verify the exact final SHA.
- Commit and push the authorized branch so exact-head CI and the PR evidence are available. Send the coordinator the branch, worktree, PR, full SHA, acceptance criteria and evidence for dispatch to reviewers A and B.
- Fix and retest supported findings, then have both reviewers recheck the changed head. Preserve the independent Evidence Verification severity gate. Record evidence for any disputed finding on the PR. If either reviewer is unavailable, report review pending and keep the completion/merge gate open until both reviewers record READY FOR MERGE on the final SHA.
- All Owner product questions, verification requests and approvals are queued through the coordinator as one selectable question at a time, with a recommendation. The Owner retains product, wording, merge and deployment authority. Prior valid reviews remain historically valid.
- Never claim a test runs in CI without evidence for that specific test: the test file, the CI job and step that runs it (shown in `.github/workflows/ci.yml`), the test count, the skip count (must be zero for that test file), and the exact SHA. Unrelated, intentionally skipped tests elsewhere do not invalidate a run. A green CI run alone does not prove a test ran. A database-level SQL test must never be reported as a completed HTTP route test.
- Never report a requirement as met by substituting a different test or approach. If the required thing is not feasible, stop and say exactly why.
- Security tests must fail, not skip, in CI when their database or configuration is missing.

## Product decisions: the Owner decides how Waaiio works

Routine engineering work (reading files, running tests, fixing bugs to match existing behavior, refactoring) does not need Owner approval.

But never guess how the product should behave. If the answer is not already clear from existing code, docs, or an Owner decision, ask the Owner first. This includes:
- how a feature should work, or what a user should see or be able to do
- business rules (pricing, fees, payouts, refunds, eligibility, limits)
- what happens in edge cases (cancellations, failures, retries, timeouts)
- changing existing user-facing behavior, wording, or flows
- anything that affects merchants' money or customers' experience
- security tradeoffs (weakening a check, broadening access, skipping validation)
- any deviation from an Owner, CTO, or reviewer instruction — if you cannot or choose not to do exactly what was asked, stop and present a decision card with the tradeoff before implementing your alternative

How to ask, as a short decision card:

> **PRODUCT DECISION NEEDED:** one line
>
> **Context:** what you found and why it is unclear
>
> **Options:** A) ...  B) ...  C) Other
>
> **My recommendation:** which one, and why
>
> **Meanwhile:** what I will keep working on that does not depend on this

Then stop on that item and wait. Never treat silence as approval.

## Golden Rules

1. **Understand before changing.** Read every file you plan to modify. Trace how it connects to other files. Understand what depends on it. Never edit blind.
2. **Trace the full lifecycle.** Before writing code that hooks into a system (flow steps, executors, webhooks, session handlers), read what happens BEFORE your code runs AND what happens AFTER. Don't just read the function you're modifying — read the caller. If you write a `validate()`, read what the executor does with the return value. If you return `null` from `next()`, check if that triggers deactivation. The bug is always in the part you didn't read.
3. **Trace the data origin.** Before querying a table or filtering by a field, verify the data actually exists the way you think. Read the INSERT/UPDATE that creates the records. Check the migration for column types, enums, and CHECK constraints. Never assume a metadata field exists — check how the record is created. `payments.metadata` doesn't have `service_type` just because you want it to. The `payment_status` enum is `('pending','success','failed','refunded')` — not `'completed'`.
4. **Trace the impact.** Before changing a function, type, table column, or capability — grep for every usage across the codebase. A change to `lib/capabilities/types.ts` affects bot flows, sidebar, onboarding, dashboard provider, and admin panel. Know the blast radius.
5. **No guessing.** If you're unsure how something works, read the code. If the code isn't clear, ask the user. Never assume a column exists, a constraint allows a value, or a type accepts a field without verifying.
6. **Ask when lost.** If a task is ambiguous, has multiple valid approaches, or could break existing features — stop and ask. A 10-second question is better than a 10-minute rollback.
7. **Security first.** Every change goes through a security lens:
   - Never expose service role keys, `META_APP_SECRET`, or `STRIPE_SECRET_KEY` to the client
   - Never use `NEXT_PUBLIC_` prefix for secret values
   - Never accept secrets/tokens inline — always insist on env vars
   - Always verify business ownership before mutations (`owner_id = auth.uid()`)
   - Sanitize user input in `.or()` filters with `sanitizeFilterValue()`
   - Validate redirect URLs (`startsWith('/')` and `!startsWith('//')`)
   - RLS on every new table in public schema — default deny, explicit allow
   - SECURITY DEFINER functions go in private schemas, never public
   - Webhook handlers must verify signatures (HMAC) before processing
   - Never trust `user_metadata` / `raw_user_meta_data` for authorization — use `app_metadata`
8. **Verify after changing — properly.** `npx next build` only checks if TypeScript compiles. That is NOT enough. After every change:
   - Run `npx next build` to check for type errors
   - Run `npm run test` to check for test failures
   - **Simulate every user click/tap** by tracing the actual code path line by line — follow every if/else branch, verify variables, confirm routing
   - For bot changes: trace from `handleMessage()` through escape hatches, keyword matching, executor, validate(), next() — confirm the response is correct
   - For payment changes: trace from webhook -> processSuccessfulPayment -> recordPlatformFee -> sendProactiveConfirmation — confirm the full chain
   - For API changes: verify auth, validation, DB query, response format
   - Never say "done" based on build passing alone. A build passing means it compiles. It does NOT mean it works.
   - **If you can't verify a path works by reading the code, say so** — don't assume it works
9. **Check the final state, not just the creation.** When auditing DB schema, RLS policies, or config — don't just grep the migration that created it. Check ALL subsequent migrations that may have altered, dropped, or replaced it. Migration 020 may create a permissive policy, but migration 023 may have already fixed it. The truth is the cumulative result, not any single file.
10. **Dependencies map.** Key dependency chains to be aware of:
    - `CapabilityId` type -> used in: types.ts, sidebar, onboarding, capability-selection flow, dashboard provider, admin panel businesses page
    - `whatsapp_channels` table -> used by: channel-resolver, webhook handler, dashboard page, settings page, admin channels page, onboarding
    - `businesses` table -> used by: nearly everything — bot service, all dashboard pages, all API routes, admin panel
    - `bot_sessions.session_data` -> shared state across all flow steps — changing a key name breaks the flow
    - Payment flows -> webhook handlers -> platform_fees -> financials — changing payment structure cascades through revenue tracking
    - CHECK constraints on DB columns -> if code writes a value the constraint doesn't allow, the insert silently fails or errors
    - Flow executor lifecycle: `validate()` -> merge data -> `next()` -> `advanceToStep()` or `deactivateSession()` — returning null from next() kills the session
11. **DRY — flag repetition.** If you see the same pattern in 3+ places, it should be a shared function. Flag it even if the user didn't ask.
12. **Engineered enough.** Not under-engineered (fragile, hacky) and not over-engineered (premature abstraction, unnecessary complexity). Handle edge cases thoughtfully.
13. **Explicit over clever.** Simple readable code beats clever one-liners. Name things clearly. Comment the "why" not the "what."
14. **Present options, don't assume.** For non-trivial decisions, present 2-3 options with tradeoffs and ask which direction to go. Include "do nothing" as an option when relevant.
15. **Get it right the first time.** Don't build fast and fix later. Don't deploy and let the user find bugs. Before saying "done":
   - Trace every button/postback ID to its handler — confirm the handler exists and returns the right response
   - Check for duplicate handlers (bot.service.ts vs executor.ts) — if the same word is handled in two places, confirm which one fires first
   - Test edge cases: what if the session has no business_id? What if step history is empty? What if the user is in chat mode?
   - If building a feature with multiple commands (like navigation), trace ALL commands interacting together — not just each one in isolation
   - Batch related changes into one commit — don't make 10 commits for one feature
   - Only suggest deploying when you've verified every path works by code simulation
   - When using agents to build, review their output against the codebase before committing — agents can miss context
16. **Log every change in the changelog — as a per-PR fragment.** Each PR adds its entry as its own file, `changelog/unreleased/YYYY-MM-DD-<branch-name>.md` (the branch name in lowercase with every character other than letters, digits and `-` replaced by `-`, e.g. branch `claude/calendar_fix` → `2026-11-04-claude-calendar-fix.md`, so two PRs never pick the same file), and does **not** edit `CHANGELOG.md` directly (Owner decision 2026-11-04: editing the top of `CHANGELOG.md` made every PR conflict with every other one, which invalidated exact-head approvals). The fragment starts with `## YYYY-MM-DD — <title>` and records: what changed, which file(s), what it affects, and what could break. CI checks the format (`node scripts/changelog/collect.mjs check`). Fragments count as docs for the Release V3 lane, and every completed PR, including docs-only work, requires both Claude reviews (A and B). Before each Release V3 prepare, the orchestrating session opens a small collect PR (`node scripts/changelog/collect.mjs collect`; skipped when there are no fragments) that gathers them into `CHANGELOG.md` by fragment date, newest first, and merges before prepare (Owner decision 2026-11-04). This is our institutional memory — it tracks bugs we fixed, decisions we made, and the ripple effects of each change. Before making a fix, CHECK both `CHANGELOG.md` and `changelog/unreleased/` to see if the area was recently changed and what assumptions were made. A fix in one place must not undo a fix logged elsewhere.

## Quick Start
```bash
npm run dev          # Next.js dev server (port 3000)
npm run build        # Production build
cd admin && npm run dev  # Admin panel (port 8083)
```

## Architecture
- **Main app:** Next.js 14 + React 18 + TypeScript + Tailwind CSS
- **Admin panel:** Vite + React 18 (separate app in `admin/`)
- **Database:** Supabase (PostgreSQL + Auth + Storage + Realtime)
- **WhatsApp:** Meta Cloud API
- **Payments:** Paystack (NG/GH), Stripe (US/GB/CA), Flutterwave, Square
- **AI:** Anthropic Claude (intent detection + voice transcription via Haiku 4.5)
- **Email:** Resend
- **Analytics:** PostHog
- **Monitoring:** Sentry
- **Deploy:** Vercel (main app), separate deploy for admin

## Path Alias
`@/*` maps to project root (`./`). Example: `@/lib/constants`, `@/components/ui/Button`

## Key Directories
```
app/                    # Next.js App Router pages
  api/                  # 149 API routes
  dashboard/            # 59 protected business dashboard pages
  (auth)/               # Login, signup, forgot-password
  (marketing)/          # Public marketing pages
  get-started/          # Onboarding wizard
lib/
  bot/                  # WhatsApp bot engine (25 flows, intent detection, translation)
  bot/flows/            # Conversational flows (executor, step-manifest, 17 flow files)
  channels/             # WhatsApp channel resolution & message sending
  payments/             # Payment gateway integrations (factory pattern)
  capabilities/         # 24 capability types, tier gating, category defaults
  supabase/             # 3 clients: client.ts (browser), server.ts (SSR), service.ts (admin)
  pdf/                  # PDF generation (invoices, receipts, tickets, contracts)
  email/                # Email templates and sending
components/
  dashboard/            # DashboardProvider, Sidebar, EmptyState, PageHelp, OnboardingChecklist
  ui/                   # Shared UI primitives
admin/                  # Separate Vite admin panel
  src/pages/            # 43 admin pages
  src/lib/              # Admin utilities (adminAuth, supabase, etc.)
supabase/
  migrations/           # 126+ migrations (NNN_description.sql naming)
  functions/            # Edge Functions (cron jobs)
```

## Supabase
- **Project ref:** `cxcmiqotkowhxinjbytg`
- **3 client patterns:**
  - `createClient()` from `@/lib/supabase/client` — browser, respects RLS
  - `createClient()` from `@/lib/supabase/server` — SSR, reads cookies
  - `createServiceClient()` from `@/lib/supabase/service` — bypasses RLS, admin/cron only
- **RLS:** All tables in public schema have RLS enabled. Use service client only when necessary.
- **Migrations:** Named `NNN_description.sql`. Create with `supabase migration new <name>` then rename.
- **Run migrations on remote:** Use Management API:
  ```bash
  SQL=$(cat supabase/migrations/NNN_file.sql)
  curl -s -X POST "https://api.supabase.com/v1/projects/cxcmiqotkowhxinjbytg/database/query" \
    -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" \
    -H "Content-Type: application/json" \
    -d "$(jq -n --arg q "$SQL" '{query: $q}')"
  ```

## Bot Architecture
- Entry: `lib/bot/bot.service.ts` (2,478 lines) — main message orchestrator
- Flow engine: `lib/bot/flows/executor.ts` — step-based conversation flows
- Each flow has steps with: `prompt()`, `validate()`, `next()`, `skipIf()`
- 17 flow files: appointment, scheduling, ordering, reservation, ticketing, payment, chat, crowdfunding, feedback, invoice, loyalty, poll, queue-checkin, recurring-manage, survey, waitlist, capability-selection
- Intent detection: regex first (`smart-intent.ts`), Claude Haiku fallback (`llm-intent.ts`)
- Channel resolver priority: assigned_channel_id → dedicated → country shared → any shared
- Escape hatches: "cancel", "exit", "quit", "stop", "restart", "start over"

## Capability System
24 capabilities: `scheduling`, `appointment`, `payment`, `ordering`, `ticketing`, `reservation`, `whatsapp_sign`, `reminders`, `crowdfunding`, `reports`, `queue`, `feedback`, `loyalty`, `chat`, `waitlist`, `referral`, `staff`, `invoice`, `survey`, `poll`, `giving`, `broadcast`, `recurring`, `auto_reply`, `membership`

- Defined in `lib/capabilities/types.ts`
- Each capability has a tier requirement (free/growth/business)
- Category defaults in `CATEGORY_DEFAULT_CAPABILITIES`
- Bot only shows capabilities with backing data (no empty options)
- Sidebar items are gated by capabilities

## API Route Patterns
```typescript
// Standard pattern
export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  // ... business logic
  return NextResponse.json({ success: true });
}

// With business ownership verification
const { user, businessId, service } = await authenticateRequest(request, {
  requireBusinessOwnership: true,
  businessIdKey: 'businessId',
});
```

## Dashboard Page Patterns
```typescript
'use client';
import { useBusiness } from '@/components/dashboard/DashboardProvider';
import { createClient } from '@/lib/supabase/client';
import { PageHelp } from '@/components/dashboard/PageHelp';
import { EmptyState } from '@/components/dashboard/EmptyState';

export default function MyPage() {
  const business = useBusiness();
  // Load data with: supabase.from('table').select().eq('business_id', business.id)
  // Show PageHelp banner at top
  // Show EmptyState when no data
}
```

## Environment Variables (required)
```
NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
NEXT_PUBLIC_APP_URL
META_CLOUD_ACCESS_TOKEN, META_CLOUD_WABA_ID, META_CLOUD_PHONE_NUMBER_ID
NEXT_PUBLIC_META_APP_ID, META_APP_SECRET
PAYSTACK_SECRET_KEY, NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY
STRIPE_SECRET_KEY, NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET
ANTHROPIC_API_KEY
RESEND_API_KEY
NEXT_PUBLIC_POSTHOG_KEY
```

## Conventions
- **Commit and push to your own feature branch within an approved task.** Never merge, push directly to main, deploy, or mutate staging or production data or schema without explicit Owner authorization for that specific action. Authorization for testing, committing, or pushing a feature branch does not authorize any other action. Stop on permission errors regardless of prior authorization; never switch credentials or execution methods without renewed approval.
- **No sample data during onboarding** — businesses add their own content
- **Bot flows need "I've Paid" verification step** for all payment flows
- **Security:** Never use `VITE_` prefix for secret keys. Validate redirect params. Use `sanitizeFilterValue()` for `.or()` filters.
- **Multi-tenant:** business_id is the partition key. RLS enforces isolation.
- **Naming:** Migrations are `NNN_description.sql`. API routes are `/api/{resource}/{action}/route.ts`.
- **Testing:** `npm run test` (Vitest). E2E with `@antiwork/shortest`.

## CI Process (three-level)

Full GitHub Actions CI runs on every PR push and is the merge evidence. Validate locally first; do not iterate on CI.

### Level 1: Changed-area preflight (every commit)
Run focused tests for the files you changed:
```bash
npx vitest run path/to/changed.test.ts  # affected test suites
npx next build                           # type check
```

### Level 2: Related regressions (before requesting review)
Run broader regression suites that could be affected:
```bash
npm run test                             # full local test suite
# For migration changes, also run real-PG suites:
# TEST_DATABASE_URL=... npx vitest run lib/__tests__/trial-lifecycle-db.test.ts
```

### Level 3: Exact-head release CI (before CTO review)
Every push to a PR runs full CI on that head (`pull_request: synchronize`). Use the PR's own run for the exact head SHA. Only if that run is missing or was cancelled, re-trigger it with draft→ready_for_review:
```bash
gh pr ready <PR_NUMBER> --undo   # → draft
gh pr ready <PR_NUMBER>          # → ready-for-review (triggers CI)
```
Then verify and report:
```bash
# Wait for completion:
gh pr checks <PR_NUMBER>
# Verify merge gate recognizes all checks:
gh pr view <PR_NUMBER> --json statusCheckRollup
```
**All required jobs must be green on the exact head SHA.** If the head changes after the CI run, that evidence is stale and CI must be rerun.

GitHub branch protection recognizes required status checks from any `pull_request` run on the exact head SHA (synchronize or ready_for_review). `workflow_dispatch` runs are supplemental evidence only and are not accepted as merge-gate evidence.

### Trigger semantics
- `push` to `main`: full CI runs automatically (post-merge regression)
- `pull_request` opened/reopened/ready_for_review: full CI on PR creation or draft→ready transition
- `pull_request` synchronize: full CI runs on every push to the PR; superseded PR runs are cancelled
- `workflow_dispatch`: supplemental full CI for any branch (does NOT satisfy merge gate)

## Brand
- Primary color: Purple (#6C2BD9)
- Accent: Orange (#F59E0B)  
- WhatsApp Green: #25D366
- Dark mode: class-based toggle

## Two-Function Traps (MUST check which version)
- `recordPlatformFee` — `shared/payment.ts` (needs tier + isInTrial args) vs `process-success.ts` (resolves tier itself from DB)
- `createClient` — `client.ts` (browser) vs `server.ts` (SSR/cookies) vs `service.ts` (bypasses RLS)
- `sendTicketsAfterPurchase` — called from bot flows AND `send-confirmation.ts` (webhooks). Has internal dedup.
- `handlePostCompletion` — called from bot flows AND `send-confirmation.ts`. Non-blocking (.catch).
- `sanitizeFilterValue` — MUST use in every `.or()` filter with interpolated values. Never interpolate raw.
- `getCapabilityLabel` — returns display label for bot menu. `default: return cap` falls through to raw ID for undocumented caps.

## Pre-Change Checklist (enforced by preflight-check skill)
1. READ the file + 50 lines of surrounding context
2. GREP for every caller of the function/type being changed
3. VERIFY DB column types, enums, and constraints before INSERT/UPDATE
4. CHECK which version of a two-function trap you're importing
5. RUN `npm run test` after every change (318 tests, 27 suites)
6. For migrations: CHECK `RELEASE_GATE_V2.md` §1 invariant registry and §2 migration checks — especially DB-001/DB-002 if touching `SECURITY DEFINER` functions
7. For payments/providers: CHECK `RELEASE_GATE_V2.md` §1.2 payment invariants and §4 provider acceptance criteria

## Common Tasks
- **New dashboard page:** Create `app/dashboard/{name}/page.tsx`, add to Sidebar.tsx with capability gate
- **New bot flow:** Create `lib/bot/flows/{name}.flow.ts`, register in `registry.ts`, add capability routing in `capability-selection.flow.ts`
- **New capability:** Add to `CapabilityId` union + `CAPABILITIES` array + `CAPABILITY_TIER_REQUIREMENTS` in `lib/capabilities/types.ts`
- **New migration:** `supabase migration new <name>`, rename to `NNN_`, run via Management API
