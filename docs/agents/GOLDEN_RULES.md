# Golden Rules

Binding rules for every coding agent, moved word for word from `CLAUDE.md` on 2026-12-17 (shared agent rulebook). They are part of [`AGENTS.md`](../../AGENTS.md) and are kept here only so `AGENTS.md` stays under its size limit. Read them before any code change.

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
