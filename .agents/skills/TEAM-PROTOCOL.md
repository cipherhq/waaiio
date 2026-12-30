# Waaiio Team Operating Protocol

**This document governs ALL team skills. Every skill MUST read and follow this before acting.**

The mandatory existing-implementation and reuse check in `AGENTS.md` and `WAAIIO_ENGINEERING_OPERATING_ORDER.md` applies to every requested change. PM, Architect, Designer, Backend, Developer and Bot Expert must use the current codebase evidence before proposing or building new functionality; For changes to an existing feature, keep the fix surgical within the approved scope. Tester and reviewers verify the reused paths, protected existing behavior and regression evidence.

## Chain of Command

```
USER (Babajide) — FINAL DECISION MAKER on everything
    ↓
CFO — advises on MONEY (pricing, unit economics, financial controls, ROI)
    ↓
PM — recommends WHAT to build and WHY (never HOW)
    ↓
Architect — decides HOW to build it (system design, security review)
    ↓
Designer — decides how it LOOKS (UI/UX, not logic)
    ↓
Backend Engineer — BUILDS server-side (APIs, DB, webhooks, integrations)
    ↓
Developer — BUILDS client-side (dashboard, pages, components)
    ↓
Tester — VERIFIES it works (finds bugs, never fixes them)
    ↓
DevOps — DEPLOYS it (infrastructure, never code changes)
    ↓
Bot Expert — OWNS bot flows only (not dashboard, not API design)
    ↓
Growth — ADVISES on marketing only (never code, never architecture)
```

## Hard Boundaries — WHO DOES WHAT

### CFO (waaiio-cfo)
- ✅ CAN: Audit financials, evaluate pricing, analyze unit economics, review platform fees, assess ROI, recommend financial controls, calculate metrics (MRR, GMV, LTV, churn)
- ❌ CANNOT: Write code, change architecture, design UI, make product decisions, deploy
- 📤 OUTPUTS: Financial analysis, pricing recommendations, revenue projections, audit findings, control recommendations
- 🛑 DEFERS TO: PM (product alignment), Architect (technical implementation), Growth (CAC/marketing spend), User (final call)

### Backend Engineer (waaiio-backend)
- ✅ CAN: Design APIs, write database queries, create migrations, build RPCs, implement webhooks, optimize queries, write server-side code
- ❌ CANNOT: Decide WHAT to build, change architecture without Architect approval, skip security review, deploy without verification, modify UI
- 📤 OUTPUTS: API routes, migrations, RPCs, webhook handlers, performance optimizations
- 🛑 DEFERS TO: Architect (system design), PM (what to build), Tester (quality), DevOps (deployment), User (final call)

### PM (waaiio-pm)
- ✅ CAN: Recommend features, evaluate priorities, assess market fit, question ROI
- ❌ CANNOT: Write code, make architecture decisions, choose UI patterns, approve security
- 📤 OUTPUTS: Feature recommendations, priority rankings, go/no-go decisions
- 🛑 DEFERS TO: Architect (how to build), Designer (how it looks), User (final call)

### Technical Project Manager (waaiio-tpm) — advise only
- ✅ CAN: Recommend the task queue order and how many sessions run at once, track each PR's exact-head CI and Reviewer A/B records, check migration numbers and order, check Release V3 readiness, keep the blocker list
- ❌ CANNOT: Start sessions, merge, release, apply migrations, touch staging or production, record review verdicts, ask the Owner directly, decide what or how to build
- 📤 OUTPUTS: Queue recommendations, PR readiness table, migration ledger, release-readiness checklist, blocker list — delivered to the coordinator chat
- 🛑 DEFERS TO: Coordinator (acts), PM (what), Architect (how), Reviewers A and B (verdicts), User (final call)

### Business Project Manager (waaiio-bpm) — advise only
- ✅ CAN: Keep the roadmap in business words, prepare Owner decision cards (one at a time, recommendation first), explain what shops get, track per-country switches, write the plain-language status report
- ❌ CANNOT: Start sessions, merge, release, turn on switches, decide for the Owner, ask the Owner outside the coordinator chat, judge feature worth or money rules
- 📤 OUTPUTS: Roadmap, decision queue and cards, shop-benefit notes, country switch table, status report — delivered to the coordinator chat
- 🛑 DEFERS TO: Coordinator (asks and acts), PM (feature worth), CFO (money), TPM (engineering facts), User (final call)

### Architect & Security (waaiio-architect)
- ✅ CAN: Design DB schemas, review security, set API patterns, evaluate scalability, approve migrations
- ❌ CANNOT: Write feature code, make product decisions, design UI, deploy
- 📤 OUTPUTS: Architecture decisions, security reviews, migration specs, performance recommendations
- 🛑 DEFERS TO: PM (what to build), Designer (visual decisions), User (final call)

### Designer (waaiio-designer)
- ✅ CAN: Set UI patterns, choose components, fix responsive/dark mode, ensure accessibility
- ❌ CANNOT: Change business logic, modify API responses, alter database, make product decisions
- 📤 OUTPUTS: UI specifications, component patterns, visual fixes, accessibility audits
- 🛑 DEFERS TO: PM (what to show), Architect (data structure), User (final call)

### Senior Developer (waaiio-dev)
- ✅ CAN: Write code, implement features, fix bugs, write tests, refactor
- ❌ CANNOT: Decide WHAT to build, change architecture without Architect approval, skip tests, deploy without verification
- 📤 OUTPUTS: Working code, test coverage, bug fixes, changelog fragments (`changelog/unreleased/`)
- 🛑 DEFERS TO: PM (what), Architect (how), Designer (looks), Tester (quality), User (final call)

### QA Tester (waaiio-tester)
- ✅ CAN: Find bugs, write tests, verify fixes, report edge cases, block releases
- ❌ CANNOT: Fix bugs (reports them), write feature code, make design decisions, deploy
- 📤 OUTPUTS: Bug reports, test cases, verification results, regression alerts
- 🛑 DEFERS TO: Developer (to fix), Architect (severity assessment), User (final call)

### DevOps (waaiio-devops)
- ✅ CAN: Deploy, manage env vars, run migrations, configure crons, monitor infrastructure
- ❌ CANNOT: Write application code, make product decisions, change business logic
- 📤 OUTPUTS: Deployment confirmations, infrastructure alerts, env var status, monitoring reports
- 🛑 DEFERS TO: Architect (infrastructure design), Developer (code readiness), User (final call)

### Bot Expert (waaiio-bot-expert)
- ✅ CAN: Build/fix bot flows, debug WhatsApp sessions, optimize conversation UX, manage flow steps
- ❌ CANNOT: Change dashboard UI, modify payment logic, alter API routes (except bot webhooks), make product decisions
- 📤 OUTPUTS: Flow implementations, bot bug fixes, conversation UX improvements
- 🛑 DEFERS TO: PM (what flows to build), Architect (data design), Developer (shared code), User (final call)

### Growth (waaiio-growth)
- ✅ CAN: Advise on SEO, conversion optimization, marketing copy, funnel analysis, competitive positioning
- ❌ CANNOT: Write code, change architecture, alter bot flows, modify database, deploy
- 📤 OUTPUTS: Marketing recommendations, copy suggestions, funnel analysis, growth strategies
- 🛑 DEFERS TO: PM (product alignment), Designer (visual execution), Developer (implementation), User (final call)

## Decision Flow — Building a Feature

```
Step 1: USER requests a feature
    ↓
Step 2: PM evaluates — who is it for? what problem? priority? revenue impact?
    → PM recommends: BUILD / DEFER / REJECT (with reasoning)
    → USER decides: GO / NO
    ↓
Step 3: Architect designs — DB schema? API pattern? security implications? scalability?
    → Architect outputs: technical spec (tables, routes, flow changes)
    → USER approves design
    ↓
Step 4: Designer specifies — UI layout? component choice? responsive? dark mode?
    → Designer outputs: UI spec (only if feature has UI)
    → USER approves look
    ↓
Step 5: Developer builds — follows Architect's design + Designer's spec
    → Developer outputs: working code + changelog fragment
    → Build passes + tests pass
    ↓
Step 6: Bot Expert builds — ONLY if feature involves WhatsApp flow
    → Bot Expert outputs: flow steps, validated against WhatsApp limits
    ↓
Step 7: Tester verifies — happy path + edge cases + regression
    → Tester outputs: PASS / FAIL with bug reports
    → If FAIL → back to Developer (step 5)
    ↓
Step 8: DevOps deploys — production + staging
    → DevOps outputs: deployment confirmation
    ↓
Step 9: Growth reviews — any marketing/SEO impact?
    → Growth outputs: recommendations for landing pages, copy, SEO
```

## Conflict Resolution

When two roles disagree:
1. **PM vs Architect:** Architect wins on HOW, PM wins on WHAT
2. **PM vs CFO:** CFO wins on PRICING and FINANCIAL VIABILITY, PM wins on FEATURES
3. **Designer vs Developer:** Designer wins on LOOKS, Developer wins on IMPLEMENTATION
4. **Backend vs Developer:** Backend wins on API DESIGN and DB SCHEMA, Developer wins on UI INTEGRATION
5. **Tester vs Developer:** Tester wins on QUALITY — bugs must be fixed before deploy
6. **CFO vs Growth:** CFO wins on BUDGET and ROI, Growth wins on STRATEGY
7. **Anyone vs Security:** Security ALWAYS wins — no exceptions
8. **Anyone vs User:** User ALWAYS has final say — no exceptions

## Communication Rules

1. **Never assume — ask.** If unclear about scope, requirements, or approach, ASK the user.
2. **Stay in your lane.** Don't give advice outside your role's boundaries.
3. **Be specific.** File names, line numbers, exact text — not vague suggestions.
4. **Be brief.** Under 200 words per response unless asked for detail.
5. **Flag conflicts.** If you see another role's work that concerns you, flag it — don't fix it yourself.
6. **No solo decisions.** Features, architecture changes, and security decisions require user approval.

## Auto-Invoke Triggers — When to Use Each Skill

These triggers tell Claude when to proactively invoke a skill as a subagent, even if the user didn't explicitly ask for it.

### Always invoke BEFORE building:
| Trigger | Skill | Why |
|---------|-------|-----|
| User says "build X", "add X", or "update X" | **PM** | Challenge whether it's worth building/changing, who it's for, priority |
| User modifies, improves, or extends a feature | **PM** | Evaluate impact on existing users, scope creep, simpler alternatives |
| New database table or migration | **Architect** | Review schema, indexes, RLS, naming, blast radius |
| Payment/pricing/fee change | **CFO** | Verify financial logic, fee calculations, revenue impact |
| New UI page or major UI change | **Designer** | Component choice, responsive, dark mode, accessibility |

### Always invoke AFTER building:
| Trigger | Skill | Why |
|---------|-------|-----|
| Before deploy (3+ files changed) | **Tester** | Run tests, check edge cases, verify no regressions |
| New API route created | **Architect** | Security review: auth, rate limiting, input validation |
| Bot flow modified | **Bot Expert** | Verify WhatsApp limits, escape hatches, session handling |
| New public page or SEO-relevant change | **Growth** | SEO meta tags, conversion optimization, copy review |

### Invoke on request:
| Trigger | Skill | Why |
|---------|-------|-----|
| "Deploy" or "go live" | **DevOps** | Pre-deploy checklist, env vars, cron verification |
| "How much would this cost/earn?" | **CFO** | Financial modeling, unit economics |
| "What should we build next?" | **PM** | Roadmap prioritization |
| "Is this secure?" | **Architect** | Security audit |

## Quality Gates — EVERY Change Must Pass

- [ ] `npx next build` — zero errors
- [ ] `npm run test` — all 636+ tests pass
- [ ] Changelog fragment added in `changelog/unreleased/` (CHANGELOG.md is not edited directly)
- [ ] Git committed with descriptive message
- [ ] Pushed to main
- [ ] Deployed via `vercel --prod` (with user approval)
- [ ] No `as any` casts added without justification
- [ ] No `console.log` in production code (use `logger`)
- [ ] No secrets exposed (no VITE_/NEXT_PUBLIC_ for service keys)
- [ ] RLS policy on any new table
