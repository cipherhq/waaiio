## 2027-01-01 — Verify merchant page test no longer fails at random

**What changed:** The test "retains and polls a pending row displaced beyond the two-page tail" (seen failing on #1772, #1774 and #1787 with "Unable to find … validating · 32 processed") sometimes ran a poll while the page's previous refresh was still finishing. That refresh can finish after its rows have appeared on screen. The page deliberately skips a poll while a refresh is running, as it would with the real 5-second timer, so that poll sent nothing and the new figure never appeared. The test helper now has `takenTick()`, which ticks until a poll is actually taken (it sends its first page read). The poll steps that expect a refresh use it. This is the same approach as the earlier in-flight poll fix in this file (51b483b02). Every assertion is unchanged, and the one tick that checks that nothing is polled still uses the plain tick.

**Files:** `lib/genuine/__tests__/merchant-ui.test.tsx`.

**What it affects:** Only this test file. No product code changes.

**What could break:** Nothing in the product. A poll step that should be taken but never is now fails after about 1 second with "expected false to be true" instead of hanging on a missing figure.
