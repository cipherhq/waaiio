## 2026-12-29 — M717: subscriptions.metadata, stored webhook reconciliation parks, Paystack email token

- **What changed:**
  - **Migration 717** (`supabase/migrations/717_subscription_metadata_and_reconciliation_status.sql`, rollback `docs/ops/717-subscription-metadata-and-reconciliation-status-rollback.sql`):
    - adds `public.subscriptions.metadata` (jsonb NOT NULL DEFAULT `'{}'`). If the column already exists it must be jsonb, or the migration stops;
    - lets `processed_webhook_events.status` hold `'reconciliation_required'`, guarded on M362's exact CHECK definition (anything else stops the migration).
    - No data, function, grant or policy changes.
  - **Webhook reconciliation status.** Every Paystack park write in `app/api/payments/webhook/route.ts` (the provider-managed invoice-unresolved park and both unresolved `charge.success` parks) now checks its result through one helper, `parkUnresolved`. If the write fails, it reports to Sentry and answers 500 so Paystack retries; before, a failed write was ignored.
  - **Email token.** `invoice.create` and `invoice.update` save the Paystack `email_token` into the matching platform subscription's `metadata` (`lib/payments/paystack-renewal.ts`). This happens only on an exact single match, and the token is never logged. The owner downgrade route already reads it there to cancel at Paystack.
  - **Cron rotation.** The retry-failed-charges cron's Paystack reconciliation pass (`app/api/cron/retry-failed-charges/route.ts`) now takes the oldest-tried parks first and re-stamps each one it could not finalize. Parks that never resolve can then no longer crowd newer ones out of its 20-row batch.
  - **Tests.** New real-PostgreSQL test `lib/__tests__/subscription-metadata-recon-status-717-db.test.ts` (7 tests, own CI step). It proves before and after in one database by applying M717's rollback and then M717 again.
- **Why:**
  - `subscriptions.metadata` was never created, yet the owner downgrade route selects it and M505 compares it. On a migration-correct schema, downgrading an active plan answered 503.
  - The status CHECK never allowed `'reconciliation_required'`, which every park writes and the cron reads. Unmatched Paystack charges were never stored, and nothing reported it.
  - No paying shops exist yet. Production's schema has not been checked.
- **What it affects:** Paystack platform subscriptions (downgrade, email token), Paystack webhook parks, the retry-failed-charges reconciliation pass. Unchanged: Stripe, Flutterwave, merchant payments, fee rows, both custody routes.
- **What could break:**
  - Once M717 is applied, every role-F charge is stored as a park, including messaging top-ups and first Pro charges that are handled later in the same request. The cron checks each with Paystack and leaves it parked (no customer subscription matches). Those rows build up for a person to clear.
  - The token is saved only from invoice events. A plan cancelled before its first `invoice.create` still cancels at Paystack with an empty token, as today.
  - The webhook now reads `subscriptions.metadata`, so M717 must be applied before this code is deployed.
