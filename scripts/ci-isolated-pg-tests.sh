set -uo pipefail

# Discover files
mapfile -t PG_FILES < <(find lib -name '*.pg.test.ts' -type f ! -path 'lib/__tests__/waaiio-delivery-609.pg.test.ts' ! -path 'lib/__tests__/web-checkout-636.pg.test.ts' ! -path 'lib/tax/__tests__/purchase-lifecycle.pg.test.ts' ! -path 'lib/tax/__tests__/order-tax-line-638.pg.test.ts' ! -path 'lib/__tests__/web-bank-tender-640.pg.test.ts' ! -path 'lib/__tests__/web-bank-proof-644.pg.test.ts' ! -path 'lib/tax/__tests__/precision-db.test.ts' ! -path 'lib/tax/__tests__/finance-authority-db.test.ts' ! -path 'lib/tax/__tests__/invoice-authority.pg.test.ts' ! -path 'lib/tax/__tests__/sql-calculation-authority.pg.test.ts' ! -path 'lib/tax/__tests__/sql-calculation.pg.test.ts' ! -path 'lib/__tests__/refund-settlement.pg.test.ts' ! -path 'lib/__tests__/refund-migration-guard.pg.test.ts' ! -path 'lib/__tests__/refund-fix-catalog.pg.test.ts' ! -path 'lib/__tests__/refund-fix-cases.pg.test.ts' ! -path 'lib/__tests__/payout-figures.pg.test.ts' ! -path 'lib/__tests__/payout-lock-order.pg.test.ts' ! -path 'lib/__tests__/payout-create-settle.pg.test.ts' ! -path 'lib/__tests__/outside-refunds.pg.test.ts' ! -path 'lib/__tests__/refund-approval.pg.test.ts' ! -path 'lib/__tests__/step-up-hash-parity.pg.test.ts' ! -path 'lib/__tests__/withheld-payout.pg.test.ts' ! -path 'lib/__tests__/write-off.pg.test.ts' ! -path 'lib/__tests__/payout-one-sum.pg.test.ts' ! -path 'lib/__tests__/subscription-reminder-throttle.pg.test.ts' ! -path 'lib/__tests__/refund-approval-routes.pg.test.ts' ! -path 'lib/__tests__/refund-fix-emails.pg.test.ts' ! -path 'lib/__tests__/fee-only-allowance-equivalence.pg.test.ts' ! -path 'lib/__tests__/refund-hourly-check.pg.test.ts' ! -path 'lib/__tests__/money-table-grants-585.pg.test.ts' ! -path 'lib/__tests__/platform-fees-per-payment-586.pg.test.ts' ! -path 'lib/__tests__/refund-request-decide-588.pg.test.ts' ! -path 'lib/__tests__/refund-requests-read-only-590.pg.test.ts' ! -path 'lib/__tests__/refund-request-follow-591.pg.test.ts' ! -path 'lib/__tests__/refund-request-amount-cents-597.pg.test.ts' ! -path 'lib/__tests__/admin-platform-money.pg.test.ts' ! -path 'lib/__tests__/admin-platform-money-catalog.pg.test.ts' ! -path 'lib/__tests__/admin-finance-money-594.pg.test.ts' ! -path 'lib/__tests__/admin-finance-money-catalog.pg.test.ts' ! -path 'lib/__tests__/admin-dashboard-summary-giving.pg.test.ts' ! -path 'lib/__tests__/admin-dashboard-owed.pg.test.ts' ! -path 'lib/__tests__/own-number-conversation-count-583.pg.test.ts' ! -path 'lib/__tests__/own-number-receipt-pass-593.pg.test.ts' ! -path 'lib/__tests__/own-number-pass-digits-610.pg.test.ts' ! -path 'lib/__tests__/own-number-refresh-new-account-612.pg.test.ts' ! -path 'lib/__tests__/own-number-transfer-hold-595.pg.test.ts' ! -path 'lib/__tests__/own-number-leave-change-596.pg.test.ts' ! -path 'lib/__tests__/own-number-give-back-600.pg.test.ts' ! -path 'lib/__tests__/rider-dispatch-599.pg.test.ts' ! -path 'lib/__tests__/rider-dispatch-599-money.pg.test.ts' ! -path 'lib/__tests__/rider-dispatch-slice-b-routes.pg.test.ts' ! -path 'lib/__tests__/rider-dispatch-slice-c.pg.test.ts' ! -path 'lib/__tests__/rider-web-session.pg.test.ts' ! -path 'lib/__tests__/rider-multi-job-613.pg.test.ts' ! -path 'lib/__tests__/product-size-weight-614.pg.test.ts' ! -path 'lib/__tests__/notifications-read-at-620.pg.test.ts' ! -path 'lib/__tests__/feedback-reply-status-621.pg.test.ts' ! -path 'lib/__tests__/bot-visit-starts-625.pg.test.ts' ! -path 'lib/__tests__/genuine-check-capability-626.pg.test.ts' ! -path 'lib/__tests__/genuine-check-capability-wiring-1383.pg.test.ts' ! -path 'lib/__tests__/hardening-630.pg.test.ts' ! -path 'lib/__tests__/storage-read-policy-633.pg.test.ts' ! -path 'lib/__tests__/private-uploads-634.pg.test.ts' ! -path 'lib/__tests__/waaiio-delivery-617.pg.test.ts' ! -path 'lib/__tests__/waaiio-delivery-624.pg.test.ts' ! -path 'lib/__tests__/waaiio-delivery-603.pg.test.ts' ! -path 'lib/__tests__/waaiio-delivery-604.pg.test.ts' ! -path 'lib/__tests__/waaiio-delivery-605.pg.test.ts' ! -path 'lib/__tests__/waaiio-delivery-619.pg.test.ts' ! -path 'lib/__tests__/pod-order-state-606.pg.test.ts' ! -path 'lib/__tests__/pod-status-guard-606-routes.pg.test.ts' ! -path 'lib/__tests__/waaiio-delivery-631.pg.test.ts' ! -path 'lib/__tests__/genuine-check-tables-627.pg.test.ts' ! -path 'lib/__tests__/genuine-check-db-628.pg.test.ts' ! -path 'lib/__tests__/retired-bot-codes-637.pg.test.ts' ! -path 'lib/__tests__/genuine-batch-authority-641.pg.test.ts' ! -path 'lib/__tests__/genuine-check-v2-642.pg.test.ts' ! -path 'lib/__tests__/genuine-service-authority-645.pg.test.ts' ! -path 'lib/__tests__/genuine-worker-checkpoints-646.pg.test.ts' ! -path 'lib/__tests__/voice-shared-643.pg.test.ts' ! -path 'lib/__tests__/voice-usage-639.pg.test.ts' ! -path 'lib/__tests__/waaiio-delivery-635.pg.test.ts' ! -path 'lib/__tests__/waaiio-delivery-688.pg.test.ts' ! -path 'lib/__tests__/web-bank-service-647.pg.test.ts' ! -path 'lib/__tests__/genuine-invalid-record-checkpoint-648.pg.test.ts' ! -path 'lib/__tests__/genuine-rollout-maintenance-649.pg.test.ts' ! -path 'lib/__tests__/web-bank-proof-maintenance-650.pg.test.ts' ! -path 'lib/__tests__/web-bank-provider-credential-fence-651.pg.test.ts' ! -path 'lib/__tests__/customer-fee-web-shop-card-711.pg.test.ts' ! -path 'lib/__tests__/customer-fee-announcement.pg.test.ts' ! -path 'lib/__tests__/genuine-verify-keyword-exclusion-652.pg.test.ts' ! -path 'lib/__tests__/genuine-check-billing-653.pg.test.ts' ! -path 'lib/__tests__/genuine-report-authority-654.pg.test.ts' ! -path 'lib/__tests__/genuine-dashboard-authority-655.pg.test.ts' ! -path 'lib/__tests__/genuine-ceiling-alerts-656.pg.test.ts' ! -path 'lib/__tests__/genuine-group-tables-681.pg.test.ts' ! -path 'lib/__tests__/genuine-group-authority-682.pg.test.ts' ! -path 'lib/__tests__/genuine-warranty-684.pg.test.ts' ! -path 'lib/__tests__/titan-dva-foundation-658.pg.test.ts' ! -path 'lib/__tests__/titan-dva-verified-receipts-659.pg.test.ts' ! -path 'lib/__tests__/titan-dva-apply-authority-660.pg.test.ts' ! -path 'lib/__tests__/titan-dva-finalization-661.pg.test.ts' ! -path 'lib/__tests__/titan-dva-payable-662.pg.test.ts' ! -path 'lib/__tests__/titan-dva-refund-ledger-663.pg.test.ts' ! -path 'lib/__tests__/titan-dva-notices-664.pg.test.ts' ! -path 'lib/__tests__/titan-dva-staging-admin-665.pg.test.ts' ! -path 'lib/__tests__/titan-dva-account-ready-670.pg.test.ts' ! -path 'lib/__tests__/titan-dva-fee-held-recovery-671.pg.test.ts' ! -path 'lib/__tests__/titan-dva-confirmation-provenance-672.pg.test.ts' ! -path 'lib/__tests__/customer-promo-pickup-675.pg.test.ts' ! -path 'lib/__tests__/manual-payout-approval-677.pg.test.ts' ! -path 'lib/__tests__/payout-admission-678.pg.test.ts' ! -path 'lib/__tests__/invoice-draft-create-676.pg.test.ts' ! -path 'lib/__tests__/genuine-merchant-app-routes.pg.test.ts' ! -path 'lib/__tests__/genuine-dashboard-app-routes.pg.test.ts' ! -path 'lib/__tests__/web-bank-customer-app.pg.test.ts' ! -path 'lib/__tests__/service-categories-migration.pg.test.ts' ! -path 'lib/__tests__/shared-sender-priority-667.pg.test.ts' ! -path 'lib/__tests__/support-message-policy-668.pg.test.ts' ! -path 'lib/__tests__/ace-quota-admission-669.pg.test.ts' ! -path 'lib/__tests__/ace-draft-admission-714.pg.test.ts' | sort)
test -f lib/__tests__/agent-business-compat-1353.pg.test.ts || exit 1
test -f lib/__tests__/native-form-lifecycle-591.pg.test.ts || exit 1
test -f lib/__tests__/refund-request-decide-588.pg.test.ts || exit 1
test -f lib/__tests__/saved-card-shared-routing.pg.test.ts || exit 1
test -f lib/__tests__/accounting-migration-installation.pg.test.ts || exit 1
test -f lib/__tests__/recurring-cancellation-503.pg.test.ts || exit 1
test -f lib/__tests__/party-slug-foundation-504.pg.test.ts || exit 1
test -f lib/__tests__/full-release-additive-506.pg.test.ts || exit 1
test -f lib/__tests__/subscription-owner-downgrade.pg.test.ts || exit 1
test -f lib/__tests__/first-shared-assignment-507.pg.test.ts || exit 1
test -f lib/__tests__/business-control-columns-508.pg.test.ts || exit 1
test -f lib/__tests__/table-keyword-whole-word-509.pg.test.ts || exit 1
test -f lib/__tests__/table-overnight-510.pg.test.ts || exit 1
test -f lib/__tests__/seating-holds-542.pg.test.ts || exit 1
test -f lib/__tests__/party-seating-by-tag-514.pg.test.ts || exit 1
test -f lib/__tests__/business-upload-paths-878.pg.test.ts || exit 1
test -f lib/__tests__/profile-consent-preferences-515.pg.test.ts || exit 1
test -f lib/__tests__/seating-resource-gallery-516.pg.test.ts || exit 1
test -f lib/__tests__/form-sends-517.pg.test.ts || exit 1
test -f lib/__tests__/party-tables-grants-519.pg.test.ts || exit 1
test -f lib/__tests__/api-key-dml-lockdown-520.pg.test.ts || exit 1
test -f lib/__tests__/scheduling-price-authority-604.pg.test.ts || exit 1
test -f lib/__tests__/payout-covered-range-521.pg.test.ts || exit 1
test -f lib/__tests__/property-stay-no-overlap-522.pg.test.ts || exit 1
test -f lib/__tests__/public-views-security-invoker-523.pg.test.ts || exit 1
test -f lib/__tests__/resellers-own-record-read-only-524.pg.test.ts || exit 1
test -f lib/__tests__/feature-trial-clock-525.pg.test.ts || exit 1
test -f lib/__tests__/booking-intakes-526.pg.test.ts || exit 1
test -f lib/__tests__/shared-channel-has-no-owner-527.pg.test.ts || exit 1
test -f lib/__tests__/customer-message-guards-536.pg.test.ts || exit 1
test -f lib/__tests__/admin-passkey-step-up-538.pg.test.ts || exit 1
test -f lib/__tests__/customer-suspensions-547.pg.test.ts || exit 1
test -f lib/__tests__/admin-whatsapp-broadcasts-548.pg.test.ts || exit 1
test -f lib/__tests__/stay-confirmation-code-552.pg.test.ts || exit 1
test -f lib/__tests__/product-day-availability-555.pg.test.ts || exit 1
test -f lib/__tests__/weekly-menu-upload-556.pg.test.ts || exit 1
test -f lib/__tests__/table-packages-557.pg.test.ts || exit 1
test -f lib/__tests__/service-role-writes-558.pg.test.ts || exit 1
test -f lib/__tests__/recurring-record-writes-566.pg.test.ts || exit 1
test -f lib/__tests__/customer-email-blocks-559.pg.test.ts || exit 1
test -f lib/__tests__/admin-step-up-signin-actions-560.pg.test.ts || exit 1
test -f lib/__tests__/business-phone-changed-at-561.pg.test.ts || exit 1
test -f lib/__tests__/subscription-admin-action-553.pg.test.ts || exit 1
test -f lib/__tests__/admin-access-tightening-549.pg.test.ts || exit 1
test -f lib/__tests__/admin-passkey-acl-539.pg.test.ts || exit 1
test -f lib/__tests__/party-multi-question-tags-537.pg.test.ts || exit 1
test -f lib/__tests__/party-rsvp-flow-540.pg.test.ts || exit 1
test -f lib/__tests__/custom-flow-541.pg.test.ts || exit 1
test -f lib/__tests__/custom-flow-answers-546.pg.test.ts || exit 1
PG_COUNT=${#PG_FILES[@]}
printf '%s\n' "${PG_FILES[@]}" | grep -Fx 'lib/__tests__/legacy-accounting-hold.pg.test.ts' >/dev/null || { echo 'Missing required accounting-hold SQL proof'; exit 1; }
printf '%s\n' "${PG_FILES[@]}" | grep -Fx 'lib/__tests__/recurring-payment-provenance.pg.test.ts' >/dev/null || { echo 'Missing required recurring payment provenance SQL proof'; exit 1; }
echo "Found $PG_COUNT .pg.test.ts file(s):"
printf '  %s\n' "${PG_FILES[@]}"

if [ "$PG_COUNT" -eq 0 ]; then
  echo "❌ No .pg.test.ts files found — guard tripped"
  exit 1
fi

# These files share one PostgreSQL cluster, and roles live in it, not
# in each clone. An unconditional ALTER ROLE on a shared role rewrites
# the same pg_authid row from parallel jobs and fails at random with
# XX000 "tuple concurrently updated". The roles above already have the
# right attributes, so a file may only ALTER one inside IF NOT/ELSIF NOT.
UNSAFE_ALTERS=$(grep -nE "ALTER ROLE (service_role|anon|authenticated)\b" "${PG_FILES[@]}" | grep -vE "(ELSIF|IF) NOT \(SELECT rol" | grep -vE "^[^:]+:[0-9]+:[[:space:]]*//" || true)
if [ -n "$UNSAFE_ALTERS" ]; then
  echo "❌ Unconditional ALTER ROLE on a shared role (races across parallel files):"
  echo "$UNSAFE_ALTERS"
  exit 1
fi

# Create one database per file (cloned from pg_template_clean).
# Done sequentially because CREATE DATABASE ... TEMPLATE requires
# no other connections to the template.
declare -A DB_MAP
for i in "${!PG_FILES[@]}"; do
  DB_NAME="pg_test_${i}"
  psql -d postgres -c "DROP DATABASE IF EXISTS ${DB_NAME};"
  psql -d postgres -c "CREATE DATABASE ${DB_NAME} TEMPLATE pg_template_clean;"
  DB_MAP["${PG_FILES[$i]}"]="$DB_NAME"
  echo "  ✅ ${DB_NAME} (from pg_template_clean) ← ${PG_FILES[$i]}"
done

# Run each file in parallel, capped at 4 concurrent jobs
mkdir -p /tmp/pg-test-logs
PIDS=()
FAILED=0
for file in "${PG_FILES[@]}"; do
  db="${DB_MAP[$file]}"
  slug=$(echo "$file" | sed 's|[/.]|_|g')
  log="/tmp/pg-test-logs/${slug}.txt"
  (
    TEST_DATABASE_URL="postgresql://test_runner:test_only_ephemeral@localhost:5432/${db}" \
      npx vitest run "$file" --reporter=verbose 2>&1 | tee "$log"
  ) &
  PIDS+=($!)
  # Cap at 4 concurrent
  if [ "${#PIDS[@]}" -ge 4 ]; then
    wait "${PIDS[0]}" || FAILED=1
    PIDS=("${PIDS[@]:1}")
  fi
done

# Wait for all remaining
for pid in "${PIDS[@]}"; do
  wait "$pid" || FAILED=1
done

# Always print all logs before deciding to exit
echo ""
echo "═══════════════════════════════════════════════════"
echo "Combined .pg.test.ts results"
echo "═══════════════════════════════════════════════════"
for file in "${PG_FILES[@]}"; do
  slug=$(echo "$file" | sed 's|[/.]|_|g')
  log="/tmp/pg-test-logs/${slug}.txt"
  echo ""
  echo "── ${file} (database: ${DB_MAP[$file]}) ──"
  tail -20 "$log"
done

if [ "$FAILED" -ne 0 ]; then
  echo ""
  echo "❌ One or more .pg.test.ts files failed"
  exit 1
fi
