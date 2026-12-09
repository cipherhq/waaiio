## 2026-12-09 — Fair-use warnings follow the current trial; singular "1 reply"

- **What changed:**
  - M608 (`supabase/migrations/608_fair_use_trial_scope.sql`) records when each shop's current trial started (`private.feature_trial_starts`, written by a trigger on `businesses`): at sign-up, and again when an ended trial is revived (`extendFeatureTrial`). Extending a live trial keeps its start.
  - The 80%, 100% and credit-empty warnings count only stamps from a "floor":
    - during a trial, the floor is that trial's start, so a revived trial is warned again (review B P2-A);
    - otherwise it is the end of a trial that already ended, so a trial ending mid-month does not silence the Free or paid plan's warnings for the rest of that month (review A/B P3-A).
    - A claim replaces a stale lower stamp instead of keeping it. The trial's never-counted total starts at the trial's month.
  - A revived trial keeps the trial replies already used (Owner 2026-12-09, "No, keep the old count"): with none left it warns at 100% at once, once per trial.
  - Singular for 1 (Owner 2026-12-09) in `lib/messaging/reply-warnings.ts`: "Never counted this month: 1 reply", "Never counted during your trial: 1 reply", "(up to 1 more reply this month)", "1 of 1 free reply used during your trial." and "1 of 1 free reply used on your {Plan} plan. Resets on {date}.". Every other count stays plural. The stale "pending approval" comment there is removed (the words are approved).
- **Files:** M608 and `docs/ops/608-fair-use-trial-scope-rollback.sql`; `lib/messaging/reply-warnings.ts`; tests `lib/__tests__/fair-use-trial-scope-608-db.test.ts` (new CI step, pinned count) and `lib/__tests__/fair-use-602-handlers.test.ts`; `.github/workflows/ci.yml` (M608 step; the M598 and M602 rollback proofs re-apply M608 last); `docs/MIGRATION_REGISTRY.md`.
- **Affects:** only the fair-use warnings, card stamps and never-counted total, which stay off until the release flag is turned on. Nothing about prices, charges, credit, payments, fees or the trial clock itself changes.
- **Could break:**
  - A shop with no row in `private.feature_trial_starts` falls back to M602's behaviour (all of its stamps count).
  - In the month a trial is revived, the trial's never-counted total also includes that month's earlier never-counted replies, because exempt_count is per month (accepted by the coordinator).
  - Rolling back M608 restores the M602 functions.
