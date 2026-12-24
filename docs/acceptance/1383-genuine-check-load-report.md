# Waaiio Verify — genuine-check load test report (issue #1383)

Acceptance rows **B1, B3, B5 and B6** of the #1383 ledger (Appendix L at r7) ask for a measured load
test: the #1383 **Q11 A** volumes driven against the **Q16 A** target, *"95 of every 100 replies within
5 seconds"*, including concurrent checks on one product line (**S13**). No such test existed; this is
the first recorded run.

* **Script:** [`scripts/genuine-check-load.ts`](../../scripts/genuine-check-load.ts)
* **Exact head SHA:** `3ffb9d360fce002774427a1dde596629cb215d03`
* **Run:** 2026-12-23T11:40:46Z → 12:17:20Z
* **Verdict:** **TARGETS MET.** Every scenario answered every check, and the worst p95 of the six was
  **12.3 ms** against a 5,000 ms target — three orders of magnitude inside it.

## What was measured

Per inbound message, the wall-clock time of the real reply path in one process:

1. `classifyVerifyInbound` — `lib/genuine/bot-routing.ts`
2. `prepareVerifyCheck` and the HMAC digests — `lib/genuine/check.ts`, `lib/genuine/crypto.ts`
3. `public.svc_genuine_check_v2_649` — the authoritative check RPC, called as `service_role`, through
   the real M649 rollout gate (switched on in the disposable database by
   `private.genuine_set_rollout_649`)
4. `renderVerifyBotReply` — `lib/genuine/bot-replies.ts`

Load is applied **open-loop**: each check is scheduled at a fixed arrival time whether or not earlier
ones have finished, so queueing shows up inside the latency rather than slowing the offered rate.

## Environment

| | |
|---|---|
| Database | PostgreSQL **17.12**, local, disposable, created for this run from a clean template |
| Schema | all **600** migrations of the head SHA, applied by `scripts/ci-bootstrap-test-db.sh` |
| Host | 8 CPUs; the 1-minute load average is recorded with every scenario below |
| Reached | nothing outside the local database — no staging, no production, no provider call |

The script refuses any database that is not on `localhost`/`127.0.0.1` with a name containing `load`
or `test`, so it cannot reach staging or production even by mistake.

## Volumes seeded (Q11 A)

Q11 A is **5 million codes per upload, 50 million per brand**.

| Brand | Codes | Through the M641 batch authority | Inserted directly |
|---|---|---|---|
| brand-peak | **5,000,000** | 100,000 | 4,900,000 |
| platform-peak ×5 | 1,000,000 each | 100,000 each | 900,000 each |
| flagging / not-found / ceiling / report | 20,000 each | 20,000 each | — |

Codes seeded through the authority go in as production does: `genuine_admit_batch_641` →
`genuine_claim_batch_641` → `genuine_insert_chunk_641` in 1,000-row chunks across as many two-minute
leases as it takes, resuming from the saved cursor at each new lease, then `genuine_complete_batch_641`
and `genuine_cleanup_batch_641` until the scratch rows are gone. The rest are inserted straight into
`genuine_item_codes` with the same derived codes and the same HMAC (pgcrypto computes the identical
digest; the script asserts this before measuring), attached to a completed batch at the line's current
admission generation. That shortcut is deliberate and is about seeding time only: the check reads the
item-code table and its unique `(business_id, normalized_code_hash)` index, not the path the rows
arrived by, and upload throughput is explicitly out of this test's scope.

## Results

Latencies in milliseconds. "Load" is the host's 1-minute load average while that scenario ran, across
8 CPUs — a measurement taken on a busy machine is not evidence, so it is recorded.

| Scenario | Checks | Rate/min (target) | p50 | p95 | p99 | max | Load | Result |
|---|---|---|---|---|---|---|---|---|
| **brand-peak** — one brand, 5,000,000 codes | 1,000 | 1,000.9 (1,000) | 5.96 | **12.33** | 29.30 | 230.34 | 3.97 | ✅ |
| **platform-peak** — 5 brands at once | 5,000 | 5,000.7 (5,000) | 6.27 | **11.07** | 28.49 | 232.37 | 3.99 | ✅ |
| **flagging** — threshold crossed under load | 1,000 | 1,000.8 (1,000) | 6.89 | **10.28** | 18.68 | 103.09 | 7.77 | ✅ |
| **not-found** — unknown codes | 1,000 | 1,000.9 (1,000) | 5.90 | **8.34** | 13.64 | 82.21 | 3.98 | ✅ |
| **ceiling** — past the brand not-found ceiling | 2,500 | 1,000.4 (1,000) | 5.94 | **8.38** | 10.01 | 138.01 | 2.64 | ✅ |
| **report** — status read plus report write | 500 | 1,001.9 (1,000) | 3.70 | **7.05** | 8.08 | 20.49 | 2.95 | ✅ |

**Zero** failed or misrouted checks in 11,000 checks.

### What each scenario proves beyond the latency

* **brand-peak** — 1,000 checks a minute against one brand holding 5,000,000 codes: 500 first checks
  spread across the whole code space and 500 repeats from a second, distinct phone, so the
  distinct-checker and checker-record writes are under load, not only the lookup. Every check was
  answered (`first` ×500, `repeat_below` ×500).
* **platform-peak** — 5,000 a minute across five brands at once, 1,000,000 codes each, exercising
  the shared counters and the per-brand locks simultaneously. **Cross-brand check events: 0** — no
  brand answered for another brand's code (Q16 A's "no cross-brand answer").
* **flagging** — 250 codes each checked by four distinct phones against a threshold of 3.
  **250 of 250 codes flagged**, 500 warning replies issued. Every code over the threshold was
  flagged, the third Q16 A target.
* **not-found** — 1,000 unknown codes, all answered `not_found`, inside the brand's hourly ceiling.
* **ceiling** — 2,500 not-found attempts against a 2,000/hour ceiling (Q18 A, M628 default): exactly
  **2,000 answered and 500 refused `busy`**, with `genuine_business_hours.over_ceiling` at 500,
  agreeing with the reply count. The refusal path is the fastest of the six (p99 10.0 ms), which
  matters because it is the path a flood actually takes.
* **report** — 500 warning replies, then `svc_genuine_report_status_654` and
  `svc_genuine_submit_report_654` for each. **500 created, 500 stored.**

## What this does not evidence

* **Meta's send leg.** Q16 A is a user-visible target. This bounds Waaiio's share of the reply, which
  is 12 ms at the p95; the WhatsApp Cloud API call, its queueing and the customer's network are not
  measured here and are the rest of the five seconds.
* **The layer around the check.** Next.js routing, webhook signature verification, bot session
  read/write, channel resolution and the billing write in `app/api/webhook/meta-cloud/route.ts` were
  not exercised. Nor were serverless cold starts, Supavisor pooling, PostgREST, or the network
  between a function and the database. A local socket is faster than production: **treat these
  numbers as a floor for the database and composition cost, not as a prediction of production
  latency.** The margin is three orders of magnitude, so the conclusion survives a large multiple,
  but a production measurement after activation is still worth taking.
* **The 50-million brand total — attempted, not recorded.** The brand measured here holds 5,000,000
  codes, Q11 A's maximum *single upload*, not the 50,000,000 *brand* ceiling. A 50-million run was
  attempted at this same SHA and is not reported as a pass:
  * The first attempt failed outright — `new row for relation "genuine_upload_batches" violates
    check constraint "genuine_upload_batches_total"` — because the script created one batch row for
    the whole bulk remainder and M627 caps a batch at 5,000,000 rows. That is fixed: bulk seeding now
    creates one completed batch per 5,000,000 codes, which is also what a real 50-million brand is
    (ten uploads of five million).
  * The second attempt seeded 1,350,000 of the 49,900,000 bulk codes in 586 s — about 2,300 rows a
    second — with the host's 1-minute load average at **85 on 8 CPUs**, because other work was
    running on the same machine. That projects to roughly six hours of seeding, and a latency
    measurement taken on a machine that loaded would not be evidence in any case, so it was stopped
    and its database dropped.
  * It is runnable: `--codes=50000000` on a quiet machine with about **27 GB** of free disk
    (measured: 10,080,000 rows occupy 5,503 MB including the table's seven indexes).
  * What the 5,000,000-code run already settles: the check is one lookup on a unique B-tree whose
    depth grows logarithmically, so a ten-fold larger table adds roughly one index level — a
    fraction of a millisecond against a measured p95 of 12.33 ms and a 5,000 ms target.
* **The file side of S13.** Upload, export, Storage and the cron worker are a different measurement.
* **Real ciphertext.** Seeded rows carry a fixture `encrypted_code`, as the existing M641/M642
  PostgreSQL suites do. The check path never decrypts a code; only export does.

## Reproducing it

```bash
export LC_ALL=C
PG=/usr/local/opt/postgresql@17/bin
D=$(mktemp -d)/pg17
$PG/initdb -D "$D" -U postgres -A trust --no-sync
$PG/pg_ctl -D "$D" -o "-p 55461 -c fsync=off -c synchronous_commit=off -c max_connections=200" -l "$D/log" start
$PG/createdb -h 127.0.0.1 -p 55461 -U postgres waaiio_genuine_load_test
PATH=$PG:$PATH scripts/ci-bootstrap-test-db.sh postgresql://postgres@127.0.0.1:55461/waaiio_genuine_load_test
npx tsx scripts/genuine-check-load.ts \
  --database-url=postgresql://postgres@127.0.0.1:55461/waaiio_genuine_load_test \
  --scenario=all --codes=5000000 --authority-batch=100000 --duration=60 \
  --brand-rate=1000 --platform-rate=5000 --platform-brands=5 --json=run.json
$PG/pg_ctl -D "$D" stop && rm -rf "$D"
```

The script exits non-zero when any selected scenario misses a target, so it can gate a later run
without a human reading the table. It is not wired into CI: it takes tens of minutes and needs a
quiet machine to mean anything.

## Note for the #1385 enterprise addendum

ES25 needs this same `brand-peak` reply measurement three ways — before the addendum's migrations,
after them with the feed off, and after them with the feed on plus one dead and one slow endpoint —
with Q16 A holding in all three. The harness takes `--scenario`, and adding a scenario touches only
the `SCENARIOS` table at the foot of the script; the seed, the driver, the reporting and the exit
code are shared. Those three scenarios belong to that PR and are deliberately not defined here.
This run is the "before" baseline: **p95 12.33 ms at the per-brand peak on 5,000,000 codes**, at the
head SHA above.
