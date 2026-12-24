## 2026-12-22 — Nigeria reachability check: a broken tester no longer fails it

- **What changed:** the scheduled Nigeria check first asks each tester to open `example.com`. A tester that opens neither that nor one of the two Vercel controls is set aside for that run and named in the summary. All later measurements reuse those same testers. The check now asks for home/mobile testers first and uses 5 testers instead of 2.
- **Why:** one Lagos data-centre network could not look up any address, and failed the check in every run that picked it (about half of all runs), which could hide a real outage. In the 29 runs with saved results, every page-load failure came from that network.
- **Still fails:** when a working tester cannot open or look up Waaiio (the real fault of #537), and when fewer than two networks report, including when testers go offline mid-run (inconclusive, never a pass).
- **Files:** `scripts/ops/nigeria-reachability-gate.sh`, `.github/workflows/nigeria-reachability.yml`, `scripts/__tests__/nigeria-reachability-gate.test.ts` (new, 17 tests).
- **Affects:** only this read-only check. No app, database, DNS or provider change.
- **What could break:** each run uses about 105 of the 250 free Globalping measurements per hour, so several manual runs within an hour can end as inconclusive.
