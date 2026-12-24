## 2026-12-23 — Waaiio Verify genuine-check load test (issue #1383, S13)

**What changed.** A new load test for the Waaiio Verify genuine-check reply path, and the recorded
run that answers issue #1383's acceptance rows B1, B3, B5 and B6. No application code changed.

**Files.**
* `scripts/genuine-check-load.ts` (new) — seeds a brand, a product line and item codes at the #1383
  Q11 A volumes through the real M641 batch authority, then drives the real check path
  (`classifyVerifyInbound` → `prepareVerifyCheck` → `svc_genuine_check_v2_649` →
  `renderVerifyBotReply`) open-loop at a chosen arrival rate and reports p50/p95/p99 reply latency,
  human-readable and as JSON. Six scenarios: the per-brand peak, the platform peak across brands,
  the flagging threshold, not-found, the brand not-found ceiling, and the report path. It takes
  `--scenario`, so further scenarios can be added without touching the harness. It exits non-zero
  when a target is missed.
* `docs/acceptance/1383-genuine-check-load-report.md` (new) — the recorded run: configuration,
  measured latencies, result mix, the exact head SHA, and what the run does and does not evidence.

**What it affects.** Nothing at runtime. The script is not wired into CI and is not called by any
application path; it is run by hand against a disposable local PostgreSQL 17 database. It refuses
any database that is not local and whose name does not mark it as disposable, so it cannot reach
staging or production.

**What could break.** Nothing in the product. The script itself depends on the Verify check RPC
signature (`svc_genuine_check_v2_649`), the M641 batch authority functions, the M649 rollout switch,
the two M654 report functions, and the Q18 A limit constants (100 checks and 20 not-found attempts
per phone per hour, 2,000 not-found per brand per hour). A change to any of those makes the script
fail loudly rather than report a wrong number, but it will need updating with them. The reported
latency excludes Meta's send leg, the Next.js/webhook/session layer and Supabase connection
pooling, so it is a floor for Waaiio's share of the reply, not a prediction of production latency.
