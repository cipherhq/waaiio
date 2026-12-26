## 2026-12-26 — The M689 rollback no longer claims M690 can be reversed

**What changed:** `docs/ops/689-country-fee-rollback.sql` said "M690 (the three recurring-subscription finalisers) is reversed by its own rollback". There is no such rollback, and that sentence was what made the file's `DROP FUNCTION` look safe. The comment now says what is true and warns against the unsafe sequence it implied.

- No SQL changed. Comment only, in two places: the header warning and the drop-site note above `DROP FUNCTION`.
- M690's three finalisers call `private.country_fee_for_country(...)` by name at runtime, and this file drops exactly that function. Running it while M690 is applied leaves those finalisers calling a function that no longer exists.
- The drift guards would not notice: PostgreSQL does not track function-body call dependencies, so the finalisers' definition text and catalog hash are unchanged. The old comment used that fact as if it were an argument about runtime safety. It never was.
- The comment now says plainly: do not run this file while M690 is applied, reverse M690 first, and M690's reversal still has to be written.

**Files:** `docs/ops/689-country-fee-rollback.sql` — the header comment and the comment above the `DROP FUNCTION` lines.

**What it affects:** What an engineer reads while reversing a migration, which is usually under pressure. No code path, no schema, no test.

**What could break:** Nothing at runtime. The named risk is unchanged, and is now stated rather than implied.

**M686 and M690 rewrite functions in place and have no reversal path.** That property, not the absent file, is what makes them dangerous, and reversing each one means something different:

- **M690** — three entries, all `modify`: `finalize_paystack_recurring_charge`, `finalize_stripe_recurring_charge`, `finalize_token_recurring_charge`. Reversing it means restoring three bodies.
- **M686** — five entries: **three `modify`** (`business_reply_status`, `reply_fair_use_authorize`, `reply_fair_use_problem`) and **two `add`** (`private.reply_fair_use_for_country`, `private.reply_fair_use_limits_problem`). Reversing it means restoring three bodies **and dropping two functions it created**. A reversal that only restores bodies leaves those two orphaned.

Neither delta records a prior state: across all eight entries every one carries `after`, `after_sha256`, `identity` and `operation`, and none carries a `before`. So for the five rewrites, reconstructing a prior body means working back through migration history by hand; for the two additions the question does not arise, because reversing those is a drop. M686's missing reversal was recorded nowhere at all until this entry.

Across the release range at the prepare target, 680 to 707, **three** migrations have no rollback script: **680, 686 and 690**. M680 is the lower risk of the three — a policy scope, reversible by restating the policy — but it is named here rather than implied.
