## 2027-01-02 — Class sessions keep being generated after the first 28 days (#1818)

**What changed:**
- The daily cleanup cron (`/api/cron/cleanup`, 03:00) now tops up class sessions 28 days ahead, reusing `generate_class_sessions(id, 28)` unchanged. Before, that generator only ran when a class or its schedule was created or edited, so every class stopped 28 days after its last edit (found on staging: Morning Yoga stopped on 9 Nov). The Classes page copy "Sessions are generated automatically" is now true.
- Only active classes (`services.is_class`, `is_active`) at active businesses (`businesses.status = 'active'`, so pending and suspended businesses are skipped), with an active recurrence rule the generator would use today (the generator's own filter: `is_active`, `effective_from` within 28 days, `effective_until` unset or not past).
- A bounded batch per run (up to 200 classes): the class whose furthest future session is soonest goes first, and no new class starts after 40 s of the route's 60 s limit. The log says how many were processed and how many are left; the rest go the next night (the generator is idempotent).
- 3 of every 4 batch slots go soonest-first; every 4th slot comes from a window over the whole eligible list that moves 50 places a day (no stored state). Classes that can never generate (e.g. an inactive instructor) can't take every slot every night: at the 200 cap every eligible class is reached within about n / 50 nights. Expired rules are filtered in the database read.
- The route stops waiting for the step at 45 s (`withinMs()` in `lib/classes/top-up-sessions.ts`; kept local so the route doesn't depend on the own-number module, which other tests mock), so a database call that never answers can't hold the route past its 60 s limit.
- One class's error is logged with its id and the others continue. The whole step is wrapped and runs beside the other cleanup steps, so a failure there never fails the rest of the route. The route's JSON gains a `classSessions` summary.
- Reads that can pass PostgREST's 1,000-row cap (the recurrence rules, and the future sessions of each group of classes) are paged with a stable order, so no class is silently left out and the soonest-first order uses every session. A read that would pass 500 pages stops the step with an error instead of acting on a partial list.
- No new cron (`vercel.json` is at Vercel's 50-cron cap), no migration, no change to the generator.

**Files:**
- `lib/classes/top-up-sessions.ts` (new)
- `app/api/cron/cleanup/route.ts`
- `lib/__tests__/own-number-notice-email.test.ts` (its database mock gains `or` and `range`, which the new step calls)
- `lib/__tests__/class-sessions-top-up-1818.test.ts` (new, 15 tests)

**What it affects:** class sessions for every eligible class, generated nightly. Classes with bookings keep their sessions: the generator only inserts missing dates (`ON CONFLICT DO NOTHING`).

**What could break:** the cleanup route runs a little longer, bounded by the 40 s cut-off. A class whose rule should have ended but has no `effective_until` keeps getting sessions, the same as creating or editing it would do today.
