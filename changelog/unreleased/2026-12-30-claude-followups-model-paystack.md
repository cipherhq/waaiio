## 2026-12-30 — Retired AI model name replaced; Paystack changelog becomes a check-by-hand item

- **What changed:**
  - `shortest.config.ts` and `admin/shortest.config.ts` now use `claude-sonnet-5-6`. The old `claude-sonnet-4-20250514` was retired by Anthropic on 2026-06-15.
  - The provider registry (`docs/ops/provider-registry.json`) drops the retired entry and records both configs under Sonnet 5.6.
  - The weekly outside-change watcher (`scripts/ops/outside-change-watch.mjs`) no longer fetches Paystack's API changelog. paystack.com refuses automated requests (HTTP 403 on every docs page), and the watcher does not try to get around that. The page is instead listed under "Check by hand" in the monthly digest, and the run summary shows it as CHECK BY HAND rather than BROKEN. Paystack's status feed is still read automatically.
- **What it affects:** only the end-to-end test tool and the watcher's GitHub issues. The app's own AI calls are unchanged.
- **What could break:**
  - If paystack.com opens up again, the watcher will not notice by itself. To fetch the page again, remove the `manual` line from its source.
  - The watcher tests now add a retired-model entry themselves through a test-only `registry` option on `runWatch`.
