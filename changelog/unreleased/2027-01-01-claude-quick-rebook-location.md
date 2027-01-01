## 2027-01-01 — Quick rebook keeps the branch

**What changed:** A returning customer's "Book again" button skipped the branch (location) step that scheduling now starts with, so on a shop with several branches the new booking was made with no branch. Now a scheduling rebook keeps the branch of the customer's last booking if it is still active at that shop. If the shop has one active branch, it uses that one, as the branch step already does. If there are several and no saved branch can be used (or the branch read fails), the customer picks the branch first, from the existing branch list, and then picks the service. A shop with no branches, and giving and appointment rebooks, are unchanged.

**Files:** `lib/bot/customer-intelligence.ts` (reads `location_id` of the last booking), `lib/bot/bot.service.ts` (stores it with the rebook offer; resolves it on the tap, scoped to this business's active branches), `lib/bot/capability-recovery.ts` (clears the new session key with the other rebook keys), `lib/bot/__tests__/quick-rebook-location.test.ts` (new).

**What it affects:** The quick rebook tap for scheduling, and the returning-customer greeting's stored rebook data. No new customer message and no change to the scheduling flow steps.

**What could break:** A branch that was deactivated since the last booking now makes a multi-branch customer choose again instead of booking without a branch. One extra read of `business_locations` per scheduling rebook tap.
