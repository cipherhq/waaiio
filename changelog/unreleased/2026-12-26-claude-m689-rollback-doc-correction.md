## 2026-12-26 — The M689 rollback no longer claims M690 can be reversed

**What changed:** `docs/ops/689-country-fee-rollback.sql` said "M690 (the three recurring-subscription finalisers) is reversed by its own rollback". There is no such rollback, and that sentence was what made the file's `DROP FUNCTION` look safe. The comment now says what is true and warns against the unsafe sequence it implied.

- No SQL changed. This is the file's header comment only.
- M690's three finalisers call `private.country_fee_for_country(...)` by name at runtime, and this file drops exactly that function. Running it while M690 is applied leaves those finalisers calling a function that no longer exists.
- The drift guards would not notice: PostgreSQL does not track function-body call dependencies, so the finalisers' definition text and catalog hash are unchanged. The old comment used that fact as if it were an argument about runtime safety. It never was.
- The comment now says plainly: do not run this file while M690 is applied, reverse M690 first, and M690's reversal still has to be written.

**Files:** `docs/ops/689-country-fee-rollback.sql` — the header comment.

**What it affects:** What an engineer reads while reversing a migration, which is usually under pressure. No code path, no schema, no test.

**What could break:** Nothing at runtime. The named risk is unchanged, and is now stated rather than implied.

**M686 and M690 are in-place function rewrites with no reversal path.** That property, not the absent file, is what makes them dangerous: each rewrites existing function bodies in place, and their catalog deltas record only the new state. Every entry in `supabase/catalog-deltas/686_*.json` and `690_*.json` carries `after`, `after_sha256`, `identity` and `operation: "modify"`, and none carries a `before`. So reconstructing a prior body means working back through migration history by hand. M686's missing reversal was recorded nowhere at all until this entry.

Across the whole release range at the prepare target, 680 to 707, **three** migrations have no rollback script: **680, 686 and 690**. M680 is the lower risk of the three — a policy scope, reversible by restating the policy — but it is named here rather than implied, and it sits inside the production set, because production's last applied migration is 678.
