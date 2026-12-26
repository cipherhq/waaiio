## 2026-12-26 — The M689 rollback no longer claims M690 can be reversed

**What changed:** `docs/ops/689-country-fee-rollback.sql` said "M690 (the three recurring-subscription finalisers) is reversed by its own rollback". There is no such rollback, and that sentence was what made the file's `DROP FUNCTION` look safe. The comment now says what is true and warns against the unsafe sequence it implied.

- No SQL changed. This is the file's header comment only.
- M690's three finalisers call `private.country_fee_for_country(...)` by name at runtime, and this file drops exactly that function. Running it while M690 is applied leaves those finalisers calling a function that no longer exists.
- The drift guards would not notice: PostgreSQL does not track function-body call dependencies, so the finalisers' definition text and catalog hash are unchanged. The old comment used that fact as if it were an argument about runtime safety. It never was.
- The comment now says plainly: do not run this file while M690 is applied, reverse M690 first, and M690's reversal still has to be written.

**Files:** `docs/ops/689-country-fee-rollback.sql` — the header comment.

**What it affects:** What an engineer reads while reversing a migration, which is usually under pressure. No code path, no schema, no test.

**What could break:** Nothing at runtime. The named risk stands until a rollback for M690 exists.

Scope of that risk, so this line is not read as a repository-wide inventory: within the per-country fee family, M686 and M690 are the two with no rollback script. Counted across the whole release range at the prepare target — 680 to 707 — **three** lack one: 680, 686 and 690. M680 comes from a different workstream and is already applied to staging, but it is still inside the production set, because production's last applied migration is 678.
