## 2026-12-14 — Riders checklist item: failed reads no longer hide it; skipped item not read

**What changed:** Two reviewer follow-ups on the "Add your delivery riders" checklist item (#1369). (1) The item is now hidden only when rider dispatch is switched off (`enabled: false`) or the riders read is refused (403). A 5xx answer or a failed network call now shows the item as not done instead of hiding it. Before this change, one failed read could count as "hidden" and auto-dismiss the whole checklist for good. (2) When the shop has skipped the item, `/api/riders` is not called at all.

**Files:** `components/dashboard/OnboardingChecklist.tsx` (the riders item's check only); `components/dashboard/__tests__/onboarding-checklist-riders.test.tsx` (5xx, thrown fetch and skip-no-read cases, plus auto-dismiss with the item done, hidden by switch, hidden by 403, skipped, not done, 5xx and thrown).

**What it affects / what could break:** Only the riders item. A shop whose riders read keeps failing with 5xx now sees the item as not done, and the checklist stays open until the read works or the item is done or skipped. No other item, route or data changed.
