#!/usr/bin/env bash
set -euo pipefail
test -f lib/__tests__/fair-use-replies-598-db.test.ts
createdb --template=waaiio_release_oracle waaiio_m598_test
psql -q -v ON_ERROR_STOP=1 -d waaiio_m598_test -f docs/ops/653-genuine-check-billing-purpose-rollback.sql
npx vitest run lib/__tests__/fair-use-replies-598-db.test.ts --reporter=verbose --reporter=json --outputFile.json=fair-use-replies.json
node -e "const r=require('./fair-use-replies.json');if(r.numTotalTests!==64||r.numPassedTests!==64||r.numPendingTests||r.numTodoTests||r.numFailedTests){console.error('Expected 64 passed, 0 skipped');process.exit(1)}console.log('M598 fair-use reply limit proof: 64 passed, 0 skipped')"
# Rollback proof. The oracle replays this branch, so it already has M598 and every later migration (M602, M603, M604, M605, M608).
# Later migrations that restate the step-up action CHECK (M603, M605), and M604 built on M603, are rolled back first
# and reapplied last (reverse order), because the M598 rollback restores the M588 list. M605 also depends on M603's tables.
# M602 changes M598 objects, so redo applies it after M598.
# before = oracle + M609, M605, M604, M603, M598 rollbacks; again = before + M598 + M598 rollback; redo = before + M598 + M602 + M603 + M604 + M605 + M608 + M609.
# Required: again equals before (the rollback is exact) and redo equals the oracle (M598 applies cleanly after it).
for db in m598_before m598_again m598_redo; do createdb --template=waaiio_pre_titan_oracle "$db"; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/718-starter-dormancy-saveable-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/709-customer-fee-payment-column-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/708-activate-subscription-interval-acceptance-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/707-country-plan-price-interval-refs-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/705-country-billing-intervals-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/703-customer-fee-country-settings-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/692-country-billing-discount-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/691-country-plan-price-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/689-country-fee-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/687-plan-features-per-country-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/653-genuine-check-billing-purpose-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/622-late-payment-tell-and-close-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/619-waaiio-delivery-rider-signup-switch-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/617-waaiio-delivery-desk-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/609-waaiio-delivery-money-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/605-waaiio-delivery-riders-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/604-waaiio-delivery-checkout-quotes-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/603-waaiio-delivery-settings-rollback.sql; psql -q -v ON_ERROR_STOP=1 -d "$db" -f docs/ops/598-fair-use-replies-rollback.sql; done
for db in m598_again m598_redo; do psql -q -v ON_ERROR_STOP=1 -d "$db" -f supabase/migrations/598_fair_use_replies.sql >/dev/null; done
# M602 changes M598 objects after it, so the oracle (which replays M602) is matched by M598 then M602.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/602_fair_use_warnings.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m598_again -f docs/ops/598-fair-use-replies-rollback.sql
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/603_waaiio_delivery_settings.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/604_waaiio_delivery_checkout_quotes.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/605_waaiio_delivery_riders.sql >/dev/null
# M608 restates M602's functions after them, so redo ends with it (its table, trigger and backfill are idempotent).
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/608_fair_use_trial_scope.sql >/dev/null
# M609 is built on M604's delivery records: rolled back first, reapplied last.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/609_waaiio_delivery_money.sql >/dev/null
# M617 (the desk) is built on M604/M605/M609 and wraps M599/M613 functions: rolled back first, reapplied last.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/617_waaiio_delivery_desk.sql >/dev/null
# M619 replaces an M603 and an M605 function and adds an M603 settings row: rolled back first, reapplied last.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/619_waaiio_delivery_rider_signup_switch.sql >/dev/null
# M622 (late payment L4) restates the step-up list M609 pins: rolled back first, reapplied last.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/622_late_payment_tell_and_close.sql >/dev/null
# M624 (rider payouts) is built on M609/M617: rolled back first, reapplied last.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/624_waaiio_delivery_rider_payouts.sql >/dev/null
# M631 (manual rider payments) is built on M624: rolled back before it, reapplied after it.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/631_waaiio_delivery_manual_rider_payments.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/635_waaiio_delivery_manual_pay_hold.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/653_genuine_check_billing_purpose.sql >/dev/null
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/683_reply_fair_use_release_ready.sql >/dev/null
# M686 restates the M598/M602/M608 fair-use functions (reply_fair_use_problem, reply_fair_use_authorize,
# business_reply_status) with per-country resolution: like M602/M608/M683 it is applied last so redo matches the oracle.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/686_reply_fair_use_per_country_limits.sql >/dev/null
# M687 regexp-rewrites the five commercial-config writers that M598 also rewrites. The oracle (and so
# pre_titan) has M687 applied, so it is rolled back FIRST in the loop above (687 rollback, before 653)
# to restore the M598 form before M598 itself is rolled back and reapplied, then reapplied LAST here so
# redo matches the oracle. before/again never reapply it, so they stay equal with M687 rolled back.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/687_plan_features_per_country.sql >/dev/null
# M689 regexp-rewrites the same five commercial-config writers (appends `country_fee` after M687's
# `plan_features`) plus validate_fee_basis. The oracle (and so pre_titan) has it applied, so it is rolled
# back FIRST in the loop above (before M687) to restore the M598 anchor, and reapplied LAST here so redo
# matches the oracle. before/again never reapply it, so they stay equal with M689 rolled back.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/689_country_fee_per_country.sql >/dev/null
# M691 regexp-rewrites the same five commercial-config writers (appends `country_plan_price` after
# M689's `country_fee`). The oracle (and so pre_titan) has it applied, so it is rolled back FIRST in
# the loop above (before M689) to restore the M598 anchor, and reapplied LAST here so redo matches the
# oracle. before/again never reapply it, so they stay equal with M691 rolled back.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/691_country_plan_price_per_country.sql >/dev/null
# M692 regexp-rewrites the same five commercial-config writers (appends `country_discount` after
# M691's `country_plan_price`) and seeds the quarterly_discount_percentage scalar. The oracle (and so
# pre_titan) has it applied, so it is rolled back FIRST in the loop above (before M691) to restore the
# M598 anchor, and reapplied LAST here so redo matches the oracle. before/again never reapply it, so
# they stay equal with M692 rolled back.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/692_country_billing_discount.sql >/dev/null
# M703 regexp-rewrites the same five commercial-config writers (appends `customer_fee` after M692's
# `quarterly_discount_percentage`). The oracle (and so pre_titan) has it applied, so it is rolled back
# FIRST in the loop above (before M692) to restore the M598 anchor, and reapplied LAST here so redo
# matches the oracle. before/again never reapply it, so they stay equal with M703 rolled back.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/703_customer_fee_country_settings.sql >/dev/null
# M705 regexp-rewrites the same five commercial-config writers (appends `country_intervals` after the
# same M691 `country_plan_price` anchor M692 uses, so it is independent of M692's merge order) and
# widens the billing_interval CHECK to allow 'quarter'. The oracle (and so pre_titan) has it applied,
# so it is rolled back FIRST in the loop above (before M692) to restore the M598 anchor and the pre-M705
# CHECK, and reapplied LAST here so redo matches the oracle. before/again never reapply it, so they
# stay equal with M705 rolled back.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/705_country_billing_intervals.sql >/dev/null
# M707 rewrites only one validator (private.country_plan_price_block_problem, created by M691) to accept
# the new provider_plan_refs_by_interval field; it touches no config-snapshot writer, so it shares no
# anchor with M691/M692/M703/M705. The oracle (and so pre_titan) has it applied, so it is rolled back
# FIRST in the loop above (before M705) to restore M691's validator body, and reapplied here (before M708) so
# redo matches the oracle. before/again never reapply it, so they stay equal with M707 rolled back.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/707_country_plan_price_interval_refs.sql >/dev/null
# M708 rewrites activate_paid_subscription (M418) in place to accept quarter/year — a different function
# from the five commercial-config writers, so it is independent of the M598 anchor and of the M691/M692/
# M703/M705 merge order. The oracle (and so pre_titan) has it applied, so it is rolled back FIRST in the
# loop above (before M705) and reapplied LAST here; the line-82 full-catalog diff then proves M708's
# rollback→reapply is an exact identity on activate_paid_subscription. before/again never reapply it.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/708_activate_subscription_interval_acceptance.sql >/dev/null
# M709 adds one more optional fee_basis key in place, after M689. The same reasoning: this redo
# restores validate_fee_basis through M609 and M689, so M709 is reapplied last to bring it back to
# the oracle's form. Its column and trigger are untouched by the rollbacks above, and the rewrite is
# marker-guarded, so this is a no-op for everything except the fee-basis key.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/709_customer_fee_payment_column.sql >/dev/null
# M718 appends `starter_dormancy` after M703's `customer_fee` entry in the same five commercial-config
# writers (and a save-path validation block before M703's). The oracle (and so pre_titan) has it applied,
# so it is rolled back FIRST in the loop above (before every other rollback, since its text sits next to
# M703's) and reapplied LAST here so redo matches the oracle. before/again never reapply it.
psql -q -v ON_ERROR_STOP=1 -d m598_redo -f supabase/migrations/718_starter_dormancy_saveable.sql >/dev/null
test "$(psql -Atd m598_before -c "SELECT to_regclass('public.business_reply_usage') IS NULL AND to_regprocedure('public.authorize_message_send(uuid,uuid,timestamptz,text)') IS NULL")" = t
for q in \
  "SELECT p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid))||' '||coalesce(p.proacl::text,'')||' '||p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('public','private') AND p.prokind='f' ORDER BY 1" \
  "SELECT table_schema||'.'||table_name||'.'||column_name||' '||data_type FROM information_schema.columns WHERE table_schema IN ('public','private') ORDER BY 1" \
  "SELECT conrelid::regclass||' '||conname||' '||md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace IN ('public'::regnamespace,'private'::regnamespace) ORDER BY 1" \
  "SELECT tgrelid::regclass||' '||tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1"; do
  diff <(psql -Atd m598_before -c "$q") <(psql -Atd m598_again -c "$q")
  diff <(psql -Atd waaiio_pre_titan_oracle -c "$q") <(psql -Atd m598_redo -c "$q")
done
echo "M598 rollback proof: rollback exact, M598 reapplies to the same catalog"
