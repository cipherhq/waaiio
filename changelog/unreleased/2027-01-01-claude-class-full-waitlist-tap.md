## 2027-01-01 — Class booking: "Join Waitlist" on the class-full offer reaches the waitlist (#1778)

**Problem:** when a class session is full and the business has Waitlist, `create_booking` offers "Join Waitlist" (`wl_join`) and "No thanks". Only `select_date` handled `wl_join`. On `create_booking` the tap validated as nothing and `next()` returned `null`, which ended the flow, so the customer was never added to the waitlist.

**What changed:**
- `lib/bot/flows/scheduling.flow.ts`, step `create_booking`: `validate('wl_join')` now sets `_join_waitlist: true`, the same key `select_date` sets, and `next()` sends it to `waitlist_join`, as `select_date.next()` does.
- Tests: new `lib/__tests__/class-full-waitlist-tap.test.ts` runs the real `confirmation` / `create_booking` steps against a full class.

**Affects:** the class-full offer only. Every other `create_booking` reply (terms, retry payment, chat, cancel / "No thanks") is unchanged. The waitlist flow itself is not changed here. Its repeated "Join waitlist?" question is being fixed separately (#1773), keyed on the same `_join_waitlist`.

**Could break:** nothing expected. `wl_join` is only offered on this screen at this step.
