# Migration Registry

## Naming Convention

Waaiio uses **sequential numeric prefixes**: `NNN_description.sql`

Examples: `247_admin_role_escalation_fix.sql`, `248_otp_delivery_tracking.sql`

### Why Not Timestamps?

Supabase CLI generates timestamp-based filenames by default (e.g., `20260725123456_name.sql`). However, the existing 248 migrations use sequential `NNN_` prefixes. Timestamp-based names sort incorrectly against sequential names in ASCII order (`20260725...` < `248_...`), which would break CI migration application order.

**Decision:** Continue sequential naming. Use an explicit reservation process to prevent collisions.

## Merchant notifications renumbered above the Release V3 lock (PR #813)

Owner decisions 2026-11-04: option A (renumber above the lock) and staging plan S1 (undo and re-apply). The old numbers 499, 502 and 510 are no longer used by #813.

| Version | Name | Status | Notes |
|---------|------|--------|-------|
| 511 | `merchant_notifications` | Reserved by PR #813 (was 499) | Staging's earlier 499 is removed by `scripts/release-v3/staging-813-teardown.sql` (#872) before release. |
| 512 | `merchant_notification_invitation_lifetime` | Reserved by PR #813 (was 502) | Staging's earlier 502 is removed the same way. |
| 513 | `merchant_notification_pre_emission_recovery` | Reserved by PR #813 (was 510, earlier 507) | Never applied to a hosted environment. |

## Merchant notification invitation lifetime (superseded: now 512, see above)

| Version | Name | Status | Notes |
|---------|------|--------|-------|
| 502 | `merchant_notification_invitation_lifetime` | Superseded by 512 (PR #813) | Owner-approved 48-hour expiry for newly issued email/WhatsApp invitations. Existing invitation expiry and consent protections unchanged. Requires M499. |

## Accounting compatibility packaging reservations

| Version | Name | Status | Notes |
|---------|------|--------|-------|
| 501 | `accounting_cutover_installer` | Reserved; source only, not applied | Installs an Owner-only private activation procedure. Never invokes activation during migration. Operational activation requires separate approval and receipt. |
| 500 | `accounting_hold_preparation` | Reserved; source only, not applied | Inert tables/private implementations only; no enrollment, public refund replacement, or financial guard activation. |
| 499 | `merchant_notifications` | Superseded by 511 (PR #813) | Old number; no longer used by #813. |

## Reduced payout compatibility reservations

| Version | Name | Status | Notes |
|---------|------|--------|-------|
| 499 | `merchant_notifications` | Superseded by 511 (PR #813) | Verified multi-recipient enrollment and durable merchant alert dispatch. |
| 498 | `manual_settlement_rejection_guard` | Reserved; source only, not applied | Locks and rejects already-approved manual payouts before rejection or adjustment release. Requires M440/M444 final state. |
| 518 | `scheduling_price_authority_core` | Reserved by PR #806 | Separate work; renumbered from 497 (2026-11-05). |

## Current State

| Version | Name | Status | PR | Notes |
|---------|------|--------|----|-------|
| 524 | `resellers_own_record_read_only` | RESERVED — NOT APPLIED | (this PR) | A reseller reads its own `resellers` row; writes only by admin (aal2) RLS or the service role. Exact grants for anon/authenticated/service_role. Owner decision 2026-11-06. Owner: claude/m524-reseller-own-record-read-only. Apply only after the reseller branding service-client write (PR claude/reseller-free-until-paid) is in the production build. |
| 523 | `public_views_security_invoker` | Applied to staging and production (verified) | #927 | `businesses_public` and `whatsapp_channels_public` run as the caller (`security_invoker`) and read through two read-only functions in the new non-API schema `public_view_private`. Same public columns and rows; view grants set exactly to SELECT for anon, authenticated and service_role. Applied 2026-11-06 with Owner approval per environment, as one whole-file statement: staging ledger `20261106141919`, production ledger `20261106142321`, statement md5 `b2a6cd53cd6d48ccf2d0f84e92dc3873` (equals the file). Apply checks and Security Advisor lint 0010 cleared in both; evidence in #927. Catalog-scope follow-up: #929. |
| 518 | `scheduling_price_authority_core` | RESERVED — NOT APPLIED | #806 (issue #602) | Core price authority; configurable modes excluded. Owner: codex/604-scheduling-price-authority-core. Renumbered from 497 to 518 on 2026-11-05 (497 is below the Release V3 lock at 508; 511–513 are #813's). Supersedes the stale M495 coordination allocation; preserves occupied M495/M496. |
| 496 | `channel_number_continuity` | SOURCE ONLY — NOT APPLIED | #799 | Channel number continuity & recovery: merchant_step_up_authorizations, channel_change_approvals (two-admin), channel_transition_audit (append-only), atomic promotion/disconnect/execution wrappers, admin step-up CHECK extension. Disposable PG only. |
| 495 | `embedded_signup_sessions` | MERGED — rollout not verified here | #805 | Embedded Signup session binding; preserved when renumbering continuity to M496. |
| 490 | `party_reminder_delivery` | SOURCE ONLY — NOT APPLIED | #762 / #785 | Party reminder dispatch records and service-only inbound transport receipts; requires whatsapp_channels; disposable PG only. |
| 489 | `party_rsvp_questions` | SOURCE ONLY — NOT APPLIED | #762 / #785 | Versioned Party questions and atomic RSVP completion; requires M457/M486. |
| 486 | `party_seating_groups_pins_atomic_plans` | RESERVED / PR ONLY — NOT APPLIED | #762 | Ten-path seating slice: group/table scope, manual pins, weighted atomic plans and replay. Real M457/M486 disposable PG acceptance in party-seating-762.pg.test.ts; no hosted migration authorized. |
| 452 | `cancellation_intent_charge_gate` | PROPOSED / NOT APPLIED (Issue #664 hold) | #605 | Adds durable cancel intent and hardened Paystack/Flutterwave claim/dispatch/finalizer; owner approval and staging rollout required. |
| 438 | `business_app_coexistence` | PR only (not applied) | #607 | Coexistence schema extensions. Coordinated with M437 (#606) and M436 (#604). |
| 437 | `native_whatsapp_forms` | PR only (not applied) | #606 | Native Flow columns on forms/form_responses. Coordinated with M438 (#607) and M436 (#604). |
| 436 | `scheduling_price_authority` | PR only (not applied, DRAFT) | #604 | Scheduling price authority. Financial integrity lane — do not modify. |
| 298 | `complete_order_payment_backfill` | Applied to production and forensically verified | #73 | Applied through Supabase Management API SQL (not CLI `migration up --linked`). Recorded through `migration repair --status applied 298`. Dry run had shown 79 migrations; approved procedure required stopping; procedure deviation occurred. Resulting production state verified correct. Exactly 11 order_id values populated. business_id was not populated or inferred. Pending rows now zero. Populated consistent count now 39. Canonical evidence: corrected forensic JSON. Original execution evidence preserved as superseded. Migration 298 must not be rerun. |
| 297 | `complete_migration_115_trigger` | Applied to production (verified) | #63 | Forward fix: creates missing properties_updated_at trigger on public.properties, completing Migration 115's schema intent. Uses existing update_updated_at() function. Idempotent. No data backfill required. Production-verified 2026-07-28. |
| 296 | `restrict_sensitive_rpc_execution` | Applied to production (verified) | #62 | Forward fix: revokes pre-existing direct anon/authenticated EXECUTE grants on 7 SECURITY DEFINER RPCs (book_slot_atomic, restore_stock, restore_variant_stock, restore_tickets_sold, redeem_loyalty_points, increment_campaign_donation, upsert_customer_profile). All confirmed service-role-only via application caller audit. |
| 295 | `restrict_recurring_charge_rpc_execute` | Applied to production (verified) | #61 | Forward fix: revokes pre-existing direct anon/authenticated EXECUTE grants on process_recurring_charge that survived Migration 244's REVOKE FROM PUBLIC |
| 294 | `complete_migration_119_index` | Applied to production (verified) | #56 | Completes missing idx_form_responses_business from Migration 119 |
| 293 | `fix_production_table_exposure` | Applied to production (verified) | #54 | Security remediation — production-verified per PR #55 |
| 292 | `atomic_payout_claim` | Applied to production | #50 | |
| 248 | `otp_delivery_tracking` | Applied to production | #38 | |
| 247 | `admin_role_escalation_fix` | Applied to production | #36 | |
| 246 | `phone_otp_challenges` | Batch 9 repaired (tracked) | #35 | Batch 9 production-verified 2026-07-30. 13 objects, all exact match. Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-09-production-verification.json` (V3 SHA `ca531e1e`). |
| 245 | `fix_book_slot_atomic_overloads` | Batch 9 repaired (tracked) | — | Batch 9 production-verified 2026-07-30. 4 objects: 3 exact match, 1 equivalent-stricter (`book_slot_atomic` execute grants — Migration 296 revokes EXECUTE from anon/authenticated with role-existence guards, stricter than original). Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-09-production-verification.json` (V3 SHA `ca531e1e`). |
| 243 | `growth_credit_hardening` | Batch 9 repaired (tracked) | — | Batch 9 production-verified 2026-07-30. 17 objects, all exact match. Supersedes 7 objects from Migration 242 (reserve_credits_atomic, consume_credits_atomic, release_expired_credits function bodies and grants, uq_growth_campaign_dedup constraint). Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-09-production-verification.json` (V3 SHA `ca531e1e`). |
| 242 | `growth_credit_atomic` | Batch 9 repaired (tracked) | — | Batch 9 production-verified 2026-07-30. 8 objects: 1 exact match, 7 superseded by Migration 243 (`243_growth_credit_hardening.sql`). Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-09-production-verification.json` (V3 SHA `ca531e1e`). |
| 241 | `growth_engine` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 59 objects: 58 exact match, 1 superseded (`customer_consents.customer_consents_service_insert` policy — superseded by Migration 242). Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 240 | `ai_classification_log_owner_rls` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 1 object, exact match. Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 239 | `ai_conversation_config` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 13 objects, all exact match. Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 238 | `remove_gupshup` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 2 objects, all exact match. Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 237 | `opt_out_suppression` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 5 objects, all exact match. Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 236 | `session_versioning` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 4 objects, all exact match. One comment-only raw-definition difference (normalized executable SQL identical; no committed matching blob exists). Remote history repair completed 2026-07-31. No SQL executed. V3 evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 235 | `catalog_order_quantity_validation` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 1 object, exact match. Supersedes Migration 231 `create_catalog_order_atomic` function body. Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 234 | `revoke_catalog_order_public` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 2 objects, all exact match. Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 233 | `atomic_recurring_charge` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 3 objects: 1 exact match, 1 equivalent-stricter (`process_recurring_charge.revoke_public` — Migration 295 closes DEFAULT PRIVILEGES gap), 1 superseded (function body superseded by Migration 244 `payment_source_classification`). Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 232 | `webhook_event_state_machine` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 3 objects, all exact match. Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 231 | `atomic_catalog_order` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 1 object, superseded (function body superseded by Migration 235 `catalog_order_quantity_validation`). Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 230 | `attendance_rls_hardening` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 7 objects, all exact match. Supersedes Migration 229 `attendance_log.service_insert` policy. Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 229 | `attendance_log` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 7 objects: 6 exact match, 1 superseded (`attendance_log.service_insert` policy — superseded by Migration 230 `attendance_rls_hardening`). Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 228 | `add_pending_subscription_status` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 1 object, exact match. Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 227 | `customer_ltv_tier` | Batch 8 repaired (tracked) | — | Batch 8 production-verified 2026-07-30. 2 objects, all exact match. Remote history repair completed 2026-07-31. No SQL executed. Verification evidence: `batch-08-production-verification.json` (V3 SHA `f2d54c69`). |
| 244 | `payment_source_classification` | Applied to production (verified) | — | Production-verified 2026-07-27. payment_source column, process_recurring_charge RPC update, backfill. Permission gap fixed by Migration 295. |
| 200 | `partner_events_api` | Applied to production (verified) | — | Production-verified 2026-07-27. api_key_id nullable UUID with FK to api_keys(id) ON DELETE SET NULL; partial B-tree index exists; event count remained 14; existing events remain NULL. |
| 199 | `campaign_donation_toggles` | Applied to production (verified) | #58 | Adds allow_after_end_date and allow_after_goal_met BOOLEAN columns to campaigns. Production-verified 2026-07-27. |
| 182 | `recurring_bookings` | Individually verified and recorded | — | Recurring bookings schema verified present in production. Individually recorded 2026-07-28. |
| 181 | `recurring_charge_rpc` | Individually verified and recorded | — | process_recurring_charge RPC verified present in production. Individually recorded 2026-07-28. |
| 176 | `api_keys` | Individually verified and recorded | — | API keys table verified present in production. Individually recorded 2026-07-28. |
| 120 | `auto_approve` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 119 | `forms` | Applied (completed by Migration 294) | #56 | All statements satisfied: tables, policies, indexes exist. Final missing index supplied by Migration 294. Individually recorded as applied. |
| 118 | `event_self_checkin` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 117 | `appointments_table` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 116 | `document_share_improvements` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 115 | `properties` | Fully satisfied and individually recorded | #63 | All 12 durable schema effects present. Missing trigger supplied by Migration 297 (production-verified 2026-07-28). |
| 114 | `event_ticket_types` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 113 | `add_missing_capability_enum_values` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 112 | `campaign_donation_limits` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 111 | `feedback_improvements` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 110 | `queue_realtime` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 109 | `campaign_donations` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 108 | `refund_requests` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 106 | `new_subcategories` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 104 | `event_services_category` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 103 | `service_features` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 138 | `dashboard_aggregate_rpcs` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 137 | `atomic_booking_slot` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 136 | `fix_session_race_and_booking_race` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 135 | `drop_permissive_storage_policy` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 134 | `add_new_capability_enum_values` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 133 | `storage_bucket_security` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 132 | `reservation_checkin_flow` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 131 | `standalone_invites` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 129 | `payout_adjustments` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 128 | `platform_fee_refund` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 127 | `notification_preferences` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 125 | `membership_tiers` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 124 | `auto_reply` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 123 | `add_assigned_channel_id` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 121 | `property_blocked_dates` | Batch 2 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 153 | `payment_confirmation_dedup` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 152 | `catalog_sync` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 151 | `llm_classifications_owner_rls` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 150 | `group_bookings_waitlist_conversion` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 149 | `public_event_booking_slugs` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 148 | `add_missing_fk_indexes` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 147 | `auto_last_active_on_deactivate` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 146 | `service_buffer_time` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 145 | `saved_card_pin` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 144 | `rls_fix_permissive_policies` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 143 | `add_paypal_gateway` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 142 | `checkin_checkout_noshow` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 141 | `fix_atomic_booking_enum_casts` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 140 | `fix_atomic_booking_for_update` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 139 | `fix_atomic_booking_type_cast` | Batch 3 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |
| 171 | `subscription_payments` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 170 | `subscription_expired_status` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 169 | `scheduled_broadcasts` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 168 | `multi_agent_chat` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 167 | `order_payment_fixes` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 166 | `fix_appointment_booking` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 165 | `auto_customer_profile` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 162 | `pre_booking_questions_and_followup` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 161 | `admin_roles_finance_operations` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 159 | `payout_dedup_constraint` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 158 | `platform_fee_dedup_and_campaign_atomic` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 157 | `atomic_loyalty_points_redemption` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 156 | `atomic_form_response_count` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 155 | `class_booking_multi_location` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 154 | `service_packages` | Batch 4 repaired (tracked) | — | Remote history repair completed 2026-07-29. No SQL executed. |
| 225 | `flow_dropoff_analytics` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 224 | `event_tickets_reminder_sent` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 223 | `security_fix_exposed_tables` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Policy `public_read_active_businesses` on businesses superseded by Migration 293 (`293_fix_production_table_exposure.sql`) — policy dropped and replaced with stricter role-based access. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 221 | `admin_permissions` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 220 | `profiles_admin_insert` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 219 | `admin_rls_missing_tables` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 218 | `resellers_admin_rls` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 215 | `annual_billing` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 214 | `security_rls_fix` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 213 | `pending_transfers_campaign_id` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 212 | `platform_fee_invoices` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 211 | `ocr_result_and_admin_rls` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 210 | `receipt_ocr` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 209 | `direct_bank_transfer` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 208 | `payment_channels` | Batch 7 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-07-production-verification.json` (SHA `ef3822de`). Repair evidence: `batch-07-repair.json` (SHA `d99a37ee`). |
| 207 | `reseller_full` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 206 | `demo_requests` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 205 | `resellers` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 204 | `party_enhancements` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 203 | `keyword_campaigns` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 202 | `balance_reminder_settings` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 201 | `session_security` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 198 | `party_custom_responses` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 197 | `event_refund_policy` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 196 | `waiver_capability_enum` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 195 | `pay_link_limits` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 194 | `blocked_phones_table` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 193 | `fix_search_path` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 192 | `secure_revenue_rpcs` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 191 | `scan_to_pay` | Batch 6 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. Verification evidence: `batch-06-production-verification.json` (SHA `0fc3ff1f`). Repair evidence: `batch-06-repair.json` (SHA `e38ca82b`). |
| 190 | `gateway_fees_and_custom_overrides` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 189 | `waiver_access_token` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 188 | `waiver_template_pdf_url` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 186 | `waivers` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 185 | `add_dashboard_booking_channel` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 184 | `campaign_soft_delete` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 183 | `check_constraints_and_cascade_fixes` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 180 | `api_keys_external_booking` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 179 | `capability_custom_label` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 178 | `capability_sort_order` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 177 | `add_missing_capability_types` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 175 | `public_property_read` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 174 | `contract_references` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 173 | `restore_stock_rpc` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 172 | `recurring_billing` | Batch 5 repaired (tracked) | — | Remote history repair completed 2026-07-30. No SQL executed. |
| 102 | `service_availability` | Batch 1 repaired (tracked) | — | Remote history repair completed 2026-07-28. No SQL executed. |

**Batch 1 repair summary:** 15 versions (102-120) now tracked in remote schema_migrations.
**Batch 2 repair summary:** 15 versions (121-138) now tracked in remote schema_migrations. Remote count 118 -> 133 (+15). 101-246 tracked count 23 -> 38 (+15).
**Batch 3 repair summary:** 15 versions (139-153) now tracked in remote schema_migrations. Remote count 133 -> 148 (+15). 101-246 tracked count 38 -> 53 (+15).
**Batch 4 repair summary:** 15 versions (154-171) now tracked in remote schema_migrations. Remote count 148 -> 163 (+15). 101-246 tracked count 53 -> 68 (+15). 60 total completed migration-history repairs.
**Batch 5 repair summary:** 15 versions (172-190) now tracked in remote schema_migrations. Remote count 164 -> 179 (+15). 101-246 tracked count 68 -> 83 (+15). 75 total completed migration-history repairs. Verification evidence: `docs/migrations/evidence/batch-05-production-verification.json` (V3 SHA: `8f093426b4688650d4e9da185f82d3d001592b9f3cc9b4b1ed2bdc8553962930`). Repair evidence: `docs/migrations/evidence/batch-05-repair.json` (SHA: `703cd382c603618111025f7403fa4de075ed9736b9f0deecfca017c013c0bafc`). No migration SQL executed. History-only operation.
**Batch 6 repair summary:** 15 versions (191-207) now tracked in remote schema_migrations. Remote count 179 -> 194 (+15). 101-246 tracked count 83 -> 98 (+15). 90 total completed migration-history repairs. Verification evidence: `docs/migrations/evidence/batch-06-production-verification.json` (SHA: `0fc3ff1f5f56644c0570a6f6ff30f7961a873dae29aab02abe7fa83cd3c60cf6`). Repair evidence: `docs/migrations/evidence/batch-06-repair.json` (SHA: `e38ca82b69f8112c6b312ca5b966c3cecc2e5f28f7a621003ce378241de25d16`). No migration SQL executed. History-only operation.
**Batch 7 repair summary:** 15 versions (208-225) now tracked in remote schema_migrations. Remote count 194 -> 209 (+15). 101-246 tracked count 98 -> 113 (+15). 105 total completed migration-history repairs. Verification evidence: `docs/migrations/evidence/batch-07-production-verification.json` (SHA: `ef3822deec7191c1a6b5fee69afd8c0c97fb588b6458cdc7aa86feeda5b66c00`). Repair evidence: `docs/migrations/evidence/batch-07-repair.json` (SHA: `d99a37ee09a8ebe6d80c7cc3cea2d858d60753b5b28783b1ac2a6a02196837ec`). No migration SQL executed. History-only operation.
**Batch 8 repair summary:** 15 versions (227-241) now tracked in remote schema_migrations. Remote count 209 -> 224 (+15). 101-246 tracked count 113 -> 128 (+15). 120 total completed migration-history repairs. Verification evidence: `docs/migrations/evidence/batch-08-production-verification.json` (V3 SHA: `f2d54c694f97858fb523247834587bcc3257f8715446ce5d2034086870913c95`). Repair evidence: `docs/migrations/evidence/batch-08-repair.json` (SHA: `fc5b5a9f8dce28507764c4bd7bf9a39adc29a1302784da47b3e67c017d84a9e7`). No migration SQL executed. History-only operation.
**Batch 9 repair summary:** 4 versions (242, 243, 245, 246) now tracked in remote schema_migrations. Remote count 224 -> 228 (+4). 101-246 tracked count 128 -> 132 (+4). 124 total completed migration-history repairs. Verification evidence: `docs/migrations/evidence/batch-09-production-verification.json` (V3 SHA: `ca531e1e6f23307d14948b89d854a985d6a56495539c072eb2ce3d17334a35c5`). Repair evidence: `docs/migrations/evidence/batch-09-repair.json` (SHA: `1bf9ad999576a73f2aa4e1f554f4a1806f5ec1e54270ffd9be4125fc048f1731`). No migration SQL executed. History-only operation.

**Next available version:** 526 (recheck main and open PR reservations before use)

## Storage security repair reservations — 2026-10-31

| Version | Name | Owner branch | State |
|---|---|---|---|
| 491 | private_document_storage | codex/storage-webhook-security | Reserved; local PostgreSQL tested; staging application pending |
| 492 | verification_public_upload_guard | codex/storage-webhook-security | Reserved; app-first; local PostgreSQL tested; staging application pending |

## Reservation Process

Before creating a migration:

1. **Check current main:** `git fetch origin main && ls supabase/migrations/ | tail -5`
2. **Check open PRs:** Search for migrations in open PRs that may claim the next version
3. **Check this registry:** Verify no reservation exists for the version you plan to use
4. **Reserve:** Add your reservation to this section before pushing

### Active Reservations

M494 `business_status_step_up` reserved by Codex on `codex/admin-merchant-save-truth` (2026-10-31), source only, not applied. M493 belongs to PR #797.

| Version | Description | Branch | Reserved by | Date |
|---------|-------------|--------|-------------|------|
| 292 | atomic_payout_execution | fix/fin-002-atomic-payout | claude | 2026-07-26 |
| 426 | staging_payment_setup_parity (#527) | claude/project-thread-irtaf1 | claude | 2026-10-03 |
| 427 | paystack_saved_card_persistence (#530) | fix/530-paystack-saved-card-ingestion | Codex | 2026-10-03 |
| 436 | scheduling_price_authority (#604) | fix/602-scheduling-price-authority | #604 | 2026-10-09 |
| 437 | native_whatsapp_forms (#606) | feat/591-whatsapp-native-forms-phase2 | #606 | 2026-10-09 |
| 438 | business_app_coexistence (#607) | feat/592-business-app-coexistence-phase2 | #607 | 2026-10-09 |
| 514 | party_seating_by_tag (#874, PR #877) | claude/party-seating-by-tag-4918b2 | claude | 2026-11-04 |
| 515 | profile_consent_preferences (#878 Bug 2) | claude/profile-consent-515 | claude | 2026-11-04 |
| 516 | seating_resource_gallery (#892) | claude/seating-section-photos | claude | 2026-11-05 |
| 517 | form_sends (#591 scheduled form sends) | claude/forms-send-m517 | claude | 2026-11-05 |
| 518 | scheduling_price_authority_core (#602, PR #806) | codex/604-scheduling-price-authority-core | claude | 2026-11-05 |
| 521 | payout_covered_range (#796, Owner decision 2026-11-05 Option A) | claude/m521-payout-covered-range | claude | 2026-11-05 |
| 522 | property_stay_no_overlap (#922, from #921 item 3; PR #924) | claude/m522-property-stay-no-overlap | claude | 2026-11-05 |

### Stranded Reservations (PR #21)

While PR #21 (`fix/combined-18-19-20`) remains open, versions 249-291 are reserved by that branch. These cannot be reused until PR #21 is closed or the migrations are explicitly released.

| Range | Status | Reason |
|-------|--------|--------|
| 244-248 | **Direct collision** with main | Main already applied these versions with different content |
| 249-291 | **Stranded / reserved** by open PR #21 | Branch occupies these versions; must not be reused while PR is open |

### Reservation Format

```
| Version | Description | Branch | Reserved By | Date |
|---------|-------------|--------|-------------|------|
| 292 | example_migration | fix/example | claude | 2026-07-25 |
```

## Rules

1. **Never reuse a version** from a previously applied migration
2. **Never reuse a version** from an open PR's migration (treat as reserved until the PR is closed)
3. **Never modify** a migration that has been applied to production
4. **One migration concern per PR** — do not bundle unrelated schema changes
5. **Record production application** — after applying a migration, update `engineering-status.json`

## Stranded Migrations

PR #21 (`fix/combined-18-19-20`) contains migrations across versions 244-291:

- **244-248:** Direct collision with main — main has different migrations at these versions. PR #21's versions for 244-248 are obsolete.
- **249-291:** New migrations that do not exist on main. These are stranded — the work may be valid but the versions are occupied by an open PR.

If any PR #21 migration work is extracted into a new PR, it must be renumbered starting from 292 (or whatever the next available version is at extraction time).

**Do not apply stranded migrations without renumbering and independent review.**

## Rollback Policy

- Migrations are forward-only in production
- If a migration causes issues, create a new forward-fix migration
- Never `DROP` or `ALTER` a production migration file retroactively
- Document forward-recovery procedures in the PR description before applying
- **Never restore a rollback that recreates a policy confirmed to expose credentials or sensitive data**
- For security migrations: rollback plan must retain restrictive DB changes; only application code may be rolled back

## Bulk Repair Prohibition

Per Issue #53 preflight findings:
- Migrations 101–246 must **NOT** be bulk-repaired via `supabase migration repair`
- Migration 115 fully satisfied and individually recorded (completed by Migration 297, PR #63)
- Migration 119 fully satisfied and individually recorded (completed by Migration 294)
- Migration 199 is production-verified (PR #58)
- Migration 200 is production-verified (2026-07-27)
- Migration 244 is production-verified (2026-07-27)
- Migrations 176, 181, 182 individually verified and recorded (2026-07-28)
- Any repair must follow the controlled repair runbook (`docs/migrations/101-246-repair-runbook.md`)

## Remaining Untracked Migrations (101-246)

Of the 146 migrations in the 101-246 range:
- **132 aligned/tracked:** Batches 1-9 repaired (124 versions) + 8 individually tracked (115, 119, 176, 181, 182, 199, 200, 244)
- **0 verified and pending repair:** all actionable repairs complete
- **0 remaining candidates pending verification:** all actionable candidates verified
- **12 not verifiable safely:** 101, 105, 107, 126, 160, 163, 164, 187, 216, 217, 222, 226
- **2 superseded:** 122 (by 233), 130 (by 233)

### Reservation — 2026-10-31

| Version | Description | Branch | Reserved By | Date |
|---------|-------------|--------|-------------|------|
| 493 | shared_conversation_binding | codex/ayo-routing-directory | Codex | 2026-10-31 |

Verified against main e62199d2124719f470306aa85aa8310960939ee6, all ten open PR file lists, and both environment migration histories. Not applied.

### Reservation — cumulative recurring cancellation

| Version | Description | Branch | Status |
|---------|-------------|--------|--------|
| 502 | Superseded by 512 (PR #813) | Old PR #813 number | Not available |
| 503 | recurring_cancellation_compatibility | codex/full-release-2026-11-02 | Reserved; not applied |

One cumulative cancellation concern; preserves authoritative recurring fee payment linkage. No historical migration replay or ledger repair.

### Reservation — additive Party slug foundation

| Version | Description | Branch | Status |
|---------|-------------|--------|--------|
| 504 | party_slug_foundation | codex/full-release-2026-11-02 | Reserved; not applied |

Nullable slug and uniqueness only; preserves historical rows and existing slug generators. No historical migration replay or backfill.

### Reservations — full-release compatibility

| Version | Description | Branch | Status |
|---------|-------------|--------|--------|
| 505 | owner_subscription_downgrade | codex/full-release-2026-11-02 | Reserved; not applied |
| 506 | full_release_additive_foundation | codex/full-release-2026-11-02 | Reserved; not applied |

M505 moves the existing owner-requested local downgrade into a service-authorized atomic operation. M506 prepares compatible form and account-service dependencies; complete M437/M446 permission contracts remain a later rollout phase. Neither installation authorizes business operations.

### Reservation — PR #813 pre-emission recovery

| Version | Description | Branch | Status |
|---------|-------------|--------|--------|
| 507 | merchant_notification_pre_emission_recovery | codex/merchant-notifications | Superseded by 513 (PR #813; was briefly 510) |

Checked current main and all 15 open PR migration file lists on 2026-11-02; no collision.

### Reservation — pricing lane B (trial from sign-up, fee never waived)

| Version | Description | Branch | Status |
|---------|-------------|--------|--------|
| 525 | feature_trial_clock_and_no_trial_fee_waiver | claude/m525-feature-trial-clock | Reserved; not applied |

Adds `businesses.feature_trial_ends_at` with server-only sign-up and update triggers, and rewrites only the `v_is_in_trial` assignment of the live recurring fee functions to `false`. Checked main, open PRs #939/#945/#957 and local worktrees on 2026-11-08; no collision.

### Reservation — transaction completion follow-ups

| Version | Description | Branch | Status |
|---------|-------------|--------|--------|
| 534 | transaction_followups | codex/transaction-followups | Reserved; not applied |

Checked main at `0a5b2d4798ca8d1c99aa45c7a291c0434f804483`, registry and both open PRs (#939/#945) on 2026-11-11; local merchant-tax drafts occupy 528–533, so 534 is reserved here. Adds service-only completion sequencing and scoped card-setup cancellation.

### Reservation — merchant tax Phase A (#980, PR #982)

| Version | Description | Branch | Status |
|---------|-------------|--------|--------|
| 528 | merchant_tax_foundation | codex/merchant-tax-phase-a | Reserved; not applied |
| 529 | merchant_tax_money_precision | codex/merchant-tax-phase-a | Reserved; not applied |
| 530 | merchant_tax_calculator | codex/merchant-tax-phase-a | Reserved; not applied |
| 531 | merchant_tax_purchase_authority | codex/merchant-tax-phase-a | Reserved; not applied |
| 532 | merchant_tax_payment_refund_authority | codex/merchant-tax-phase-a | Reserved; not applied |
| 533 | merchant_tax_invoices_quotes | codex/merchant-tax-phase-a | Reserved; not applied |

These numbers were held for the tax drafts before 534 was reserved (see the 534 note above), so they land after 534 on main by design. Release admission has no ordering check today, and the lock bootstrap (508) is below 528. They must be released before any release lock advances past 527. M529 widens money columns on `payments`, `orders`, `bookings` and `platform_fees` under exclusive locks, so it needs a deployment window. Checked main at `f15d56d9c` and the registry on 2026-11-11; no collision.

### Reservation — native form lifecycle (#591)

| Version | Name | Branch | Status |
|---|---|---|---|
| 535 | native_form_lifecycle | codex/native-forms-591 | Reserved; not applied |

Reserved 2026-11-11 after checking main through M534 and open issue reservations.
Core architecture agreement: issue #591 comment-6807100601. Server-only immutable
publication bindings and atomic native response persistence, registration association and exact-address email consent. Extension architecture agreed in independent Claude session (correction review); no hosted application authorized.

### Reservation — merchant internal seating holds

| Version | Description | Branch | Status |
|---------|-------------|--------|--------|
| 542 | seating_holds | codex/vip-seating-holds | Reserved; not applied |

Coordinator reserved 542 on 2026-11-14 after checking main through 541, open PRs 1021–1024 and local worktree migration filenames. Internal tenant-scoped VIP holds, resource-lock capacity checks and auditable release.

### Reservation — guided Custom Flow templates (#1013)

| Version | Name | Branch | Status |
|---|---|---|---|
| 543 | custom_flow_guided_setup | codex/1013-guided-templates | Reserved; design checkpoint pending; not applied |

Coordinator reserved 543 on 2026-11-14 for atomic template initialization and
table-edit concurrency. Remote main `6fb9d5c73ebc309286f1293fb3045a46f6a8cd90`
contains migrations through 541; open PR #1027 owns 542. Open PRs #1021–#1024
and #1026 add no migration. This lane builds on unmerged Phase 2 PR #1024
at `de871238ba7b46e09881be82a130bcffa943ce6c`. Reservation grants no hosted
schema application or deployment authority. Recheck collisions before SQL creation.

### Reservation — Waaiio fee rounds to the cent in the database

| Version | Name | Branch | Status |
|---|---|---|---|
| 550 | fee_round_to_cent | claude/fee-round-to-cent-db | Reserved; not applied |

Reserved 2026-11-18 after checking main through M548, open PR #1125 (M549) and local worktree and remote branch migration filenames. Owner decision 2026-11-18 (round the fee to the cent/kobo). Rewrites only the whole-unit fee statement in `bind_merchant_tax_fee_980`, `finalize_stripe_recurring_charge` and `finalize_refund_accounting_modern`, keeping schema, SECURITY DEFINER, search_path, owner and ACL. Applying it to staging or production needs separate Owner approval.

### Reservation — SMS as a real channel (#1131)

| Version | Name | Branch | Status |
|---|---|---|---|
| 551 | sms_channel | claude/sms-channel-0281f8 | Reserved; not applied |

Reserved 2026-11-18 after checking main through M550, the open PRs and the local worktree migration filenames. Owner decisions 2026-11-18 (#1131). Adds `message_send_attempts.units` (SMS pages 1–10) and the `sms_sends` table (RLS deny-all, service role S/I/U). It rewrites only the pricing statement in both `authorize_message_send` overloads: SMS costs ceil(sms_cost × 1.2) per page × units, for NG/GH only and same-country only, with no fallback rate. It allows the `sms_cost` key in `_save_messaging_config_impl`. Schema, SECURITY DEFINER, search_path, owner and ACL are kept (the M550 method). Applying it to staging or production needs separate Owner approval, and M551 must ship before the app.

### Reservation — secret confirmation code for property stays

| Version | Name | Branch | Status |
|---|---|---|---|
| 552 | stay_confirmation_code | claude/stays-resend-link-099bfd | Reserved; not applied |

Reserved 2026-11-18 after checking main through M550, open PR #1132 (M551) and local worktree and remote branch migration filenames. Follow-up to #1121 (Owner decision 2026-11-18, resend confirmation as a link). Adds `public.reservations.confirmation_code` (text NOT NULL, 32 random hex characters, format CHECK and UNIQUE) for the customer page `/stays/{code}`; no function, grant, RLS, policy or trigger change. Applying it to staging or production needs separate Owner approval, and must happen before the app code that reads the column is deployed.

### Reservation — admin subscription money actions step-up

| Version | Name | Branch | Status |
|---|---|---|---|
| 553 | subscription_admin_action_step_up | claude/admin-subscription-actions-d9e81b | Reserved; not applied |

Reserved by the coordinator 2026-11-18 after checking main through M551 (SMS #1132, merged) and PR #1134 (M552 stays, since merged). Neither M551 nor M552 redefines the step-up CHECK; M548 is its last definition, so M553 carries every M548 value and must apply after M548 (any later migration that redefines the CHECK must include `subscription_admin_action`). Owner decisions 2026-11-18 (admin Stop Renewal, Extend Trial, recurring pause/resume/cancel/retry). Adds only `subscription_admin_action` to the cumulative `admin_step_up_authorizations_action_type_check` as last redefined by M548; no other object changes. Applying it to staging or production needs separate Owner approval.

### Reservation — Paystack plan expiry authority

| Version | Name | Branch | Status |
|---|---|---|---|
| 554 | paystack_plan_expiry_authority | claude/admin-subscription-actions-d9e81b | Reserved; not applied |

Reserved by the coordinator 2026-11-19 after checking main through M552 (M551 SMS and M552 stays merged) and local worktree migration filenames. User decision 2026-11-19 ("Add Paystack expiry", #1135 review B2). Re-creates `expire_subscription_with_authority` (M381, its only definition) with one added CASE line for `paystack`; signature, SECURITY DEFINER, `search_path = public, pg_temp` and service_role-only EXECUTE unchanged. Must apply after M381. Applying it to staging or production needs separate Owner approval and CTO sign-off.

### Reservation — menu item day availability (weekly menus)

| Version | Name | Branch | Status |
|---|---|---|---|
| 555 | product_day_availability | claude/weekly-menu-201146 | Reserved; not applied |

Reserved 2026-11-23 after checking main through M554, the open PRs (#1144, #1145: no migration) and local worktree migration filenames. Owner decision 2026-11-23 ("build it": standard items every day plus a weekly menu with different dishes per weekday). Adds `public.products.available_days` (smallint[] of ISO weekdays 1–7, NULL/empty = every day), `available_from` and `available_until` (date, NULL = no limit), with CHECKs `products_available_days_valid` (days within 1..7) and `products_available_dates_order` (from ≤ until). No function, grant, RLS, policy or trigger change; existing rows get NULL (every day). Applying it to staging or production needs separate Owner approval, and it must be applied before the app code that reads these columns is deployed.

### Reservation — weekly menu upload (weekly menus part 2)

| Version | Name | Branch | Status |
|---|---|---|---|
| 556 | weekly_menu_upload | claude/weekly-menu-upload | Reserved; not applied |

Reserved 2026-11-23 after checking main through M555 (#1146 merged), the open PRs (none with a migration) and local worktree migration filenames. Owner decisions 2026-11-23 (menu photo upload read by Ace: own daily read limit Free 1 / Pro 5 / Premium 10; review before save; every dish is a product; "2A" a new weekly menu hides the previous weekly-menu dishes, never deletes; everyday items untouched). Adds `public.products.weekly_menu_week` (date, a Monday; NULL = ordinary item) with CHECK `products_weekly_menu_week_monday` and partial index `idx_products_weekly_menu`; table `public.menu_photo_reads` (business_id, read_date, read_count; RLS on, no policy, no anon/authenticated grant); functions `public.consume_menu_photo_read(uuid, date, integer)` and `public.save_weekly_menu(uuid, date, jsonb)`, both SECURITY INVOKER with `search_path = ''` and EXECUTE for service_role only. No existing function, policy, trigger or grant changes. Must apply after M555. Applying it to staging or production needs separate Owner approval, and it must be applied before the app code that uses it is deployed.

### Reservation — table minimum spend and bottle packages

| Version | Name | Branch | Status |
|---|---|---|---|
| 557 | table_minimum_spend_packages | claude/table-packages-m557 | Reserved; not applied |

Reserved 2026-11-23 after checking main through M555, open PR #1147 (M556 weekly menu upload), the other open PRs (#1148, #1149: no migration) and local worktree migration filenames. Owner decision 2026-11-23 ("go": minimum spend and bottle packages for club VIP tables). Adds `public.seating_resources.minimum_spend` (integer, NULL = none, CHECK 1..999999999), `payment_mode` (text NOT NULL DEFAULT 'deposit', CHECK 'deposit'/'full', and 'full' only with a minimum spend or a package) and `packages` (jsonb NOT NULL DEFAULT '[]', at most 9 `{id, name, includes, price}` entries, checked by the trigger `private.seating_packages_valid`, SECURITY INVOKER, no API-role EXECUTE). Re-creates `public.book_table_atomic` (last defined by M542) with four optional parameters (`p_package_id`, `p_expected_payable`, `p_expected_minimum_spend`, `p_expected_package_price`): the old 18-argument signature is dropped, SECURITY INVOKER and no SET clause are kept, EXECUTE stays service_role only. It computes the amount to pay now from the locked table row and commits it for every caller that passes an expected amount or a package, refuses changed terms (`deposit_changed`) or an unknown package (`package_unavailable`), and stores the offer in `bookings.metadata.table_offer`. No RLS, policy or grant change on `seating_resources`; existing rows keep NULL / 'deposit' / '[]' and book exactly as before. Must apply after M542 and before the app code that reads these columns; applying it to staging or production needs separate Owner approval.

### Reservation — customer email blocks

| Version | Name | Branch | Status |
|---|---|---|---|
| 559 | customer_email_blocks | claude/customer-block-email-web-7afd0d | Reserved; not applied |

Reserved by the coordinator 2026-11-27 after checking main through M558 and the open PRs (#1167: no migration). #1166 r7, Owner approval 2026-11-27 (extend customer blocking to email and website checkout). Adds `public.customer_email_blocks` (RLS deny-all, service_role only, lower-cased unique email, optional canonical phone without a foreign key), `public.bookings.email_verified_at` (timestamptz NULL) guarded by trigger `bookings_email_verified_at_guard` → `private.bookings_email_verified_at_guard()` (SECURITY INVOKER, `search_path = ''`, no API-role EXECUTE; only service_role may set or change the value), and `public.svc_set_customer_block(uuid, text, text, text[], text[], text, text)` (SECURITY INVOKER, `search_path = public, pg_temp`, EXECUTE for service_role only). `svc_set_customer_suspension` (M547) and the step-up CHECK (M553) are unchanged. Must apply after M547, and before the app code of #1166 slices 2–4 is deployed. Applying it to staging or production needs separate Owner approval.

| Version | Name | Branch | Status |
|---|---|---|---|
| 560 | admin_step_up_signin_actions | claude/signin-protection-two-step | Reserved; not applied |

Reserved by the coordinator 2026-11-28 (CTO decision D1 for #1175 slice 5) after checking main through M559. None of M554–M559 redefines the step-up CHECK; M553 is its last definition, so M560 carries every M553 value and must apply after M553 (any later migration that redefines the CHECK must include the three new values). #1175 r9, Owner approval 2026-11-27 (stronger sign-in protection: admin clears a sign-in pause, admin removes a lost authenticator, two-step rollout job). Adds only `signin_pause_clear`, `mfa_factor_remove` and `two_step_rollout` to the cumulative `admin_step_up_authorizations_action_type_check`; no table, column, function, grant, RLS policy or trigger changes. Applying it to staging or production needs separate Owner approval, and it must be applied before the app code that uses these actions is deployed.

| Version | Name | Branch | Status |
|---|---|---|---|
| 561 | business_phone_changed_at | claude/signin-protection-two-step-5b | Reserved; not applied |

Reserved by the coordinator 2026-11-28 (CTO decision on #1175 slice 5b item 2, option A) after checking main through M560. Adds `businesses.phone_changed_at` (timestamptz, NULL = not known) and a plain SECURITY INVOKER BEFORE UPDATE OF phone trigger, `trg_stamp_business_phone_changed_at`, which stamps it only when the phone really changes (never on INSERT). Restates `guard_server_managed_columns` (last defined in M508, body unchanged) with `phone_changed_at` added, so no client can set it. The stamp trigger fires after the guard by name order. No grant, policy or RLS change. Any later migration that redefines `guard_server_managed_columns` must keep `phone_changed_at`. Applying it to staging or production needs separate Owner approval, before any deploy of #1188 or slice 5b.

### Reservation — paid WhatsApp merchant alerts

| Version | Name | Branch | Status |
|---|---|---|---|
| 562 | merchant_alert_agreements | claude/merchant-alerts-1193-s1 | Reserved; not applied |

Reserved 2026-11-29 after checking main through M561 (39f1c437b), every remote branch (no 562–569 file) and the open PR #1194 (no migration). #1193 r5, Owner approval 2026-11-29 (paid WhatsApp merchant alerts, slice 1). Adds `public.merchant_alert_agreements` (server-recorded tick: business, number, own/other, user, notice version, exact price and currency, gate state; RLS on, owner SELECT only, writes service_role only), `merchant_notification_recipients.is_owner` (one active owner recipient per business), `merchant_notification_deliveries.alert_kind` / `event_key` with a unique (recipient, channel, event_key) index for one alert per business event, a SECURITY INVOKER BEFORE INSERT classifier trigger (skips routine renewal payments; ticket sales go under Payments), SECURITY DEFINER triggers `private.capture_subscription_signup_alert()` on `customer_subscriptions` and `private.capture_ticket_sale_payments_box()` on `bookings` (search_path '', no API-role EXECUTE, writes never fail), and nine `public.svc_*` SECURITY INVOKER functions (`search_path = public, pg_temp`, EXECUTE service_role only): price, record agreement, alerts off, box and switch maps, enqueue, claim, paid-alert fence (agreement, live price ≤ agreed, bot-number refusal, business switch, recipient box; no monthly cap or allowance) and pre-emission recovery. Widens two deliveries CHECKs (`event` + 'owner_only', `source_table` + 'alert_events'). No M511–M513 function, no payment, fee, refund, settlement or `authorize_message_send` change. Must apply before the app code that calls the new functions; applying it to staging or production needs separate Owner approval.

### Reservation — WhatsApp alerts switch-off for everyone

| Version | Name | Branch | Status |
|---|---|---|---|
| 563 | merchant_alerts_pause_all | claude/merchant-alerts-1193-s2 | Reserved; not applied |

Reserved 2026-11-29 after checking main through M562 (ff684cc81 / 61259baa7), every remote branch (no 563–569 file) and open PRs (none). #1193 Q18 = A (Owner 2026-11-29, "Stop everyone's"): adds `public.merchant_alert_settings` (business_id PK, paused_at; RLS on, owner SELECT only, writes service_role only) and re-states, with every attribute (SECURITY INVOKER, `search_path = public, pg_temp`, EXECUTE service_role only; DB-002), `svc_merchant_alerts_off` (now pauses every WhatsApp number of the business; nothing revoked), `svc_record_merchant_alert_agreement` (the owner's own tick clears the pause) and `svc_fence_merchant_alert` (paused → suppressed `alerts_off`). No SECURITY DEFINER, no payment, fee, refund, settlement or `authorize_message_send` change. Must apply after M562 and before the slice 2 app code; applying it to staging or production needs separate Owner approval.

### Reservation — own-number message payer

| Version | Name | Branch | Status |
|---|---|---|---|
| 564 | message_attempt_payer | claude/own-number-s1 | Reserved; not applied |

Reserved 2026-11-30 after checking main through M563 (64618e692), every local and remote branch and worktree (no 564–579 file) and the open PR #1211 (no migration). Own-number plan r5 section 5, slice S1 (M1 payer), Owner approval 2026-11-30. Adds `message_send_attempts.payer` (text NULL = Waaiio pays; `'merchant'` = the shop's own Meta account pays, with a CHECK that such a row stays `pending_authorization`, so it can never be reserved or charged), `private.message_attempt_payer_guard()` (SECURITY INVOKER, `search_path = ''`, no API-role EXECUTE) on two BEFORE INSERT / BEFORE UPDATE triggers (payer NULL at insert; set only by the owner of `check_or_authorize_send`; payer, `channel_id` and `phone_number_id` frozen once set), and restates `check_or_authorize_send` (last defined in M371; SECURITY DEFINER, `search_path = ''`, service_role only) with one added block: own-number sends are not charged, a dedicated-row mismatch is denied, everything else runs the M371 statements. No GRANT, REVOKE, RLS or policy change on the table; `authorize_message_send`, settlement, pricing, payments and payouts unchanged. No other migration is required first; it must be applied before the own-number connect opens. Rollback: `docs/ops/564-message-attempt-payer-rollback.sql`. Applying it to staging or production needs separate Owner approval, staging first, straight after its merge (an unapplied merged migration stops every release). The next own-number migrations (M2, M3 of r5) are not reserved.

### Reservation — own-number objects

| Version | Name | Branch | Status |
|---|---|---|---|
| 565 | own_number_objects | claude/own-number-s1b | Reserved; not applied |

Reserved 2026-11-30 after checking main through M564 (7d414b285) and every local and remote branch and worktree (no 565–579 file), and open PRs (no other migration). Own-number plan r5 sections 3, 6.1, 10 and 12, slice S1b (M2 objects), Owner approval 2026-11-30. Adds eight tables (`own_number_connect_mode`, `_attempts`, `_retirements`, `_audit`, `_health`, `_notice_proofs`, `_notice_addresses`, `_counters`; RLS on, no policy, all rights revoked from PUBLIC, anon, authenticated and service_role, then only: service_role SELECT on mode, attempts and notice addresses, SELECT/INSERT/UPDATE on health), eight `public.own_number_*` functions (SECURITY DEFINER, `search_path = ''`, EXECUTE service_role only: precheck, start_attempt, connect, refresh, take, notice_prove, notice_sync, notice_old_told) and five `private.own_number_*` functions (SECURITY INVOKER, `search_path = ''`, no app-role EXECUTE; `own_number_set_mode` is for the database owner). The mode starts `off` and nothing calls the functions yet. `promote_channel_candidate` is called, never restated (its body differs between production and staging); no change to `whatsapp_channels`, `whatsapp_channel_candidates`, `businesses`, HOLD_FLAGS, payments or charging; no M430 or M496 dependency. Not included, for later migrations: step-ups, factor-seen, overrides (S7b), retire, leave, change and way-out functions (S7), alert keys and reply dedup tables, `get_shared_conversation` (M3). The catalog delta was generated on PostgreSQL 16 and converted (MAINTAIN on owner table rights); the same conversion reproduced all 57 committed deltas byte for byte; the PostgreSQL 17 CI oracle is the authority. Owner decisions 2026-11-30: a notice address counts only after the owner proved it to Waaiio by a code or link sent to exactly that email; nothing is filled from existing accounts; without one the owner cannot connect (`notice_email_required`); refresh does not ask for one; no wait after a first address. `one_shop` needs that owner's address. At apply, foreign keys briefly take SHARE ROW EXCLUSIVE on `auth.users` and `whatsapp_channel_candidates`: apply at a quiet time. Rollback: `docs/ops/565-own-number-objects-rollback.sql` (refuses once used). Applying it to staging or production needs separate Owner approval, staging first, straight after its merge. M3 of r5 is not reserved.

### Reservation — recurring record service-role writes

| Version | Name | Branch | Status |
|---|---|---|---|
| 566 | recurring_record_service_role_writes | claude/recurring-record-access | Reserved; not applied |

Reserved 2026-12-01 after checking main through M565 (1248ee2ec), every local and remote branch and worktree (no other 566–579 file) and open PRs (#1216, no migration). Owner approval 2026-12-01. Same shape as M558: limits writes on `public.customer_subscriptions` to the service role; reads, rows, columns, functions and triggers unchanged. Depends on M017. Forward-only; can be applied before or after the app.

### Reservation — chats after a shop connects its own number

| Version | Name | Branch | Status |
|---|---|---|---|
| 567 | shared_conversation_after_connect | claude/own-number-s2b | Reserved; not applied |

Reserved by the coordinator 2026-11-30 (566 belongs to #1218). Own-number plan r5 section 4 item 1, slice S2b (M3 without the admin action list, which comes with S7b), Owner approval 2026-11-30. Restates only `public.get_shared_conversation(text, uuid)` (last defined in M493; SECURITY DEFINER, `search_path = public`, plpgsql, volatile; owner and grants unchanged, EXECUTE service_role only; DB-002 checked in the file and against both release locks): the bound session of a shop that connected its own number is also returned when it started on that same shared number before the shop's latest `own_number_audit` 'connect' row, for at most 24 hours after that row; and the answer gains `moved`. `select_shared_conversation` is not changed, so no new chat can be bound. No table, column, policy, grant, payment or charging change. Must apply after M565 (the file refuses without it) and before the S2b app code is deployed; the current app works unchanged with it. Rollback: `docs/ops/567-shared-conversation-after-connect-rollback.sql`. Applying it to staging or production needs separate Owner approval, staging first, straight after its merge.

### Reservation — emailed code before an own number is connected again, changed or left

| Version | Name | Branch | Status |
|---|---|---|---|
| 568 | own_number_step_up | claude/own-number-s7b | Reserved; not applied |

Reserved by the coordinator 2026-12-01; checked again 2026-12-02 against main through M567 (7d22c26f1), every remote branch (no other 568 or 569 file) and open PRs (#1238 uses 570). Own-number plan r5 with Owner amendment 1 (2026-12-01), slice S7b. Adds `public.own_number_step_ups` (RLS on, no policy, no right for any app role, service_role included), two private helpers with no app role (`private.own_number_step_up_state`, `private.own_number_step_up_consume`) and three SECURITY DEFINER functions with `search_path = ''` and EXECUTE for service_role only (`public.own_number_step_up_start`, `_sent`, `_confirm`). Nothing existing is changed; nothing calls `consume` until slice S7. No payment, fee, payout or charging change. Must apply after M565. Rollback: `docs/ops/568-own-number-step-up-rollback.sql`, before the M565 one. Applying it to staging or production needs separate Owner approval, staging first.
### Reservation — proof by a message before an own number is changed

| Version | Name | Branch | Status |
|---|---|---|---|
| 569 | number_change_proof | claude/own-number-s8 | Reserved; not applied |

Reserved by the coordinator 2026-12-01; checked again 2026-12-02 against main through M568 (f0fbcfc78, #1242), every remote branch (no other 569 file) and open PRs (#1238 uses 570). Own-number plan r5 section 6.3 with Owner amendment 1 points 30-32, slice S8. Adds `private.number_change_open` (no app role) and three SECURITY DEFINER functions with `search_path = ''` and EXECUTE for service_role only (`public.number_change_message_seen`, `public.number_change_ready`, `public.number_change_returns`). No table, column, policy or grant is changed, and no existing function; the only write is `own_number_attempts.inbound_seen_at` (M565). Does not need M568. Must apply after M565. Rollback: `docs/ops/569-number-change-proof-rollback.sql`, before the M565 one. Applying it to staging or production needs separate Owner approval, staging first.

### Reservation — refund settlement line

| Version | Name | Branch | Status |
|---|---|---|---|
| 570 | refund_settlement_line | claude/refund-fix-pr2a | Reserved; not applied |

Reserved by the coordinator 2026-12-02 (568 and 569 belong to the own-number lane; 571 to 573 are held for the next three refund-fix migrations). Checked against main through M567 (d657efb22), every local and remote branch and every local worktree (no 570–573 file). Owner approval of the refund fix plan 2026-12-01. Restates `accounting_private.finalize_refund_accounting_modern(uuid)` (source pinned to the M550 body by sha256 and definition md5; SECURITY DEFINER, `search_path = ''`, owner and grants checked unchanged): every refund of Waaiio-held money writes one `payout_adjustments` line keyed by the new `refund_id` column (unique, references `refunds`); no paid-period match; the Waaiio fee reduction is rounded once over the total refunded. Replaces the `tax_adjustment_source_980` check with "exactly one of `payout_id`, `tax_refund_id`, `refund_id`" (added NOT VALID, counted, then validated); adds `refund_adjustment_unlinked_570` and trigger `private.guard_refund_line()` (SECURITY DEFINER, `search_path = pg_catalog`, no EXECUTE grant). Grants: service_role keeps SELECT and UPDATE (applied_to_payout_id) on `payout_adjustments`, loses INSERT on `business_payouts`. `force_settle_executed_transfer` (staging only) is not touched: its line is refused by the one-source check; revoking its grant is left to a later migration, because a catalog delta entry for an object production lacks would block production releases. Refuses (counts only) when a fully refunded held payment carries an older-style line and no refund line, or a succeeded held refund has no line. Re-runnable. The catalog delta was generated on PostgreSQL 16 and converted (MAINTAIN on owner table rights; the same conversion reproduces committed deltas byte for byte); the PostgreSQL 17 CI oracle is the authority. Payouts must stay switched off from this apply until the app creates payouts through database functions. Forward-only. Applying it to staging or production needs separate Owner approval and the pre-apply counts, staging first, the same day as the merge.

### Reservation — payout figures and lock order

| Version | Name | Branch | Status |
|---|---|---|---|
| 571 | payout_figures_and_lock_order | claude/refund-fix-pr2b | Reserved; not applied |

Reserved by the coordinator 2026-12-02 for the second refund-fix migration; checked against main through M570 (11653563d), every local and remote branch (no 571–573 file). Owner approval of the refund fix plan 2026-12-01. Adds `private.payout_figures(uuid,text,uuid)` (owed now, owed at week end, payable for a payout; Waaiio-held decided by each sale's own fee row; refuses rather than guesses), the stop at sending inside `public.claim_refund_dispatch(uuid,uuid)` (stopped payouts become `rejected` with the new `business_payouts.stopped_by_refund_id`, one `admin_audit_logs` row each), and one lock order: `accounting_private.accounting_business_lock` first in `claim_refund_dispatch`, `claim_payout_for_transfer`, `confirm_manual_settlement` (each restated with its source pinned by sha256 and definition md5; kind, security, `search_path`, owner and grants checked unchanged), the 2-argument reject (body moved to `private.reject_payout`, the public function stays an invoker wrapper) the three claim-token marks `mark_payout_provider_submitted`, `mark_payout_transfer_failed`, `mark_payout_review_required` (restated, source pinned, attributes unchanged) and new `private` writers for manual approve, release from hold and the Paystack and Stripe transfer status changes, each behind a `public.svc_*` invoker wrapper (M481 schema usage, M518 private-definer pattern; EXECUTE for `service_role` only). New column `business_payouts.hold_reason`; `service_role` keeps UPDATE on the earlier payout columns only, so a later migration that adds a payout column the app must write needs its own `GRANT UPDATE (column)`. No data changed. `finalize_refund_execution` and force-settle are not touched.

### Reservation — reseller payout cents

| Version | Name | Branch | Status |
|---|---|---|---|
| 575 | reseller_payout_cents | claude/reseller-amount-display-10489f | Reserved; not applied |

Reserved by the coordinator 2026-12-02 (568 S7b, 569 S8, 570–573 refund fix, 574 security alerts PR4), after checking main through f0fbcfc78, every local and remote branch and worktree (no 574–579 file). PR #1244 (#1108 follow-up), coordinator decision A 2026-12-02. Same change as M529 made for `platform_fees`: `public.reseller_payouts` `gross_commission`, `holdback`, `deductions`, `net_amount` go from INTEGER (M207) to `numeric(20,2)`, keeping NOT NULL and DEFAULT 0, so a payout whose commission total has cents can be stored. Values, other columns, constraints (UNIQUE period and the M311 exclusion), RLS, grants, triggers and functions are unchanged; `mark_reseller_payout_paid` (M311) already uses numeric and is not replaced (DB-001/002/006 not touched). Rewrites the table under ACCESS EXCLUSIVE at apply (staging: 0 rows). Ends with a self-check. Forward-only; can be applied before or after the app. Catalog delta written from the M529 column shape and checked by the PostgreSQL 17 CI oracle. One payout per currency and a per-currency mark-paid check are a later migration. Applying it to staging or production needs separate Owner approval after merge.

### Reservation — payout creation, outside refunds and step-up actions

| Version | Name | Branch | Status |
|---|---|---|---|
| 572 | payout_create_and_outside_refunds | claude/refund-fix-pr3a | Reserved; not applied |

Reserved by the coordinator 2026-12-02 for the third refund-fix migration; checked against main through M571 (3bbe8fa9e), every local and remote branch (no 572–574 file). Owner approval of the refund fix plan 2026-12-01. Restates `private.payout_figures` (M571 body pinned; reported outside refunds held back), `private.stop_payout` and `private.stop_payouts_for_refund` (M571 bodies pinned; one stop pass for refunds and outside events) and `public.reserve_merchant_tax_refund_980` (M532 body pinned; `declined` counts like `failed`), each with kind, security, `search_path`, owner and grants checked unchanged. Adds `private.create_payout` (payable under the shop lock, refuses a changed figure; held first payout under the sum, held after a payout that did not go through, held for split shops), record sent / cancel unsent for approved bank payouts that confirm refuses, the table `outside_refund_events` (RLS on, no policy, SELECT only for `service_role`) with report, re-match, record, close, a match trigger on `refunds` and the owner-run `private.resolve_taxed_outside_refund` (no app-role EXECUTE). New payout columns `stopped_by_outside_event_id`, `one_sum`, `decision_step_up_id` (no app-role write). Refund statuses `awaiting_approval` and `declined`; `idx_refunds_active_execution` includes `awaiting_approval`; one provider refund id per gateway (unique index; the migration refuses existing duplicates with a count). Step-up action list gains eight actions; decision functions consume their step-up inside the function (M496 pattern, `pg_catalog.sha256`). App-reachable bodies follow M481/M518 (EXECUTE for `service_role` only, `public.svc_*` invoker wrappers). No data changed.

### Reservation — refund approval, withheld payouts and debt write-offs

| Version | Name | Branch | Status |
|---|---|---|---|
| 573 | refund_approval_withheld_write_offs | claude/refund-fix-pr3b | Reserved; not applied |

Reserved by the coordinator 2026-12-02 for the fourth refund-fix migration; checked against main through M572 (526c5ea27), every local and remote branch (no 573 or 574 file; 575 is the reseller cents migration). Owner approval of the refund fix plan 2026-12-01. Restates `private.payout_figures` (M572 body pinned; refunds waiting for approval and approved refunds not yet sent held back, withheld payouts left out, new `debt_view`) and `private.create_payout` (M572 body pinned; money released from withholding marks the next payout held, a withheld rejection alone does not), each with kind, security, `search_path`, owner and grants checked unchanged. Adds `public.claim_refund_dispatch(uuid,uuid,boolean)` (invoker wrapper, no default; the gate, dormant until the app calls it; the 2-argument claim unchanged), approve and decline of waiting refunds, reject with a choice and release of withheld money, debt write-offs (`debt_write_offs`, `payout_adjustments.write_off_id` as a fourth line source with its own line guard), `platform_owner_approvers` and `payout_email_marks` (RLS on, no policy, SELECT only for `service_role`). New refund columns `approved_at`, `approved_by`, `decision_step_up_id` and payout columns `withheld_at`, `withheld_by`, `released_at`, `released_by` (no app-role write; `service_role` keeps INSERT and UPDATE on the earlier refund columns only). Decision functions consume their step-up inside the function (M572 pattern). The one-source check on lines is replaced by a four-source check (added NOT VALID, counted, then validated). No data changed.

### Reservation — payout creation with the caller's minimum

| Version | Name | Branch | Status |
|---|---|---|---|
| 579 | payout_create_minimum | claude/refund-fix-pr4 | Applied: staging 20261203022731, production 20261203022811 (exact file; merged in #1249, 5f6daf51a) |

Reserved by the coordinator 2026-12-02 for the refund fix PR 4 (576–578 are reserved for the late-payment work, 574 for security alerts PR4); checked against main through M573 (cf3586907), every remote branch and open PR (no 576–579 file). Restates `private.create_payout` (M573 body pinned: prosrc sha256 and functiondef md5) with an optional `minimum_amount` key: a payable amount under it is refused (`payout_create_refused: below_minimum`) and nothing is written. Signature, kind, security, `search_path`, owner and grants checked unchanged. No data changed.

| Version | Name | Branch | Status |
|---|---|---|---|
| 580 | refund_emails_and_preview | claude/refund-fix-pr6a | Applied: staging 2026-12-03 (20261203080422); production pending the Owner's release |

Reserved by the coordinator 2026-12-03 for the refund fix PR 6a (574 security alerts PR4, 576–578 late-payment work, 579 used); checked on 2026-12-03 against main through M579 (cb73ef2f8), every remote branch and open PR (no 580+ file). Adds service-role-only read functions behind `public.svc_*` invoker wrappers over `private` SECURITY DEFINER bodies (`search_path ''`): `refund_preview` (W1/W2/W3/N2 figures; the Waaiio fee already given back is read from the sale's settlement lines), `refund_debt_email` (W13 or N32 for one refund), `switch_on_email` (W13, N32 or N36 per shop and currency, counting only refunds with no W13/N32 mark) and the internal `fee_only_sales` and `refund_done_effect` (a finished refund's lines minus the kept amount it removed; no app-role EXECUTE). Restates `private.fee_only_allowance` (M573 body pinned: prosrc sha256 and functiondef md5) as the sum of `fee_only_sales`, so the refund gate and the emails read one source; attributes checked unchanged. `payout_email_marks` gains `payout_id` (FK `business_payouts`) and kinds `W10` (once per stopped payout), `debt_checked` (a refund checked with payouts on: never emailed by the switch-on run) and `switch_on_run` (one platform row, no shop or currency: the switch-on run happens once ever, claimed atomically and never retried); `business_id` and `currency` may be empty only for that platform row (target check); the kind and target checks are widened and `payout_email_marks_w10_580`, `payout_email_marks_checked_580` and `payout_email_marks_switch_on_run_580` are added; the three M573 unique indexes are kept. `refund_debt_email` and `switch_on_email` send nothing while the debt exists only because an approved bank payout is still waiting for its W16 answer (F62); `switch_on_email` counts only refunds created before the switch-on run's `claimed_at`. `private.claim_email_mark` and `public.svc_claim_email_mark` are restated with an optional `p_payout_id` (M573 body pinned; signature change: dropped and created again with the same attributes and grants). No data changed. Applying it to staging is the coordinator's step after merge; production waits for the Owner's release approval.

| 581 | refund_hourly_and_switch_on_hardening | claude/refund-fix-pr7a | Reserved; not applied |

Reserved by the coordinator 2026-12-03 for the refund fix PR 7a; checked on 2026-12-03 against main through M580 (035052eba), every remote branch and open PR (no 581+ file). `payout_email_marks` gains `payload jsonb` (an email's subject and text only, never the recipient: a check allows exactly the keys `subject` and `text`, both strings) and kinds `N14` (once per approved refund), `payouts_on` (one platform row, like `switch_on_run`: its `claimed_at` is the one switch-on time) and `debt_held` (one per refund and approved bank payout waiting for its W16 answer); the kind and target checks are widened and `payout_email_marks_n14_581`, `payout_email_marks_payouts_on_581` and `payout_email_marks_debt_held_581` are added; earlier indexes kept. Restates, with their M580 bodies pinned (prosrc sha256 and functiondef md5, marker skip on a re-run): `private.claim_email_mark` (the new kinds; `payouts_on` and `switch_on_run` are never retried; a retry returns the saved payload; `already_sent` and `in_progress` return `claimed_at`), `private.refund_debt_email` (`before_payouts_on` for a refund the provider accepted before the switch-on time; `not_held` with the shop and currency for a sale Waaiio does not hold; the W16 clause returns the waiting bank payouts as `held_by`) and `private.switch_on_email` (refunds accepted before the `payouts_on` time; returns the refunds it names). "Accepted" is the new `refunds.accepted_at`, stamped by the trigger `refund_accepted_at_581` (`private.refund_accepted_at_581()`, no app-role EXECUTE) the first time a refund reaches `success`, `provider_pending` or `provider_success_unfinalized`; older rows fall back to `finalized_at`, `dispatched_at`, `created_at` (no backfill; a row already accepted before M581 is stamped with that older time when its status next changes). The trigger function is SECURITY DEFINER with `search_path ''`, fires after `guard_merchant_tax_refund_980` (name order) and only ever sets a NULL `accepted_at`. New `refunds.checked_at` and `outside_refund_events.checked_at`, stamped by `private.mark_hourly_checked(uuid[], uuid[])` (unfinished refunds and deferred events only; at most 500 ids) behind `public.svc_mark_hourly_checked`, so the hourly job rotates through unresolved items; `refunds.debt_rechecked_at`, stamped by `private.mark_debt_rechecked(uuid[])` behind `public.svc_mark_debt_rechecked` (accepted refunds only), is the debt-email recheck's own rotation. No app role may write `accepted_at`, `checked_at` or `debt_rechecked_at` (column revokes, verified). `switch_on_email` also answers, for a shop whose figures are refused or which waits for a bank payout's W16 answer, how many unmarked accepted refunds of held sales from before the switch-on it has (`pending_refunds`). New `private.switch_on_candidates()` behind `public.svc_switch_on_candidates()` (service_role only, read only) lists the (shop, currency) pairs a switch-on email could still go to (split shops never), so the run reads those instead of every shop. The mark claim's `in_progress` answer also returns `attempts`. **Invariant:** M581 is applied before `ENABLE_PAYOUTS` is first switched on anywhere. New service-role-only `private.set_email_mark_payload` (unsent email marks only; subject at most 300, text at most 5,000 characters) and `private.reconcile_ambiguous_refund` (from `provider_ambiguous` only, and only with a provider refund id: success → `provider_success_unfinalized`, failure → `failed`), each behind a `public.svc_*` SECURITY INVOKER wrapper; attributes and grants checked unchanged for the restated functions. Data: where M580's switch-on run already started, one `payouts_on` row takes that run's start time (none otherwise). Applying it to staging is the coordinator's step after merge; production waits for the Owner's release approval.

### Reservation — step-up action for refund-request decisions

| Version | Name | Branch | Status |
|---|---|---|---|
| 588 | refund_request_decide_step_up | claude/refund-request-decide | Reserved; not applied |

Reserved by the coordinator 2026-12-05 (582–584 held by other lanes; 585–587 used); checked on 2026-12-05 against main through M587 (1861f860d), every remote branch and open PR (no 588 file). Adds `'refund_request_decide'` to `admin_step_up_authorizations_action_type_check`, re-declared as M572's full list plus the new action (M572 is the last earlier definition, checked across all migrations), with a verify block. No table, column, function, grant or RLS change. Real-PostgreSQL proof: `lib/__tests__/refund-request-decide-588.pg.test.ts`.

### Reservation — campaign donations from all payment paths

| Version | Name | Branch | Status |
|---|---|---|---|
| 589 | bank_transfer_campaign_donations | claude/record-donations-all-paths | Reserved; not applied |

Reserved by the coordinator 2026-12-06; checked on 2026-12-06 against main through M588 (98a5c5e7a), every remote branch and open PR (no 589 file). Re-declares `public.confirm_nonorder_transfer_atomic(uuid,uuid,uuid,boolean)` from its exact M532 definition (drift guard on the `pg_get_functiondef` md5). Two additions, everything else byte-identical. (1) Campaign transfers: the campaign must belong to the confirming business (`campaign_mismatch`), and a transfer whose `metadata.online_payment_reference` names a successful payment of the same business and campaign whose donation is the same donor's (`campaign_donations.donor_phone` = the transfer's `+customer_phone`) is set `cancelled` (`rejected_reason` `paid_online`) and refused (Owner 2026-12-06, "Close the transfer option"); a transfer with a receipt (`proof_protected`, `proof_submitted_at`, `proof_image_url` or `proof_text`) is never closed and stays confirmable (Owner 2026-12-06, "Same as bookings"). (2) A confirmed campaign transfer creates its `campaign_donations` row with `ensure_campaign_donation_intent_for_payment` (M400) and applies it once with `apply_campaign_donation` (M310) in the same transaction, whether or not fulfilment is approved (Owner 2026-12-06); any failure rolls the confirmation back. SECURITY DEFINER, `search_path=public` and EXECUTE for service_role only are unchanged and verified. The 0% bank-transfer fee row and the booking, reservation and invoice branches are unchanged. Catalog delta: `supabase/catalog-deltas/589_bank_transfer_campaign_donations.json` (one function modified). Real-PostgreSQL proof: `lib/__tests__/campaign-donations-589-db.test.ts`.

### Reservation — refund requests change only through the server routes

| Version | Name | Branch | Status |
|---|---|---|---|
| 590 | refund_requests_read_only_sessions | claude/refund-request-a1a2 | Reserved; not applied |

Reserved 2026-12-07 (coordinator GO for A1–A2); checked against main through M589 (567408858), every remote branch and open PR (no 590 file). On `public.refund_requests` only: replaces the M355 `refund_requests_admin_all` policy (FOR ALL) with `refund_requests_admin_select` (FOR SELECT USING `public.is_admin()`); `owners_view_refund_requests` is unchanged and verified. Grants the M585 way: revoke all from PUBLIC, anon and authenticated, then grant SELECT to authenticated (the admin Payments page reads with the signed-in admin's session; the owner read policy is kept); service_role unchanged and verified (the bot inserts; the decide and refund routes update). Row-level security stays on. No function, data or other table is touched; no SECURITY DEFINER change (DB-001/DB-002 not affected). Applies twice with the same result. Real-PostgreSQL proof: `lib/__tests__/refund-requests-read-only-590.pg.test.ts` (full replay, PostgreSQL 17).

### Reservation — a refund request follows the refund that pays it

| Version | Name | Branch | Status |
|---|---|---|---|
| 591 | refund_request_follow_refund | claude/refund-request-race | Reserved; not applied |

Reserved 2026-12-07 (coordinator GO for #1280, Owner D4 "Wait for Paystack to finish"). Checked against main through 5b91b8b23 (M590 last), every remote branch and open PR (#1279, #1280): no 591 file and no 591 reservation. Adds `refund_requests.refund_id` (uuid, FK `refunds(id)` ON DELETE SET NULL, partial index) and `private.refund_request_follow_refund_591()` (new; SECURITY DEFINER, `search_path=''`, no EXECUTE grants) with an AFTER UPDATE OF status trigger on `public.refunds`. A linked request still `processing` becomes `approved` when the refund reaches `success` or `merchant_settled`, and returns to `pending` (reviewer and link cleared) on `failed` or `declined`; every other status leaves it as it is. Each change writes one `admin_audit_logs` row (admin-only reads). The trigger never blocks or alters the refund write (EXCEPTION → WARNING naming the request and refund ids). `refunds` columns, grants and existing triggers are unchanged; `refund_requests` policies and grants are unchanged. Verify block; applies twice with the same result. Real-PostgreSQL proof: `lib/__tests__/refund-request-follow-591.pg.test.ts` (full replay, PostgreSQL 17).

### Reservation — admin Dashboard money sum

| Version | Name | Branch | Status |
|---|---|---|---|
| 592 | admin_platform_money | claude/admin-dashboard-2a1-server | Reserved; not applied |

Reserved 2026-12-07 (coordinator GO for admin Dashboard PR-2a-1, requirements r5 C1 (a)). Checked against main through bc853b1fa (M591 last), every remote branch and open PR: no 592 file and no 592 reservation. Adds two new read-only functions and nothing else: `private.admin_platform_money(timestamptz,timestamptz,text,text,integer)` (STABLE, SECURITY DEFINER, `search_path=''`, schema-qualified names, no dynamic SQL) and the `public.svc_admin_platform_money(...)` SECURITY INVOKER wrapper (`search_path` public, pg_temp; the M571 `svc_` pattern). EXECUTE on both: service_role only (revoked from PUBLIC, anon and authenticated). For a `[from, to)` window it returns per currency (the payment's own; invalid or missing = not recorded) Waaiio's fees (`waived = false`, `refunded_at IS NULL`), the recorded reseller share, plan payments (`subscription_payments` success, minor units) and customer payments (success, amount − refund_amount), optionally per day/week (Monday)/month bucket on a given time zone, and the top shops per currency; all in integer cents. No table, column, policy, table grant, trigger or data change; DB-001/DB-002/DB-006 not affected (DB-006 re-checked by the catalog test). Verify block; applies twice with the same result. Real-PostgreSQL proof: `lib/__tests__/admin-platform-money.pg.test.ts`, `admin-platform-money-catalog.pg.test.ts`, `admin-dashboard-summary-giving.pg.test.ts`, `admin-dashboard-owed.pg.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/592_admin_platform_money.json` (two functions added).

### Reservation — admin Finance money sum

| Version | Name | Branch | Status |
|---|---|---|---|
| 594 | admin_finance_money | claude/finance-currency | Reserved; not applied |

Reserved 2026-12-07 (coordinator item 2, SF-1/SF-2; Owner "I accept the recommendation": Q1 A, Q2 A, Q3 A). Number 593 is held by own-number S6a (`claude/own-number-s6a`, PR #1292); coordinator 2026-12-07: take the next free number. Checked against main through b335538c9 (M592 last), every remote branch and open PR (#1292, #1293): no 594 file and no 594 reservation. Adds two new read-only functions and nothing else: `private.admin_finance_money(timestamptz,timestamptz,text,uuid,text)` (STABLE, SECURITY DEFINER, `search_path=''`, schema-qualified names, no dynamic SQL) and the `public.svc_admin_finance_money(...)` SECURITY INVOKER wrapper (`search_path` public, pg_temp; the M571 `svc_` pattern). EXECUTE on both: service_role only (revoked from PUBLIC, anon and authenticated). For an optional `[from, to)` window, optionally one shop or the shops of one country, it returns per currency (the money's own; invalid or missing = not recorded, never the shop's country) the M592 figures by the same rules (fees `waived = false` and `refunded_at IS NULL`, reseller share, plans, customer payments), the fee split by direct transfer, provider fees, gross, refunds, payouts paid and outstanding (in the payout's own currency), and breakdowns by month (on a given time zone), payment status, payout status, gateway, shop category and shop country; all in integer cents. M592 is not changed. No table, column, policy, table grant, trigger or data change; DB-001/DB-002/DB-006 not affected (DB-006 re-checked by the catalog test). Verify block; applies twice with the same result. Real-PostgreSQL proof: `lib/__tests__/admin-finance-money-594.pg.test.ts` (includes parity with M592) and `admin-finance-money-catalog.pg.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/594_admin_finance_money.json` (two functions added).

### Reservation — own-number conversation count

| Version | Name | Branch | Status |
|---|---|---|---|
| 583 | own_number_conversation_count | claude/own-number-s4-part-c | Reserved; not applied |

Reserved by the coordinator 2026-12-03 for own-number S4 part C (contract C1). Re-checked 2026-12-07 against main through ebae3f29a (M592 last), every remote and local branch, every worktree folder and open PR (none open): no 583 file and no other 583 reservation. Adds `public.conversation_usage.own_number_conversation_count integer NOT NULL DEFAULT 0` and replaces `public.increment_message_usage(uuid,text,boolean)` with the same signature and `void` result: the M081 body plus one decision made by the database at counting time, for a new conversation only, from the shop's live row (the M564 rule): the shop's pointer (`assigned_channel_id`, else `whatsapp_channel_id`) names an active row of this shop, dedicated + `embedded_signup`, with a `phone_number_id`, its own non-blank key and no `own_number_retirements` record; then the own count rises with the total. Shared, `waaiio_hosted`, null method, keyless, another shop's, inactive and retired rows count as today. The rule lives in one function, `private.own_number_in_use(uuid)` (STABLE, `SECURITY DEFINER`, `search_path ''`), used by the counter and, through the `SECURITY INVOKER` wrapper `public.svc_own_number_in_use(uuid)` (`search_path public, pg_temp`, M571 svc_ pattern), by the limit check; both EXECUTE for service_role only. A drift guard (md5 of `pg_get_functiondef`, as M589) replaces only the known M081 + M193 definition or M583's own. DB-002: M193's `search_path` would be dropped by a replace, so `SECURITY DEFINER` and `SET search_path = ''` (schema-qualified names) are restated; M351's ACL (EXECUTE for service_role only) is restated and verified. No `digest()`/extension call (DB-001, DB-006 not affected). No RLS, policy, table-grant, money, fee, payout or charging change; `check_conversation_limit` is untouched. The app from before part C works unchanged against it. Release order: M583 before the app (the new app calls `svc_own_number_in_use` and reads the new column; without them it falls back to the old column and keeps every shop limited). Verify block; applies twice with the same result. Rollback: `docs/ops/583-own-number-conversation-count-rollback.sql`. Real-PostgreSQL proof: `lib/__tests__/own-number-conversation-count-583.pg.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/583_own_number_conversation_count.json`.

### Reservation — own-number receipt window of a left number

| Version | Name | Branch | Status |
|---|---|---|---|
| 593 | own_number_receipt_pass | claude/own-number-s6a | Reserved; not applied |

Reserved 2026-12-07 (coordinator GO for own-number S6a: M593 §1–2 only). Checked against main through 07dfd9f36 (M592 last), the 60 most recent remote branches and the open PR (#1291): no 593 file and no other 593 reservation. Adds two new read-only functions and nothing else: `private.own_number_pass(uuid, uuid)` (STABLE, `SECURITY DEFINER`, `search_path ''`, schema-qualified names) returning `'none'` (no `own_number_retirements` record for this channel and shop, or a null input), `'open'` (the record and the row are this shop's; the row is inactive, dedicated, `embedded_signup`, has the record's `phone_number_id` and its own non-blank key; `key_erased_at IS NULL`; `now() < usable_until`) or `'closed'` (anything else), and the `SECURITY INVOKER` wrapper `public.svc_own_number_pass(uuid, uuid)` (`search_path public, pg_temp`, M571 `svc_` pattern). EXECUTE on both: service_role only (revoked from PUBLIC, anon and authenticated); `own_number_retirements` stays unreadable to every app role. No table, column, policy, table grant, trigger, money or data change; DB-001/DB-002/DB-006 not affected (no extension call, no existing function replaced). Nothing calls it until the S6a app ships, and no retirement record exists until S7. Release order: M593 before the app (the app asks `svc_own_number_pass` only when a payment's own number is no longer active). Verify block; applies twice with the same result. Rollback: `docs/ops/593-own-number-receipt-pass-rollback.sql` (revert the app first). Real-PostgreSQL proof: `lib/__tests__/own-number-receipt-pass-593.pg.test.ts` and `lib/__tests__/own-number-s6a-pass-db.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/593_own_number_receipt_pass.json`.

### Reservation — own-number 7-day transfer hold

| Version | Name | Branch | Status |
|---|---|---|---|
| 595 | own_number_transfer_hold | claude/own-number-s6b | Reserved; not applied |

Reserved 2026-12-08 (coordinator GO for own-number S6b; Owner Card A "keep 7 days but add notes so business can tell when things will go away"). Checked against main through a55f8b8fd (M594 last), every remote branch, the registry and the open PRs (#1296, #1297: no migrations): no 595 file and no 595 reservation. Adds seven functions: `private.own_number_transfer_hold_until(uuid, timestamptz)` (STABLE; first `own_number_audit` `connect` or `own_number_retirements` row of the shop after the transfer was made, + 7 days, or NULL), `private.own_number_note_transfer_held(uuid, uuid, timestamptz)` (one `own_number_audit` row `own_number_transfer_held` per transfer; no EXECUTE grant to any role), `private.own_number_held_transfers(uuid, uuid[], uuid[])` (STABLE; pending transfers held now) and `private.own_number_expire_transfer(uuid)` (locks a non-order pending transfer, sets `expired` only when not held), all `SECURITY DEFINER`, `search_path ''`, schema-qualified; and three `SECURITY INVOKER` wrappers `public.svc_own_number_transfer_hold_until`, `public.svc_own_number_held_transfers`, `public.svc_own_number_expire_transfer` (`search_path public, pg_temp`, M571 `svc_` pattern). EXECUTE: service_role only. Restates `public.cancel_stale_order_atomic(uuid)` in place: the M479 body plus one variable and one check after proof protection and the successful-payment gate (before anything is voided) returning `{cancelled:false, reason:'own_number_hold', held_until}`; same signature, result, SECURITY DEFINER, `search_path = public` and ACL (DB-002); drift guard (md5 of `pg_get_functiondef`, as M589) replaces only the M479 definition or M595's own. Also restates `public.confirm_order_transfer_atomic(uuid, uuid, uuid, uuid, boolean)` in place (CTO option A, HIGH RISK: money function): the M532 body with one extra pass condition on the 24-hour `reservation_expired` gate, so a transfer held under the rule above can be confirmed until the hold ends (read on the server, never a caller parameter); `deadline_mismatch` and every other check byte-identical; same signature, owner, SECURITY DEFINER, `search_path = public`, no comment, EXECUTE service_role only; M532 drift guard; the rollback restores the M532 body. No table, column, index, policy or table grant change; amounts, fees, payouts and custody unchanged (a held confirm writes the in-time payment and fee); DB-001/DB-006 not affected. A shop with no own-number event gets exactly M479's answers. Release order: M595 before the app (the app calls `svc_own_number_expire_transfer` and `svc_own_number_held_transfers`). Verify block; applies twice with the same result. Rollback: `docs/ops/595-own-number-transfer-hold-rollback.sql` (revert the app first; after the first connect a revert ends held transfers). Real-PostgreSQL proof: `lib/__tests__/own-number-transfer-hold-595.pg.test.ts` and `lib/__tests__/own-number-s6b-hold-routes-db.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/595_own_number_transfer_hold.json`.

### Reservation — own-number leave and change

| Version | Name | Branch | Status |
|---|---|---|---|
| 596 | own_number_leave_change | claude/own-number-s7-99c2d2 | Reserved; not applied |

Reserved 2026-12-08 (coordinator assignment for own-number S7; the refund pence/cents lane has 597). Checked against main through b8befe60e (M595 last), every remote branch and the registry: no 596 file and no 596 reservation. Adds thirteen new functions and changes nothing existing. Private, `SECURITY INVOKER`, no EXECUTE for any app role: `private.own_number_again_refusal(uuid, uuid)` (may a shop that left connect again: the first-connect checks, except that it left before and not for theft), `private.own_number_shared_target(text)` (the M507 sign-up pick of a shared number: shared, active, no owner, the shop's country, GH falls back to NG, lowest id), `private.own_number_retire(uuid, uuid, text, text, boolean, uuid)` (the one retire step: an `own_number_retirements` row with 30 days of receipt pass and 30 days of block; the row set inactive and `disconnected` with its digits cleared and its type, method, shop, Meta phone id and key kept for M593; the shop's bot sessions, follow-ups and conversation bindings on that number ended; its open connect attempts failed; its scheduled or sending broadcasts cancelled and counted; theft closes the pass and erases the key at once) and `private.own_number_way_out(uuid, text, text, text, boolean)` (support only, database owner, two different named people). Public, `SECURITY DEFINER`, `search_path ''`, schema-qualified, EXECUTE service_role only: `own_number_leave` (the owner with the M568 emailed code goes back to the shared number as sign-up leaves a shop: `wa_method 'shared'`, shared `assigned_channel_id`, no `whatsapp_channel_id`; works with the switch off and for a paused shop, amendment 13), `own_number_start_change` and `own_number_change` (the owner with the code and the M569 inbound proof changes number: old retired and new promoted through `promote_channel_candidate`, called and never restated, in one transaction; a promote refusal undoes the retire and the code), `own_number_start_again` and `own_number_connect_again` (Owner decision 2026-12-08: a shop that left connects an own number again by itself, as the first time, with the M568 code; the left number keeps its own row, retirement and receipt pass), `own_number_retired_number(text)` (the webhook lookup of a left Meta phone id inside its block, with the M593 window), `own_number_keys_to_erase(integer)`, `own_number_erase_key(uuid, text)` (daily: erase only the key that was read, once, after the 30 days) and `own_number_counters_clean()` (limit counters untouched for 31 days). No table, column, index, policy, trigger or table grant change; no existing function restated (DB-002); DB-001/DB-006 not affected. Amounts, fees, payouts and custody unchanged on every route: a left number only finishes receipts through M593 and starts the M595 7-day hold. Nothing calls these until the S7 app ships. Release order: M596 before the app. Verify block. Rollback: `docs/ops/596-own-number-leave-change-rollback.sql` (revert the app first; numbers already left stay left). Real-PostgreSQL proof: `lib/__tests__/own-number-leave-change-596.pg.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/596_own_number_leave_change.json`.

### Reservation — refund request amounts keep pence and cents

| Version | Name | Branch | Status |
|---|---|---|---|
| 597 | refund_request_amount_cents | claude/refund-request-amount-cents | Reserved; not applied |

Reserved 2026-12-08 by the coordinator (item 4, the pence/cents fix; Owner "Right after this"). 596 is held by the own-number S7 lane. Checked against main through b8befe60e (M595 last) and every remote branch: no 596 or 597 file and no other 597 reservation. On `public.refund_requests` only: `amount` INTEGER (M108) → `numeric(20,2)` (`USING amount::numeric(20,2)`), keeping NOT NULL with no default, so the bot can save a request for £15.50 (payments.amount has been numeric(20,2) since M529). A snapshot taken at the top of the file (ACL, RLS, policies, indexes, constraints, triggers) must equal the state after the change; the self-check also requires the type, NOT NULL, no default, RLS on and exactly the M590 policy pair, and raises (undoing the file) otherwise. No function is replaced: the only database reader, `public.refund_request_link_refund_591` (M591, plpgsql), is late-bound; DB-001/DB-002/DB-006 not affected, DB-003 asserted. No data changes value (INTEGER → numeric is exact). The table is rewritten under ACCESS EXCLUSIVE (small table; apply at a quiet time). Release order: either way; requests with pence or cents work once it is applied. Applies twice with the same result (no rewrite the second time). Real-PostgreSQL proof: `lib/__tests__/refund-request-amount-cents-597.pg.test.ts` (full replay, PostgreSQL 17, with a second clone for the before/after cases). Catalog delta: `supabase/catalog-deltas/597_refund_request_amount_cents.json` (one column modified).

### Reservation — fair-use limit on WhatsApp replies

| Version | Name | Branch | Status |
|---|---|---|---|
| 598 | fair_use_replies | claude/fair-use-replies-da2e5e | Reserved; not applied |

Reserved 2026-12-08 by the coordinator (fair-use limit on bot replies, requirements r4.2, Owner "build approved" 2026-12-08). Checked against main through b2f74ece0 (M596 last): no 598 file and no other 598 reservation. Adds to `message_send_attempts` the columns `billing_purpose` (CHECK list), `flow_active` (both set at insert, never changed), `reply_allowance`, `reply_trial` (the stamp, set once by the billing check), `rate_source`, `rate_override_id` (FK) and `meta_billable` / `meta_pricing_type` / `meta_pricing_category` / `meta_pricing_subtype`, with a guard trigger in the M564 style (only the owner of `check_or_authorize_send` sets them; no stamp on insert) and CHECK `reply_allowance IS NULL OR payer IS NULL`. New tables, RLS on, no policies, no anon/authenticated grants, service_role SELECT only: `business_reply_usage`, `business_reply_trial_usage`, `payment_step_reply_usage`, `business_reply_rate_overrides` (never deleted; only the removal fields change, once; one active row per shop), `business_reply_price_notices`, `reply_limit_notice_claims`, `reply_fair_use_alerts`. New overload `public.authorize_message_send(uuid, uuid, timestamptz, text)` (EXECUTE revoked from every app role, service_role included; called only by the 3-arg wrapper and the fair-use block as the owner) built from the live 3-arg body (M461 + M551) with six exactly-once rewrites (a price class: exempt / included / grace cost 0 and skip the spend cap; over_limit uses the lower of the shop's override and `rates[country].service_over_limit`, no price = 0); the 3-arg overload becomes a wrapper passing NULL (today's pricing exactly); the 1-arg overload is unchanged. `public.check_or_authorize_send(uuid)` restated as the M564 body plus one block for business-scoped `service` attempts with payer NULL, calling `private.reply_fair_use_authorize` (stamps and counts only when authorize says yes). `public.settle_message_cost(uuid, text)` patched in place: a release gives the stamped count back in the month it was counted. In-place additions of the commercial key `reply_fair_use` (validated) to `guard_commercial_settings`, `_save_commercial_config_impl`, `_save_messaging_config_impl`, `switch_country_provider`, `save_provider_plan_refs`, and the rate keys `service_over_limit` / `service_over_limit_max` (ceiling checked in the same save). Step-up CHECK: the M588 list plus `reply_topup`, `reply_rate_set`, `reply_rate_remove`. New definer functions in `private` (search_path '') with `public.svc_*` INVOKER wrappers, EXECUTE service_role only: `add_business_reply_topup` (1..600, this month), `set_business_reply_rate` / `remove_business_reply_rate` (same or lower than the country price; 0 ends by month end, others within 3 months; step-up, audit row), `claim_reply_price_notice`, `claim_reply_limit_notice`, `record_message_pricing`. DB-001/DB-006 not affected; DB-002: every rewrite keeps owner, schema, SECURITY DEFINER, search_path and ACL (checked); DB-003: every new table RLS on, no app-role grant. At deploy no `reply_fair_use` is saved: every business-scoped `service` reply with payer NULL is counted as included (or exempt) and priced 0 whatever `rates[country].service` says, never refused for fair use, with a `config_missing` admin alert row once a month (a bad value behaves the same, `config_malformed`). Fair-use numbers and the extra-reply price are read as whole numbers (`100.0` works; a value that is not whole counts as included / no price). New column `business_reply_usage.trial_included_count` (an admin top-up counts for a Free shop in trial). New INVOKER helpers `private.reply_jsonb_whole(jsonb)` and `private.reply_fair_use_release_ready()`, no app-role EXECUTE. **Release condition:** `_save_commercial_config_impl` refuses to save `reply_fair_use` while `private.reply_fair_use_release_ready()` is false, which M598 ships; a later one-line migration, in the release that ships PR-B (warnings, emails, staff "Top up" text), turns it on with Owner approval. Once saved, counting waits for `counting_starts_at`, and `soft_until` makes the first month warnings only. Release steps (read-only production checks, run at release, not here): the live `messaging_pricing` `rates[country].service` values and the live `messaging_financial_gate` switch. Release order: M598 before the app (the app writes `billing_purpose` / `flow_active` and calls `svc_record_message_pricing` / `svc_claim_reply_limit_notice`). Verify block; applies twice with the same result. Rollback: `docs/ops/598-fair-use-replies-rollback.sql` (revert the app first; proven exact on a replay). Real-PostgreSQL proof: `lib/__tests__/fair-use-replies-598-db.test.ts` (full replay, PostgreSQL 17, two-session races). Catalog delta: `supabase/catalog-deltas/598_fair_use_replies.json`.

### Reservation — rider delivery dispatch, step 1 (database core)

| Version | Name | Branch | Status |
|---|---|---|---|
| 599 | rider_dispatch_core | claude/rider-dispatch-e15fc2 | Reserved; not applied |

Reserved 2026-12-08 by the coordinator for rider dispatch step 1 (Owner approved the build 2026-12-08; CTO X1, X3, X5, X6). Do not roll back M599 while M603 is present: M603 calls `private.dispatch_plan_ok`; roll back M603 first. 598 is held by the fair-use replies lane. Checked against main through b2f74ece0 (M596 last) and the registry: no 598 or 599 file and no other 599 reservation. All of step 1's database work is in this one file, so the later app slices need no migration number. Adds the `capability_type` value `delivery` (X3); `public.riders` (one row per WhatsApp number); five rider-link columns on `public.business_staff` (`is_rider`, `rider_id`, `rider_phone`, `rider_status`, `rider_status_at`) with checks, a partial unique index (one live link per shop and number), a `SECURITY INVOKER` guard trigger (rider fields never written from a browser session; a link's number never changes) and an AFTER UPDATE / BEFORE DELETE hook (a link that stops being usable ends that shop's shift and moves a live job to the shop); 14 new tables (`delivery_settings`, `rider_shifts`, `delivery_jobs`, `delivery_offers`, `delivery_job_secrets`, `delivery_message_refs`, `delivery_outbox`, `delivery_job_events`, `order_handover_grants`, `rider_consents`, `rider_invites`, `rider_add_drafts`, `rider_web_logins`, `rider_web_sessions`) and `private.dispatch_write_marks`. RLS on every new table (DB-003): owner + admin SELECT on settings, shifts, jobs, offers and events; every other table deny-all for browsers (codes, tokens, consent and sign-in data are server-only); `rider_consents` and `delivery_job_events` append-only (no UPDATE/DELETE grant, guard trigger). 62 new `private` functions (`SECURITY DEFINER`, `search_path ''`, schema-qualified, EXECUTE service_role only; trigger functions no EXECUTE) and 38 `public.svc_` `SECURITY INVOKER` wrappers (M571/M595 pattern). Two new triggers on existing tables: `orders_dispatch_watch` (AFTER INSERT OR UPDATE OF status; queues at most one outbox row and never raises, so payment RPCs cannot fail because of it) and `business_members_handover_revoke` (AFTER UPDATE OF status). No existing function replaced (DB-002 not affected); no `digest()` (codes and tokens are hashed by the server; DB-001/DB-006 not affected). Dispatch itself writes no payment, fee, payout or refund row; the only order writes are the dispatch steps themselves (`ready` on the shop's Ready, `shipped` on hand-over, `delivered` on the customer's code or the shop's Mark delivered). Inserts the platform setting `rider_dispatch_enabled = false`: dispatch stays off for every shop until an admin switches it on. Release order: M599 before the app slices. Verify block; applies twice with the same result. Rollback: `docs/ops/599-rider-dispatch-rollback.sql` (revert the app first; safe while the switch has never been on). Real-PostgreSQL proof: `lib/__tests__/rider-dispatch-599.pg.test.ts` (48 tests) and `lib/__tests__/rider-dispatch-599-money.pg.test.ts` (20 tests: `apply_order_stock_once`, `confirm_order_transfer_atomic`, `approve_paid_order`, `reject_paid_order`, `create_order_atomic` (including the checkout preview), `create_catalog_order_atomic` and `accept_order_quote_atomic` return the same result and leave the same order, item, payment, platform-fee, transfer, stock-marker, refund and stock rows with the orders trigger off, with its outbox insert forced to fail, and on; for `platform_managed` and `direct_split` shops, card on paystack and stripe, and bank transfer), full replay, PostgreSQL 17. Catalog delta: `supabase/catalog-deltas/599_rider_dispatch_core.json`.

### Reservation — own number: give back the "has moved" slot

| Version | Name | Branch | Status |
|---|---|---|---|
| 600 | own_number_give_back | claude/own-number-s7c | Reserved; not applied |

Reserved 2026-12-08 by the coordinator (CTO decision A on S7a review P2-1; 598 fair-use and 599 riders are taken). A left number's "has moved" reply may use the customer's 24-hour slot only when Meta accepts the send (r5 line 119). Adds three functions and changes nothing that exists: `public.own_number_take_hit(text, integer, interval)` (as M565 `own_number_take`, but returns the recorded hit, unique on the key, or NULL), `private.own_number_give_back(text, timestamptz, interval)` (removes that exact hit only while it is inside the current window and the newest hit on the key; a second give-back finds nothing) and its wrapper `public.own_number_give_back(text, timestamptz, interval)`. All `SECURITY DEFINER`, `search_path ''`, schema-qualified, same owner as `own_number_take`. EXECUTE: service_role on the two public functions only; the private function has no grant. No table, column, policy or table grant change; DB-001/DB-002/DB-006 not affected. Self-check raises on wrong grants, search_path, security or owner. Release order: M600 before the app. Rollback: `docs/ops/600-own-number-give-back-rollback.sql` (revert the app first). Applying it a second time errors ("already exists": `CREATE FUNCTION`, no restatement, DB-002) and changes nothing, because the whole file is one transaction; that error is not a failed release. Real-PostgreSQL proof: `lib/__tests__/own-number-give-back-600.pg.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/600_own_number_give_back.json`.

### Reservation — late payment records

| Version | Name | Branch | Status |
|---|---|---|---|
| 601 | late_payment_records | claude/late-payment-l1-db7965 | Reserved; not applied |

First reserved as 576 (coordinator 2026-12-02, CTO-15) and renumbered to 601 by the coordinator on 2026-12-08 (Owner #813 precedent: renumber above the lock), because the release lock already observes migrations through about M592 and a lower number would be counted in those past catalogs; 576, 577 and 578 are free again. Checked on 2026-12-08 against main through M600 (116de71b5), every local and remote branch and the open PRs (#1305 M599, #1307 M598, #1308, #1309): no 601 file. Late payment requirements r6.1 (approved 2026-12-03), part L1. Adds `public.late_payments` and `public.late_payment_events` (RLS on; all rights revoked from PUBLIC, anon, authenticated and service_role, then SELECT for `service_role` only; one policy `late_payments_owner_read_601` lets a shop owner read its own `late` and `payment_review` records through a column grant that leaves out `custody` and `custody_evidence`; events have no client access). A trigger (`private.late_payment_record_guard_601`, invoker, `search_path ''`) refuses deletes, changes to identity and money columns and the refund id, and every state, kind or custody move not allowed by S6a; events are append-only (`private.late_payment_events_append_only_601`). `private.record_order_payment_stage1` (SECURITY DEFINER, `search_path ''`, EXECUTE for service_role only, behind the invoker wrapper `public.svc_record_order_payment_stage1`) locks the order then the payment and either marks the payment paid exactly as today's Stage 1 statement or closes it and writes the record (§6.1 P1–P12); nothing calls it yet. The refund guard `guard_late_payment_refund_601` (BEFORE INSERT on `public.refunds`, `private.late_payment_refund_guard_601`, invoker, `search_path ''`, fires first by name) refuses a refund row for a payment with an unresolved late or payment_review record, or one closed as money returned (SQLSTATE `WA601`); with no records it never refuses, and it adds a payment row lock to every refund insert. No existing function, trigger, grant, policy or row changes. Forward-only; re-runnable; ends with a self-check. Rollback: `docs/ops/601-late-payment-records-rollback.sql` (not a migration; tested). Real-PostgreSQL proof: `lib/__tests__/late-payments-601-db.test.ts` and `lib/__tests__/late-payment-refund-guard-db.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/601_late_payment_records.json`. Applying it to staging is the coordinator's step after merge; production waits for the Owner's release approval.

### Reservation — fair-use replies PR-B (warnings, emails, admin)

| Version | Name | Branch | Status |
|---|---|---|---|
| 602 | fair_use_warnings | claude/charming-poincare-48da9c | Reserved; not applied |

Reserved 2026-12-08 for fair-use replies PR-B (requirements r4.2; follows M598 / #1307). Checked against main through 265c6a7c4 and every open branch and PR: 599 is rider dispatch (#1305), 601 is late payment (#1310), no other 602. Changes M598 objects only; the release flag `private.reply_fair_use_release_ready()` stays false (checked in the verify block; turning it on is a separate Owner-approved migration). (1) P2-2: `private.reply_fair_use_authorize` restated as the M598 body plus: before `counting_starts_at` a business-scoped service reply is priced as class `included` (0), not stamped or counted; an over-limit refusal whose cause is not money (no credit, spend cap) returns `reply_config_fault` with the cause and a `config_fault` row in `reply_fair_use_alerts` (CHECK widened) instead of `reply_limit_no_credit`; the result carries `warn_due` (a hint only). (2) New `SECURITY DEFINER` functions in `private` (search_path ''), each with a `public.svc_*` INVOKER wrapper, EXECUTE service_role only: `business_reply_status(uuid, timestamptz)` (STABLE; card and banner numbers; inactive for a shop that pays Meta itself — own number and no reply counted on a Waaiio-paid number this month, the per-send rule — settings missing or invalid, gate off or counting not started), `claim_reply_usage_warning(uuid)` (locks the usage row; stamps `warned_80_at` / `warned_100_at` / `warned_no_credit_at` once per level per month, or once per trial for a Free shop in its trial, a higher level also stamps the lower and no lower level is claimed after a higher one), `release_reply_usage_warning(uuid, timestamptz, timestamptz)` (gives back exactly one claim's stamps), and for the O3 price-change email (Owner-approved 2026-12-08) `reply_price_notice_target(uuid, timestamptz)` (STABLE), `claim_reply_price_change(uuid, boolean)` (per-shop advisory lock; stores the price told in `business_reply_price_notices` with a per-change id kept across a given-back retry; a shop never told is recorded silently in daily-job mode), `release_reply_price_change(uuid, text, integer, integer)` and `reply_price_notices_due(integer)` (STABLE, the daily job's list, 1..1000). (3) `reply_fair_use_timestamp_ok`, `reply_fair_use_problem`, `reply_fair_use_settings` become STABLE. (4) `private.reply_rate_override_guard()` allows a DELETE only when the shop itself is being deleted (the cascade from removing a pending shop); any other DELETE is still refused. Two nullable columns on the M598 table `business_reply_price_notices` (`change_at timestamptz`, `change_minor integer`; the table keeps RLS on, no policies, no app-role grants); no new table, policy or table grant (DB-003 not affected); DB-001/DB-006 not affected; DB-002: every function created or restated is definer with search_path '' or an INVOKER helper with no app-role EXECUTE, ACL restated and checked. Release order: M602 before the app (the app calls the new `svc_*` functions); M602 must ship in the same release as, or before, the migration that turns the release flag on. Applies twice with the same result. Rollback: `docs/ops/602-fair-use-warnings-rollback.sql` (revert the app first; proven exact on a replay). Real-PostgreSQL proof: `lib/__tests__/fair-use-warnings-602-db.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/602_fair_use_warnings.json`.

### Reservation — Waaiio Delivery PR-1 (pickup locations, cities, tariffs, operational settings)

| Version | Name | Branch | Status |
|---|---|---|---|
| 603 | waaiio_delivery_settings | claude/waaiio-delivery-pr1 | Reserved; not applied |

Reserved 2026-12-08 by the coordinator for Waaiio Delivery PR-1 (requirements r3.1 §10b; 601 = late payment #1310, 602 = fair-use PR-B). Checked against main through 632de8162 (M600 last), open PRs and local worktrees before pushing: no other 603 file. New tables, RLS on every one (DB-003), REVOKE ALL from PUBLIC/anon/authenticated/service_role then service_role SELECT only: `delivery_cities` (Lagos seeded inactive with no service area), `delivery_tariffs` (append-only; CHECK `private.wd_tariff_problem(...) IS NULL`, which refuses a tariff where Waaiio's share could go below zero; Lagos v1 seeded = Owner Q3/Q4; a longer maximum distance than the current version (OL5) needs `owner_ok_ref`, kept on the version), `business_pickup_locations` (WD-S1: versioned, location fields never edited, never deleted except by the cascade when the business itself is deleted, one approved and one pending per shop, a pin over 150 m from the server geocode approved only with an override reason), `delivery_operational_settings` (OL1–OL9 values, each with its tighten/loosen rule; `waaiio_delivery_enabled = false`), `delivery_operational_setting_changes` (append-only history; CHECK: a loosening or Owner-only change needs `owner_ok_ref`), `delivery_shop_terms` (append-only, Owner OK required, prohibited-items list), `waaiio_delivery_shop_settings` (CHECK: on needs accepted terms), `delivery_on_call_admins` (one per city and day) and `maps_geocode_cache` (CHECK: lives at most 30 days, Google terms §6.3.1). `authenticated` additionally gets SELECT on `business_pickup_locations` and `waaiio_delivery_shop_settings` with owner-only policies. Step-up CHECK: the M598 list plus `delivery_tariff_create`, `delivery_setting_change`. 12 `private.wd_*` SECURITY DEFINER functions (`search_path ''`, schema-qualified, EXECUTE service_role only; step-up consumed inside via `private.consume_admin_step_up`, audit rows in `admin_audit_logs`) with 12 `public.svc_wd_*` SECURITY INVOKER wrappers (EXECUTE service_role only); INVOKER helpers with no app-role EXECUTE. No existing function replaced (DB-002 not affected); no `digest()` (DB-001/DB-006 not affected). A shop owner reads only the card's columns of its own pickup rows (column grant; admin ids, reasons and the server geocode stay server-side). Nothing changes for any shop or customer: the platform switch ships false, Lagos is inactive with no area and no shop terms exist. Verify block; applies twice with the same result. Rollback: `docs/ops/603-waaiio-delivery-settings-rollback.sql` (revert the app first; proven exact on a replay). Real-PostgreSQL proof: `lib/__tests__/waaiio-delivery-603.pg.test.ts` (30 tests, full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/603_waaiio_delivery_settings.json`.

### Reservation — Waaiio Delivery PR-2 (checkout quotes and the address lock)

| Version | Name | Branch | Status |
|---|---|---|---|
| 604 | waaiio_delivery_checkout_quotes | claude/confident-mirzakhani-9a3428 | Reserved; not applied |

Reserved 2026-12-09 by the coordinator for Waaiio Delivery PR-2 (requirements r3.1 §10b; 602 = fair-use PR-B #1315; 605–607 held for parallel lanes). Built on M603: roll back M604 before M603 (and before M598, whose chain rolls back M603). Two new tables, RLS on both (DB-003), REVOKE ALL from PUBLIC/anon/authenticated/service_role then service_role SELECT only: `delivery_quotes` (one row per priced drop-off; fee and rider pay computed in SQL from the road distance with the M603 tariff; 30-minute life; never edited or deleted, only voided once or used once by one payment, by a guard trigger) and `waaiio_delivery_orders` (one per order, made from its quote; after the payment that used the quote locks it, the drop-off cannot change except by an admin correction with a reason, audited in `admin_audit_logs`). `authenticated` gets SELECT on chosen columns of `waaiio_delivery_orders` with an owner-only policy (no coordinates, quote id or payment id). A third guard trigger on `public.orders` (`orders_waaiio_delivery_address_guard`, BEFORE UPDATE OF delivery_address) keeps an order's delivery address equal to its Waaiio Delivery drop-off; orders without a Waaiio Delivery record are unchanged. Customer delete (Owner 2026-12-08b): both tables gain `erased_at`; the guards allow one erasure of the drop-off text, notes and point (address `Deleted`, coordinates 0) only inside `private.wdq_erase_customer`, and the orders guard then allows the delivery address to be cleared. 10 `private.wdq_*` SECURITY DEFINER functions (`search_path ''`, schema-qualified, EXECUTE service_role only): checkout eligibility (OL1–OL3, OL7, WD-F19 order kinds), create quote (FR13: 5 per session, 20 per phone in 24 h), void, state, re-quote (W-D9), attach to an order, use by a payment (shop, order, live, unused, exact fee), lock on payment, admin correction, customer erasure (final orders only; voids open quotes; called by `/api/customers/delete` before its order update); 10 `public.svc_wdq_*` SECURITY INVOKER wrappers (EXECUTE service_role only); 6 INVOKER helpers and trigger functions with no app-role EXECUTE. No existing function replaced (DB-002 not affected); no `digest()` (DB-001/DB-006 not affected). No payment, fee, payout or refund row is written: nothing calls use/lock until PR-3. Nothing changes for any shop or customer while `waaiio_delivery_enabled` is false. Verify block; applies twice with the same result. Rollback: `docs/ops/604-waaiio-delivery-checkout-quotes-rollback.sql` (revert the app first; proven exact on a replay). Apply M604 before deploying the app: the customer-delete route calls `svc_wdq_erase_customer`. Real-PostgreSQL proof: `lib/__tests__/waaiio-delivery-604.pg.test.ts` (25 tests, full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/604_waaiio_delivery_checkout_quotes.json`.

### Reservation — Waaiio Delivery PR-4 (pool riders, sign-up, approval, bank changes, earnings ledger)

| Version | Name | Branch | Status |
|---|---|---|---|
| 605 | waaiio_delivery_riders | claude/waaiio-delivery-pr4-riders | Reserved; not applied |

Reserved 2026-12-09 by the coordinator for Waaiio Delivery PR-4 (requirements r3.1 §10b; 604 = PR-2, built in parallel; 606 = pay-on-delivery). Do not roll back M603 while M605 is present: M605 has foreign keys to `delivery_cities` and reads `delivery_operational_settings`; roll back M605 first (the M598 and M603 rollback proofs in CI do). New tables, RLS on every one (DB-003) with no policies (deny-all for browsers), REVOKE ALL from PUBLIC/anon/authenticated/service_role then service_role SELECT only: `rider_pool_members` (pool status none/applied/approved/paused/suspended/removed, removed is final; the member's BANK conversation step), `rider_terms` (append-only, Owner OK required), `rider_applications` (one open per rider; ID number, NIN and bank account stored only as last 4 + a keyed HMAC computed by the server), `rider_documents` (10 kinds, path `<rider>/<uuid>.(jpg|png)`, JPEG/PNG only, at most 5 MB, a newer photo of the same kind supersedes the older; guard trigger), `rider_payout_accounts` (sign-up and change accounts; Paystack-resolved name and the name-match result; a bank change needs the rider's YES, an admin step-up, no phone change in the last 7 days and a name match, then a 48-hour hold; guard trigger) and `rider_earnings` (append-only ledger: job, cancel trip and adjustment; one row per job and kind; an adjustment never takes an earning below zero; no payouts). A private storage bucket `rider-documents` (5 MB, JPEG/PNG) with one policy for `service_role` only; files are shown only through 60-second signed links after an audited database check. New trigger `pool_phone_change_mark` (AFTER UPDATE OF phone ON `riders`) starts the 7-day bank-change lock. Step-up CHECK: the M603 list plus `delivery_rider_bank_approve`, `delivery_rider_adjust`, `delivery_rider_approve` (approving a rider: a step-up bound to the decision and the name override reason). Desk rules (PR #1318 review, CTO): the desk never sets the payout name or the bank account of a WhatsApp sign-up; an account the desk enters for a desk sign-up waits for the rider's YES on WhatsApp (`rider_confirmed_at`; approval lists it as `bank_confirm` until then); every desk answer, bank account, photo, NIN check and decision is audited. A photo path already recorded is a replay for the same sign-up and kind, otherwise refused (`path_taken`); a sign-up step older than 30 minutes (`rider_applications.step_at`) no longer captures the rider's messages; a same-key earning correction racing in two sessions returns the replay. 22 `private.wdr_*` SECURITY DEFINER functions (`search_path ''`, schema-qualified, EXECUTE service_role only; step-ups consumed inside via `private.consume_admin_step_up`, audit rows in `admin_audit_logs`) with 22 `public.svc_wdr_*` SECURITY INVOKER wrappers (EXECUTE service_role only); 12 INVOKER helpers and trigger functions with no app-role EXECUTE. No existing function replaced (DB-002 not affected); no `digest()` (DB-001/DB-006 not affected). Nothing changes for any shop, customer or rider: everything needs `waaiio_delivery_enabled` (ships false) and published rider terms (none exist). Verify block; applies twice with the same result. Rollback: `docs/ops/605-waaiio-delivery-riders-rollback.sql` (revert the app first; drops the tables, functions, trigger and policy and restores the M603 step-up list; the empty bucket row stays). Real-PostgreSQL proof: `lib/__tests__/waaiio-delivery-605.pg.test.ts` (35 tests, full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/605_waaiio_delivery_riders.json`.

### Reservation — pay on delivery stage 1 (unpaid-order protection)

| Version | Name | Branch | Status |
|---|---|---|---|
| 606 | pod_unpaid_order_protection | claude/pod-stage1-unpaid-protection | Reserved; not applied |

Reserved 2026-12-09 by the coordinator (604 and 605 = Waaiio Delivery PR-2 and PR-4, 606 = pay-on-delivery). Pay-on-delivery requirements r3.1 stage 1 (PS1, PS4; CTO XP1 = A); independent-rider requirements r4.15 approved 2026-12-09. Adds to `public.orders`: `payment_due` (`on_delivery` / `at_pickup`), `door_methods`, `shop_accepted_at`, `shop_accepted_by`, tied by one CHECK; a guard trigger stops browser and anon sessions setting them and stops anyone changing the method after checkout. A status guard trigger refuses any status change of an unpaid pay-on-delivery order (service_role included) unless the transaction holds a mark in the new `private.pod_status_marks` (private schema, not exposed to the API; no grants to anon, authenticated or service_role; RLS not enabled), written only by the restated functions. Restates in full, with md5 drift guards and the same signature, definer, `search_path` and ACL (DB-002): `apply_order_stock_once`, `cancel_stale_order_atomic`, `cancel_order_immediate`, `update_order_tracking`. No `digest()` (DB-001/DB-006 not affected). Nothing changes for any order until stage 3 sets `payment_due`, behind a switch that ships off. Rollback: `docs/ops/606-pod-unpaid-order-protection-rollback.sql` (revert the app code first, since the order routes read `payment_due`; restores the pre-M606 bodies exactly). Real-PostgreSQL proof: `lib/__tests__/pod-order-state-606.pg.test.ts` (17) and `lib/__tests__/pod-status-guard-606-routes.pg.test.ts` (8), own CI step with rollback proof. Catalog delta: `supabase/catalog-deltas/606_pod_unpaid_order_protection.json`. A later migration that restates any of the four functions must start from the M606 text.

### Reservation — late payment at Stage 2 (late payment part 2)

| Version | Name | Branch | Status |
|---|---|---|---|
| 607 | late_payment_stage2 | claude/late-payment-l2 | Reserved; not applied |

Number 607 from the coordinator on 2026-12-09 (604 and 605 = Delivery PR-2 and PR-4, 606 = pay-on-delivery). Late payment requirements r6.1 (approved 2026-12-03), part L2 (S15a, S15c). Widens the M601 reason CHECK on `public.late_payments` with `stage2_real_sale`, `stage2_taxed` and `stage2_refused`. Adds `private.record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)` (SECURITY DEFINER, `search_path ''`, schema-qualified, EXECUTE service_role only) behind the invoker wrapper `public.svc_record_order_payment_stage2` (EXECUTE service_role only). Stage 2 calls it only when `apply_order_stock_once` did not apply the payment to its order: it locks the order, then the payment (S8), and either moves the payment success → failed, clears the finalization claim and writes a `late` record (S15a: only when nothing of a sale exists and the caller holds the current claim), or writes an `internal_review` record and leaves the payment as it is (S15c); a caller without the claim gets `claim_not_held` and nothing is written. No existing function body, trigger, grant, policy or row changes (DB-002 not affected; no `digest()`, DB-001/DB-006 not affected). The self-check carries the M601 review hardening: column grants checked with `has_any_column_privilege`, and where the `supabase_admin` role exists (hosted Supabase) it asserts service_role keeps UPDATE on `public.payments`. Forward-only; re-runnable. Rollback: `docs/ops/607-late-payment-stage2-rollback.sql` (not a migration; tested; refuses while a record holds a Stage 2 reason). Real-PostgreSQL proof: `lib/__tests__/late-payments-607-db.test.ts`, `late-payment-stage2-db.test.ts`, `late-payment-race-db.test.ts`, `late-payment-payout-invariance-db.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/607_late_payment_stage2.json`. Applying it to staging is the coordinator's step after merge; production waits for the Owner's release approval.

### Reservation — fair-use warnings follow the current trial (follow-up to M602 / #1315)

| Version | Name | Branch | Status |
|---|---|---|---|
| 608 | fair_use_trial_scope | claude/fair-use-trial-scope | Reserved; not applied |

Reserved 2026-12-09 by the coordinator (604–607 taken). New `private.feature_trial_starts` (business_id, started_at; RLS on, no policy, no grants) written by an AFTER INSERT / UPDATE OF feature_trial_ends_at trigger on `public.businesses` (`private.record_feature_trial_start`, SECURITY DEFINER, search_path ''): set at sign-up, reset when an ended or empty trial clock is set into the future, kept when a live trial is extended; existing shops backfilled with created_at. New INVOKER helper `private.reply_warning_floor` (no app-role EXECUTE). Restates `private.reply_fair_use_authorize`, `private.business_reply_status` and `private.claim_reply_usage_warning` (M602 bodies) so warning stamps count only from the floor: the current trial's start in a trial, else the end of a trial that already ended. `businesses` columns, grants and the M525 triggers are unchanged. Rollback: `docs/ops/608-fair-use-trial-scope-rollback.sql` (restores the M602 bodies and drops the table, trigger, trigger function and helper).

### Reservation — Waaiio Delivery PR-3 (money)

| Version | Name | Branch | Status |
|---|---|---|---|
| 609 | waaiio_delivery_money | claude/vibrant-dijkstra-7b6db5 | Reserved; not applied |

Number 609 confirmed with the coordinator on 2026-12-09 (604–608 taken). Requirements r3.1 PR-3 (WD-M1, WD-M3, WD-M5, WD-M6 with Q6 = A, WD-M9, WD-M10; NR1, NR2). Built on M604: roll back M609 before M604 (the ledger references `waaiio_delivery_orders`; the M598, M603 and M604 rollback chains in CI now roll back M609 first). Adds `payments.waaiio_delivery_amount numeric(12,2)` (NULL, or > 0 and < amount). Replaces one existing function, `public.validate_fee_basis()` (M376, trigger function, not SECURITY DEFINER; ACL and owner unchanged), to allow one optional positive key `waaiio_delivery_amount`; the rollback restores the M376 text. Two new triggers on `public.payments`: `payments_waaiio_delivery_guard` (BEFORE INSERT/UPDATE, `private.wdm_payment_guard`) and `payments_waaiio_delivery_quote` (AFTER INSERT, `private.wdm_payment_bind_quote`, uses the quote through M604's `wdq_use_quote`). New table `public.waaiio_delivery_ledger` (RLS on, no policy, REVOKE ALL from PUBLIC/anon/authenticated/service_role, then service_role SELECT; append-only guard trigger `waaiio_delivery_ledger_guard`). 3 `private.wdm_*` SECURITY DEFINER functions (`search_path ''`, schema-qualified, no app-role EXECUTE), 1 `public.svc_wdm_record_collected` SECURITY INVOKER wrapper (EXECUTE service_role only), 2 INVOKER helpers (`wdm_split_gateway_fee`, `wdm_ledger_guard`) with no app-role EXECUTE. Delivery refunds (CTO X8 = B): new table `public.waaiio_delivery_refunds` (RLS on, no policy, service_role SELECT only; guard trigger, no delete), 4 more `private.wdm_*` DEFINER functions (request, claim, finish, notice claim) with `svc_wdm_*` INVOKER wrappers (EXECUTE service_role only), a DEFINER trigger `refunds_waaiio_delivery_goods_cap` on `public.refunds` (goods cap, payment-row lock), and the step-up CHECK gains `delivery_refund`. Restates 14 existing bodies (incl. `accounting_private.finalize_refund_accounting_modern`: full refund judged against the goods part; and M604's `private.wdq_attach_quote`: refused while the platform switch is off) with attributes unchanged (owner, ACL, SECURITY DEFINER, config, volatility, return type re-checked; each skipped once it carries `-- M609: `, else its pre-M609 sha256/md5 must match): `public.finalize_refund_execution`, `private.record_outside_refund`, `claim_refund_dispatch_gated`, `refund_owed_effect`, `refund_done_effect`, `fee_only_sales`, `refund_debt_email`, `refund_preview`, `payment_has_active_refund`, `report_outside_refund`, `rematch_outside_events`, `admin_finance_money`; the rollback restores each original text. Rollback precondition: no `admin_step_up_authorizations` row with action `delivery_refund` (the restored CHECK refuses). No `digest()` (DB-001/DB-006 not affected). Nothing changes for any shop or customer while `waaiio_delivery_enabled` is false (no order has a Waaiio Delivery record). Verify block; applies twice with the same result. Rollback: `docs/ops/609-waaiio-delivery-money-rollback.sql` (revert the app first: it writes `payments.waaiio_delivery_amount` and calls `svc_wdm_record_collected`; proven exact on a replay). Apply M609 before deploying the app. Real-PostgreSQL proof: `lib/__tests__/waaiio-delivery-609.pg.test.ts` (36 tests, full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/609_waaiio_delivery_money.json`.

### Reservation — own-number pass digits (S9 §28)

| Version | Name | Branch | Status |
|---|---|---|---|
| 610 | own_number_pass_digits | claude/payment-success-retired-pass | Reserved; not applied |

Reserved 2026-12-10 (coordinator GO for PR #1328, Owner decision 2026-12-10 S9 §28 option A: the payment page's Return to WhatsApp button opens a left own number during its 30-day receipt pass). Checked against main through 7335412e4 (M609 last), the release lock (`through` 592), every open PR (#1323, #1328) and the registry: no 610 file and no 610 reservation. M596 clears `whatsapp_channels.phone_number` on leave and keeps the digits only in `own_number_retirements`, which no app role can read. Adds two new read-only functions and nothing else: `private.own_number_pass_digits(uuid, uuid)` (STABLE, `SECURITY DEFINER`, `search_path ''`, schema-qualified) returning the retirement record's `digits` only when `private.own_number_pass(channel, shop)` (M593, called and never restated) is `'open'`, else NULL; and the `SECURITY INVOKER` wrapper `public.svc_own_number_pass_digits(uuid, uuid)` (`search_path public, pg_temp`, M593 `svc_` pattern). EXECUTE on both: service_role only (revoked from PUBLIC, anon and authenticated); `own_number_retirements` stays unreadable to every app role. No table, column, policy, table grant, trigger, money or data change; DB-001/DB-002/DB-006 not affected (no extension call, no existing function replaced). Release order: M610 before the app (the page calls `svc_own_number_pass_digits` only for a WhatsApp payment whose own origin number is no longer active; without M610 it fails closed). Verify block; applies twice with the same result. Rollback: `docs/ops/610-own-number-pass-digits-rollback.sql` (revert the app first). Real-PostgreSQL proof: `lib/__tests__/own-number-pass-digits-610.pg.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/610_own_number_pass_digits.json`.

### Reservation — own-number Reconnect under a new Meta account (#1336)

| Version | Name | Branch | Status |
|---|---|---|---|
| 612 | own_number_refresh_new_account | claude/own-number-refresh-new-account-m612 | Reserved; not applied |

Reserved 2026-12-10 by the coordinator for the #1336 build (611 goes to the rider hardening PR). Requirements #1336 r9, approved by both requirements reviewers and the Owner on 2026-12-10. Checked against main through d26f05900 (M610 last file), the release lock (`through` 592), every open PR (#1323 adds no migration) and the registry: no 612 file and no 612 reservation.

Three changes:
1. `public.own_number_refresh` (M565, never replaced since) is replaced with the same signature, attributes and re-asserted grants (DB-002). The phone id and digits must still match. `p_waba_id` may now differ from a stored, non-NULL `waba_id` only when it is 1–64 digits, no other business's channel uses it (active, or left with key not erased inside `usable_until`, M596 `waba_in_use` shape), and no open attempt of another business has it. The new account is stored, and the `refresh` audit row carries `from_waba_id`/`to_waba_id`. The equal-account path is unchanged. A move first takes a transaction advisory lock on `hashtextextended('own_number_waba:' || p_waba_id, 0)`, so two shops moving onto the same new account at once are serialized and the second is refused (reviewer B P2-1). Connect and start-attempt (M565/M596) take no such lock; that residual is recorded on #1336.
2. `native_form_publications` gets `auto_retried_at timestamptz` (nullable) and `claimed_at timestamptz NOT NULL DEFAULT now()`. Table grants, RLS and policies are unchanged.
3. `private.own_number_moves(timestamptz, uuid)` (VOLATILE, as it reads `clock_timestamp()`; SECURITY DEFINER, `search_path ''`) is added, with its SECURITY INVOKER wrapper `public.svc_own_number_moves`. Both have EXECUTE for service_role only. They return only audit id, business, channel, from/to account and time, nothing for a NULL or more-than-31-day-old `p_since`, and at most 200 rows, oldest first. `own_number_audit` keeps no app grant.

No money change. DB-001 and DB-006 are not affected. Release order: M612 before the app PR. Verify block; applies twice with the same result. Rollback: `docs/ops/612-own-number-refresh-new-account-rollback.sql` (revert the app first). Real-PostgreSQL proof: `lib/__tests__/own-number-refresh-new-account-612.pg.test.ts`. Catalog delta: `supabase/catalog-deltas/612_own_number_refresh_new_account.json`.

### Reservation — assisted website catalogue import (#1352)

| Version | Name | Branch | Status |
|---|---|---|---|
| 615 | onboarding_catalog_import | codex/1352-catalog-schema | Reserved; not applied |

Reserved by the interim coordinator on 2026-12-11 after current main `113d1977049e8e3b846f73297a67a509b84d828d`, the registry and all open PRs were checked (only #1323, no migration). Requirements #1352 r4 and independent A/B architecture reviews approve the additive direction. Immutable permission/review snapshots live on the onboarding record; service-only SECURITY INVOKER prepare/commit RPCs have explicitly pinned paths (prepare: public, extensions for the UUID release invariant; commit: empty) and explicit execute grants. A separate append-only outcomes field prevents replay from recreating merchant-deleted rows. Only website-imported services acquire the provenance/readiness guard; existing services are unchanged. No public RLS/table grant change. This schema has its own PR and must ship before the app with separate Owner approval. Rollback: `docs/ops/615-onboarding-catalog-import-rollback.sql`, which refuses populated consent/provenance. Local disposable PostgreSQL 16 evidence is not catalog-oracle PostgreSQL 17 acceptance; CI/delta proof is recorded separately.

### Reservation — Waaiio Delivery PR-5a: job lifecycle and dispatch desk

| Version | Name | Branch | Status |
|---|---|---|---|
| 617 | waaiio_delivery_desk | claude/waaiio-delivery-pr5a-desk | Reserved; not applied |

Number 617 confirmed with the coordinator on 2026-12-14 (616 is open PR #1362; 618 is reserved for PR-5b). Requirements r3.1 PR-5, first half (coordinator split 2026-12-14). Built on M599, M604, M605, M609 and M613: roll M617 back before any of them (the M598, M603, M604, M605 and M609 rollback chains in CI now roll back M617 first and re-apply it last). `public.delivery_jobs` CHECKs restated (DB-002): `source` adds `pool_order`, `status` adds `courier_booked`, `close_reason` adds `waaiio_outcome`; the one-live-job-per-order unique index counts `courier_booked`. `public.waaiio_delivery_refunds` gains `origin` ('desk' default, or 'automatic') and `job_id`; `initiated_by` and `step_up_id` may be NULL only for an automatic refund (shape CHECK; one automatic refund per order); the M609 guard function is restated with the two new columns immutable. Step-up CHECK gains `delivery_desk_action`. Six new tables (`waaiio_delivery_jobs`, `waaiio_delivery_job_events`, `waaiio_delivery_desk_tasks`, `waaiio_delivery_couriers`, `waaiio_delivery_holds`, `waaiio_delivery_claims`): RLS on, no policy, REVOKE ALL from PUBLIC/anon/authenticated/service_role, then service_role SELECT. Step 1 (shops' own riders) keeps its behaviour for shop jobs: `private.dispatch_reconcile`, `dispatch_shop_action`, `dispatch_rider_action` and `dispatch_hand_over` are renamed to `*_s1` (body, owner and ACL unchanged; pinned by md5) and thin SECURITY DEFINER wrappers under the old names send a Waaiio Delivery order or pool job to the new `private.wdj_*` functions; `private.dispatch_due_jobs` and `dispatch_outbox_claim` are restated to skip pool jobs. New trigger `orders_waaiio_delivery_guard` (BEFORE UPDATE OF status on `public.orders`, DEFINER, no app-role EXECUTE). 12 `private.wdj_*` SECURITY DEFINER functions (`search_path ''`, schema-qualified), 12 `public.svc_wdj_*` SECURITY INVOKER wrappers (EXECUTE service_role only), INVOKER helpers with no app-role EXECUTE. No extension call (DB-001/DB-006 not affected). Nothing changes for any shop or customer while `waaiio_delivery_enabled` is false (no order has a Waaiio Delivery record). Turning the switch off after a pilot stops new pool work (`private.wdj_on`: no release, desk offer, rider Accept, confirmed by phone or courier booking); jobs that exist finish with their refunds and rider earnings (Owner decided 2026-12-14). The rider row is locked `FOR NO KEY UPDATE` on Accept and on confirmed by phone (M613 order). The per-minute tick closes the job of an order cancelled while `courier_booked`. Desk step-ups are bound to the arguments the action acts on (`private.wdj_desk_step_up_text`), and every desk answer is audited, refusals included. Verify block; applies twice with the same result. Rollback: `docs/ops/617-waaiio-delivery-desk-rollback.sql` (revert the app first; refused while a pool job, an automatic delivery refund or a `delivery_desk_action` step-up row exists; proven exact on a replay). Round 2 (2026-12-14): `public.waaiio_delivery_jobs.ticked_at` (the per-minute list takes the least recently looked-at jobs first); a committed order cancellation is applied before the timers, also for an order cancelled before its job existed; `orders_waaiio_delivery_guard` also refuses shipped/delivered on a paid Waaiio order with no job yet; code-entry validation in `wdj_check_code` (new `p_note` argument); a code with several picked-up jobs picks its job; desk step-ups add `delivered_code`, `no_rider`, `claim_open` and `task_done`, and the courier step-up binds every courier field; a claim needs a delivered or closed job; "Show" never returns the delivery code (no step-up, audited: Owner decided 2026-12-14); the shop's Ready while off is refused before the order changes. Round 3 (2026-12-14): `public.waaiio_delivery_jobs.desk_offer_id` and `desk_offer_from` (a desk offer's own window: the 30-minute rule and desk close wait for it; when it runs out or is declined on a No rider job, the job goes back to No rider); a desk cancel applies a committed order cancellation first; `orders_waaiio_delivery_guard` also refuses moving a paid Waaiio order back to pending; `clear_hold` also checks the job's current `involved_admins`; `cancel_trip` is capped at the fee; an accepted "not delivered" claim holds the rider's job pay (`waaiio_delivery_holds.reason` adds `claim_not_delivered`, new `outcome` released / pay_cancelled, the one-per-target index adds `reason`; cancelling writes a `rider_earnings` adjustment to zero; Owner decided 2026-12-14). Round 5: a desk offer from No rider goes back to No rider silently after desk close, on reoffer and on desk No rider (`private.wdj_back_to_no_rider`); no desk assignment once the order is shipped/delivered; desk task `rider_not_told`. Round 4: `orders_waaiio_delivery_phone_guard` fixes a Waaiio Delivery order's customer phone (cleared only after customer erasure); the No rider message and choice stay open during a desk offer; a failed desk offer goes back to No rider; the pending refusal has its own words. Real-PostgreSQL proof: `lib/__tests__/waaiio-delivery-617.pg.test.ts` (57 tests, two of them through the real `/api/delivery/orders/[orderId]` and `/api/handover` handlers, full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/617_waaiio_delivery_desk.json`.

### Reservation — Late payment part 4 (L4): tell and close (#1380)

| Version | Name | Branch | Status |
|---|---|---|---|
| 622 | late_payment_tell_and_close | claude/late-payment-l4 | Reserved; not applied |

Late payment requirements r6.1 part L4. Checked against main through 68b5fcb81 (M617, M619–M621, M625 and M626 merged), the release lock (`through` 614) and this registry: no other 622 file or reservation. Built on M601, M607 and M616. Adds the S25 reopen guard trigger on `public.orders`, six `private` SECURITY DEFINER writers behind `public.svc_*` SECURITY INVOKER wrappers (EXECUTE `service_role` only), two columns, and restates the step-up action CHECK (M617's list plus three late-payment actions). The M598, M603, M604, M605, M609 and M617 rollback chains in CI roll back M622 first and re-apply it last. DB-001 not affected; DB-002 respected (no existing function replaced); DB-006 untouched. Rollback: `docs/ops/622-late-payment-tell-and-close-rollback.sql` (refused once durable M622 records exist). Real-PostgreSQL proof: `lib/__tests__/late-payment-reopen-db.test.ts` and `lib/__tests__/late-payment-hand-close-db.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/622_late_payment_tell_and_close.json`.

### Reservation — Waaiio Verify genuine check: capability label (#1383)

| Version | Name | Branch | Status |
|---|---|---|---|
| 626 | genuine_check_capability_type | claude/genuine-check-m626 | Reserved; not applied |

Reserved 2026-12-15 for Waaiio Verify phase 1 (requirements #1383 r7, approved by reviewers A and B; Owner approval of the B and F lines recorded on #1383). Checked against main through d766ee6a3 (M625 highest; M617 merged with #1366), the release lock (`through` 614), every open PR (#1380 M622, #1379 M624, #1372 M618, #1370 and #1361 and #1323 none) and this registry: no 626 file and no 626 reservation. One statement, `ALTER TYPE public.capability_type ADD VALUE IF NOT EXISTS 'genuine_check'`, in its own file as requirement S11 asks (M332 precedent), plus a self-check. Additive and inert: no row is written; no table, column, function, grant, policy, trigger or data change; existing labels keep their order. DB-001/DB-002/DB-006 not affected. Release order: M626 before the genuine-check app (which ships switched off). Rollback: `docs/ops/626-genuine-check-capability-type-rollback.sql` (the label stays, as PostgreSQL cannot drop it; rows holding it are removed from both `capability_type` columns, `business_capabilities` and `capability_overrides`, and nothing else). Real-PostgreSQL proof: `lib/__tests__/genuine-check-capability-626.pg.test.ts` (6 tests, full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/626_genuine_check_capability_type.json`.

### Reservation — least-privilege hardening: partner webhooks, promotion reads, capability writes

| Version | Name | Branch | Status |
|---|---|---|---|
| 630 | security_hardening | claude/hardening-dec15-720ceb | Reserved; not applied |

Reserved 2026-12-15. Checked against main through 0d40c9138 (M626 highest file), the release lock (`through` 614), every open PR (#1387 M627, #1379 M624, #1372 M618; #1370, #1361 and #1323 none), the planned Waaiio Verify numbers 628 and 629, and this registry: no 630 file and no 630 reservation. Three least-privilege changes, applied as one whole-file statement with a self-check: (1) `public.webhook_endpoints` gets two CHECKs (the signing secret is NULL or in the app's encrypted format `whs1:…`; an endpoint without a secret is switched off); a value in the older format is cleared and its endpoint switched off (the merchant creates it again); table grants on `webhook_endpoints` and `webhook_deliveries` are set exactly (revoke all, then grant): nothing for PUBLIC, anon or authenticated (both are server-only), SELECT/INSERT/UPDATE/DELETE for service_role; (2) the five team SELECT policies on `promo_campaigns`, `promo_prizes`, `promo_code_batches`, `promo_redemptions` and `promo_verification_attempts` count only active team members (M546 rule); (3) `public.business_capabilities`: the M008 browser INSERT policy is dropped and table grants are set exactly: SELECT for anon and authenticated (rows still limited by RLS), SELECT/INSERT/UPDATE/DELETE for service_role (M546 shape). Exact grants make the after-state the same in production and in the replay. No function, trigger or money change; DB-001/DB-002/DB-006 not affected (no SECURITY DEFINER function created or replaced). Release order: the app (which writes the encrypted format and needs `WEBHOOK_SECRET_ENCRYPTION_KEY`) can ship before or after M630. Rollback: `docs/ops/630-security-hardening-rollback.sql` (cleared webhook secrets cannot be restored). Real-PostgreSQL proof: `lib/__tests__/hardening-630.pg.test.ts` (17 tests, full replay). Catalog delta: `supabase/catalog-deltas/630_security_hardening.json`.

### Reservation — Waaiio Delivery PR-6: rider payouts, payout float and daily cap

| Version | Name | Branch | Status |
|---|---|---|---|
| 624 | waaiio_delivery_rider_payouts | claude/waaiio-delivery-pr6-payouts | Reserved; not applied |

Number 624 reserved with the coordinator on 2026-12-14 (618 is PR-5b, 619 the rider sign-up switch, 622 L4, 623 PR-7). Requirements r3.1 PR-6 (WD-F54, WD-F55, WD-F57, WD-M11, WD-M12, WD-M13); Owner 2026-12-14: one daily cap of ₦1,000,000 for all rider payouts together; past it a payout waits for a second admin's release with step-up (`private.wdp_admin` action `release_cap`, audited with the day's running total), which may go over the cap (Q1 = B). Built on M603, M605, M609 and M617: roll M624 back before any of them (the M598, M603, M604, M605, M609, M617 and M619 rollback chains in CI, and the M599 and M619 real-PG rollback tests, now roll back M624 first and re-apply it last). `private.wd_setting_problem` restated as a superset (pinned by md5 to the M603 or M619 body; the M619 sign-up key is kept) with four new `owner_only` settings: `payout_platform_daily_cap_minor` (100000000), `float_low_water_minor` (5000000), `payout_max_transfer_minor` (364000), `payout_transfer_fee_minor` (1000). Seven new tables (`rider_payouts`, `rider_payout_attempts`, `rider_payout_events`, `rider_payout_log`, `rider_payout_notices`, `delivery_float_top_ups`, `delivery_float_ledger`): RLS on, no policy, REVOKE ALL from PUBLIC/anon/authenticated/service_role, then service_role SELECT; events, log, notices and the float ledger are append-only; payout and attempt money facts are immutable and nothing is deleted. New trigger `earnings_payout` (AFTER INSERT on `public.rider_earnings`) makes exactly one payout per earning. 11 `private.wdp_*` SECURITY DEFINER functions (`search_path ''`, schema-qualified), 11 `public.svc_wdp_*` SECURITY INVOKER wrappers (EXECUTE service_role only). One transaction-scoped advisory lock serialises the daily cap and the float reservation; at most one open transfer attempt per payout (unique index). Step-ups reuse `delivery_desk_action` (no CHECK change). No extension call (DB-001/DB-006 not affected). Nothing is paid while `waaiio_delivery_enabled` is false or `PAYSTACK_RIDER_PAYOUT_SECRET_KEY` is missing. Verify block; applies twice with the same result. Rollback: `docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql` (revert the app first; refused while any payout, attempt, event, top-up or ledger row exists or any of the four settings has been changed; restores the exact M603 or M619 `wd_setting_problem` body; proven exact on a replay). Real-PostgreSQL proof: `lib/__tests__/waaiio-delivery-624.pg.test.ts` (full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/624_waaiio_delivery_rider_payouts.json`.

### Reservation — Waaiio Delivery: rider payments made by hand (recorded, confirmed by a second staff member)

| Version | Name | Branch | Status |
|---|---|---|---|
| 631 | waaiio_delivery_manual_rider_payments | claude/waaiio-delivery-manual-rider-pay | Reserved; not applied |

Reserved 2026-12-15 with the coordinator (627 = #1387, 628 and 629 planned for Waaiio Verify, 630 merged). Checked against main through 3d9fe4836 (M630 highest file; M624 merged with #1379), the release lock (`through` 614), every open PR branch (only #1387 adds a migration, 627) and the local worktrees: no other 631 file and no 631 reservation. Owner 2026-12-15 ("Yes, build it"): riders are mostly paid by hand outside Waaiio and recorded afterwards; automatic payouts stay off. Built on M624: `rider_payouts` status CHECK gains `paid_manually` and its wait_reason CHECK gains `manual_reversed` (the only other M624 change: `private.wdp_stop_probe` is re-created with the same attributes so SC3 no longer lists `paid_manually` payouts as unpaid). Three new tables (`rider_manual_payments`, `rider_manual_payment_items`, `rider_manual_payment_closures`): RLS on, no policy, REVOKE ALL from PUBLIC/anon/authenticated/service_role, then service_role SELECT; facts frozen (only the status moves once out of `awaiting_confirmation`), items and closures append-only, nothing deleted. A payment covers whole base earnings net of their corrections, always in full: less is refused; more is allowed only with a reason (Owner Q1 = B, 2026-12-15), the extra stored on its own (`over_minor`, `over_reason`, frozen), bound into the confirmer's step-up, and undone in full by a reversal. A different staff member confirms (CHECK + function); confirmation re-checks under M624's advisory lock and closes the earnings' not-yet-paid M624 payouts as `paid_manually`; it is refused while a payout is sending or unknown, while an M617 hold is uncleared, or when anything changed since it was recorded. A confirmed reversal (recorded and confirmed by two people) moves those payouts to `waiting_check`/`manual_reversed`, never sent automatically. No provider call, no float ledger row. 5 `private.wdmp_*` SECURITY DEFINER functions (`search_path ''`), 5 `public.svc_wdmp_*` SECURITY INVOKER wrappers (EXECUTE service_role only), INVOKER helpers with no app-role EXECUTE. Step-ups reuse `delivery_desk_action` (no CHECK change). DB-001/DB-006 not affected; DB-002: the replaced `wdp_stop_probe` repeats M624's attribute list (SECURITY DEFINER, `search_path ''`) and keeps its grants. Rollback: `docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql` (revert the app first; refused while any manual payment exists; restores M624's two CHECKs and `wdp_stop_probe` exactly; proven exact on a replay). Every CI rollback chain that rolls back M624 now rolls back M631 first and re-applies it last, as do the M599 and M619 real-PG rollback tests. Real-PostgreSQL proof: `lib/__tests__/waaiio-delivery-631.pg.test.ts` (24 tests, full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/631_waaiio_delivery_manual_rider_payments.json`.

### Reservation — business-documents storage read policy

| Version | Name | Branch | Status |
|---|---|---|---|
| 633 | business_documents_read_policy | claude/storage-read-policy-909170 | Reserved; not applied |

Reserved 2026-12-15 with the coordinator (Owner approval 2026-12-16, "Fix properly via PR"). Checked against main through 3d9fe4836 (M630 highest file), the release lock (`through` 614), every open PR (#1400 M631, #1387 M627, #1372 M617/M618; #1399, #1361 and #1323 none), every remote branch (no 632+ file) and the coordinator's reservation of 632: no 633 file and no 633 reservation. Drops the M033 policy `"Allow public reads"` (SELECT on `storage.objects` for role PUBLIC, `bucket_id = 'business-documents'`). The bucket stays `public = true`, so `/storage/v1/object/public/...` file URLs and `getPublicUrl` keep working. "Business owners manage own documents" (M133, own folder), "Service role full access documents" (M133) and the M492 verification guards are unchanged; no replacement policy, no grant, function, table or other bucket change. Every app, admin and edge use of the bucket was checked on main: uploads go to the owner's own folder or use the service role, reads use public URLs or the service role (catalog import, product image import, verification relocation, WhatsApp voice-note upload and signed link). No SECURITY DEFINER function (DB-001/DB-002/DB-006 not affected). A self-check fails the file if the policy or any other bucket-wide read policy for browser roles remains, if the owner or service policy is missing, if the bucket is not public, or if RLS is off. Applies twice with the same result. Rollback: `docs/ops/633-business-documents-read-policy-rollback.sql`. Real-PostgreSQL proof: `lib/__tests__/storage-read-policy-633.pg.test.ts` (11 tests, full replay). Catalog delta: `supabase/catalog-deltas/633_business_documents_read_policy.json`.

### Reservation — private-uploads storage bucket (chat voice notes and public form file uploads)

| Version | Name | Branch | Status |
|---|---|---|---|
| 634 | private_uploads_bucket | claude/private-uploads-634 | Reserved; not applied |

Reserved 2026-12-16 with the coordinator (Owner approval 2026-12-16, "Yes, start it"). Checked against main through 84acaaa91 (M633 highest file), the release lock (`through` 614), every open PR (#1400 M631, #1387 M627, #1372 M617/M618; #1361 and #1323 none), every remote branch (no 634+ file) and the coordinator's reservation of 632: no 634 file and no 634 reservation. Creates the bucket `private-uploads` with `public = false` (an existing row is set back to private) and two policies on `storage.objects`: "Business owners manage own private uploads" (FOR ALL TO authenticated, `bucket_id = 'private-uploads'` and `(storage.foldername(name))[1]` is a business the caller owns, USING and WITH CHECK; the M133 shape, with `(SELECT auth.uid())`) and "Service role full access private uploads" (FOR ALL TO service_role). No policy for anon or PUBLIC: default deny. Where `storage.buckets` has `file_size_limit` and `allowed_mime_types` (hosted Supabase; the M546/M605 guard), sets 16 MB and exactly image/jpeg, image/png, image/webp, image/heic, image/heif, application/pdf, audio/ogg, audio/webm, audio/mp4, audio/mpeg, audio/aac, audio/amr (the app stores plain types only); the self-check verifies them there and a re-run restores them. Objects are stored as `<business_id>/chat-audio/<uuid>.<ext>` (dashboard and customer voice notes; a customer voice note on a shared number goes to `shared/chat-audio/` and is moved into the business's folder when the chat message is stored) and `<business_id>/form-uploads/<token>/<field>-<uuid>.<ext>` (public form uploads: the browser uploads through a server-issued signed upload URL to a `-upload` name; the server reads it back, checks size and content, and renames it; a daily sweep removes unconfirmed or unreferenced uploads after 24 hours). The app stores object paths, never URLs, and signs on read (`/api/chat/audio`, `/api/forms/file`). `business-documents` and every other bucket are unchanged (logos, product, service, staff and seating images, catalog imports and verification documents stay where they are). No function, grant or table change; no SECURITY DEFINER function (DB-001/DB-002/DB-006 not affected). A self-check fails the file if the bucket is missing or public, if any other policy reaches the bucket, if either policy is missing or has the wrong command or role, or if RLS is off. Applies twice with the same result. Release order: M634 before the app (the app writes to the bucket). Existing objects: production has no `chat-audio` or `form-uploads` objects in `business-documents`; older chat rows that hold a URL keep playing it; any staging objects stay in place and can be copied in a follow-up. Rollback: `docs/ops/634-private-uploads-bucket-rollback.sql` (revert the app first; the bucket row and its objects are kept). Real-PostgreSQL proof: `lib/__tests__/private-uploads-634.pg.test.ts` (14 tests, full replay). Catalog delta: `supabase/catalog-deltas/634_private_uploads_bucket.json`.

### Reservation — Waaiio Delivery: manual rider payments follow-up (payout hold, earnings lock, bank reference case)

| Version | Name | Branch | Status |
|---|---|---|---|
| 635 | waaiio_delivery_manual_pay_hold | claude/waaiio-delivery-manual-pay-hold | Reserved; not applied |

Reserved 2026-12-16 with the coordinator (Owner "Fix it next", after #1400 merged as aecb104ea). Checked against main through aecb104ea (M633 highest file), every open PR (#1402 M634, #1387 M627, #1372 M617/M618; #1361 and #1323 none), every remote `claude/*` branch (only `private-uploads-634` adds a 634+ file) and the shared hand-over notes: no other 635 file and no 635 reservation (632 is the coordinator's earlier reservation). Replaces `private.wdp_evaluate` and `private.wdp_due` (M624) so a manual payment waiting for confirmation holds the earning's automatic payout (no status change; cancelling lets it go on), `private.wdmp_decide` (M631) and `private.wdmp_record` (M631) so record and confirm lock the base earnings and their corrections FOR UPDATE (new helper `private.wdmp_lock_earnings(uuid[])`) before `private.wdp_lock()` and before re-checking (one lock order with corrections: earnings, wdp_lock, payouts), and `private.wdmp_record` plus the unique index (`rider_manual_payments_reference` → `rider_manual_payments_reference_ci` on `lower(bank_reference)`) so a bank reference is unique whatever its case. New helpers `private.wdmp_pending(uuid)` and `private.wdmp_lock_earnings(uuid[])` (INVOKER, no app-role EXECUTE). Drift pins on the four replaced bodies. Rollback: `docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql` (run before any M631 or M624 rollback; every CI rollback chain that starts with M631 now starts with M635). Real-PostgreSQL proof: `lib/__tests__/waaiio-delivery-635.pg.test.ts` (20 tests, full replay, CI step "Waaiio Delivery manual pay hold, earnings lock, bank reference case (M635)" with its own rollback proof). Catalog delta: `supabase/catalog-deltas/635_waaiio_delivery_manual_pay_hold.json`.

### Reservation — flip the fair-use reply release gate

| Version | Name | Branch | Status |
|---|---|---|---|
| 683 | reply_fair_use_release_ready | claude/fair-use-release-ready-m683 | Reserved; not applied |

Reserved 2026-12-23. Checked against main through 7c9be0c6f (M681 highest file; M682 reserved by #1538): 683 is free. Replaces the body of `private.reply_fair_use_release_ready()` (M598:309) from `SELECT false` to `SELECT true`, preserving every attribute (SECURITY INVOKER, LANGUAGE sql, STABLE, `search_path = ''` stored as `search_path=""` in proconfig) and ACL. The function lives in `private` with no app-role EXECUTE; the flip unlocks the `reply_fair_use` save at `_save_commercial_config_impl` (M598:871). Alongside the SQL this PR ships TypeScript wiring so the save is actually reachable: `reply_fair_use` is added to `admin/src/pages/PlatformSettings.tsx` `COMMERCIAL_KEYS` (so the commercial editor routes it) and `app/api/admin/platform-settings/commercial/route.ts` `VALIDATION_ERROR_PREFIXES` (so validation refusals surface their reason). The save accepts only the keys `private.reply_fair_use_problem` (M598:313) already validates — no new field keys are introduced in this PR. Replies are already counted when the messaging gate is on (M653:252-282) and were not being charged to any shop while the save was refused; the first save after the flip is operationally required to carry `counting_starts_at` at the start of a FUTURE UTC month or a `soft_until` past month-end, so no shop starts over the limit (release checklist, not enforced by this migration). Drift pin on the M598 body (md5 `3ae94a39ba9f187cd82a90200bb15269` pre-flip or `f7754db18b4915afa6efd55215665840` post-flip) so a re-run is accepted and any other state refuses. Verify block confirms the function returns true after the replace and that attributes were preserved. DB-001/DB-002/DB-006 not affected (no SECURITY DEFINER change, no table/grant/trigger/policy change, no extension). Rollback: `docs/ops/683-release-gate-rb.sql` (restores the M598-shipped `SELECT false` body exactly, verified by md5). Real-PostgreSQL proof: `lib/__tests__/reply-fair-use-release-ready-683-db.test.ts`. CI's M598/M602/M608 rollback chains and the M602/M608 tests also roll M683 back first and reapply it last, keeping existing assertions that depend on `release_ready() = false`.

### Reservation — Waaiio Verify genuine check: phase 1 tables (#1383)

| Version | Name | Branch | Status |
|---|---|---|---|
| 627 | genuine_check_tables | claude/genuine-check-m627 | Reserved; not applied |

Reserved 2026-12-15 for Waaiio Verify phase 1, build plan PR 2 (requirements #1383 r7: S2 data, S5 access, Appendix A access matrix). Checked against main through d766ee6a3 (M625 highest), the release lock (`through` 614), every open PR (#1384 M626, #1380 M622, #1379 M617/M624, #1372 M617/M618) and this registry: no 627 file and no 627 reservation. Re-checked 2026-12-16 after merging main 3376eda08 (M634 highest on main; open PRs #1403 M635 and #1372 M617/M618; lock `through` still 614): 627 is still free. Re-checked again 2026-12-16 after merging main f0ac61571 (M635 highest on main; only open PRs with migrations are #1387 M627 and #1372 M617/M618; lock `through` 614): 627 is still free. Nine new tables in `public`: `genuine_product_lines`, `genuine_upload_batches`, `genuine_item_codes`, `genuine_checker_records`, `genuine_check_events`, `genuine_reports`, `genuine_age_confirmations`, `genuine_line_daily_counts`, `genuine_business_daily_counts`. Each has `business_id` → `businesses` ON DELETE CASCADE; child rows point at their parent through composite `(business_id, …)` foreign keys, so no row can point at another business's line, batch, code or check. Codes are stored only as an HMAC hash, an encrypted copy and a 4-character suffix; checkers only as a hashed phone key (the raw phone is kept on an open report and removed when the report is cleared). A checked code, its batch and a reported check event cannot be deleted (NO ACTION foreign keys from checker records, events and reports); deleting the business still removes everything. Counters are sharded 0–15 per business-local day. Build-contract items C6 and C7 (#1383 comment 7722504268, CQ1 C: no trigger): `genuine_item_codes.state_changed_at` is a stored generated column, always the latest of the flag, review, dismissal and void stamps, which cannot be written directly (it moves whenever a stamp is written, rewritten or cleared), with a partial `(business_id, state_changed_at)` index; a CHECK makes `review_state` name the strictly latest of the set flag, review and dismissal stamps (so a review, dismissal or re-flag that keeps the other stamps must write a newer one), and another makes every stamp finite. Out of reach of a CHECK (it sees only the new row and cannot use the clock): clearing any stamp (un-void, un-flag, un-review, un-dismiss, including reviewed or dismissed to open by clearing that stamp), rewriting any stamp earlier (the void stamp has no ordering against the others), and a stamp set in the future. These are left to each later path PR's own test, as the paths stamp with the database clock (C6 stays open until they merge). Also `(business_id, created_at)` indexes on `genuine_check_events` and `genuine_reports`. `genuine_check_events.inbound_message_id` is required, with a plain unique index (every check is one inbound WhatsApp message, B2/S6), and `genuine_checker_records` has a `(business_id, item_code_id)` index. Access: RLS on, no policy, REVOKE ALL from PUBLIC/anon/authenticated/service_role, then service_role SELECT/INSERT/UPDATE/DELETE only; a verify block checks the final state. No function, trigger, view, extension, or change to an existing object (DB-001/DB-002/DB-006 not affected). Inert: nothing reads or writes these tables until the genuine-check app ships, switched off. Independent of M626. Rollback: `docs/ops/627-genuine-check-tables-rollback.sql` (revert the app first; locks each table, then refused while any of the nine has a row). Real-PostgreSQL proof: `lib/__tests__/genuine-check-tables-627.pg.test.ts` (18 tests, full replay, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/627_genuine_check_tables.json`.

### Reservation — Waaiio Verify genuine check: phase 1 check function and limits (#1383)

| Version | Name | Branch | Status |
|---|---|---|---|
| 628 | genuine_check_function | claude/genuine-check-m628 | Reserved; not applied |

Reserved 2026-12-16 for Waaiio Verify phase 1, build plan PR 3 (requirements #1383 r7: S6, F7–F10a, Q8 A, Q9 A, Q18 A, F25; build-contract items C1, C2, C3, C5, and C6 for the flag and re-flag paths). Checked against main through 3376eda08 (M634 highest file), the release lock (`through` 614), every open PR (#1403 M635, #1387 M627, #1372 M617/M618), every remote branch (no 628 file) and this registry: no 628 file and no 628 reservation. Re-checked 2026-12-16 after merging the updated M627 branch (which brings main f0ac61571, M635 highest; #1403 merged; open PRs with migrations: #1387 M627, #1372 M617/M618; lock `through` 614): 628 is still free. Re-checked again 2026-12-16 after merging main 511045bcf (#1387 merged, M627 on main; M635 highest file; only open PR with migrations is #1372 M617/M618; no remote branch has a 628 file; lock `through` 614): 628 is still free. Needs M627. Six new tables in `public` hold limit state only: `genuine_phone_hours` and `genuine_business_hours` (business-local clock-hour counters), `genuine_notices` (once-per-hour notices per phone key and kind), `genuine_silent_misses` (redelivery receipts for menu messages that matched nothing), `genuine_not_found_ceilings` and `genuine_not_found_ceiling_changes` (a Waaiio admin's per-brand ceiling and its audit). New functions: `private.genuine_check`, `private.genuine_claim_notice` and `private.genuine_set_not_found_ceiling` (SECURITY DEFINER, `search_path` empty), the internal helper `private.genuine_check_answer` (SECURITY INVOKER, no EXECUTE for any role), and the invoker wrappers `public.svc_genuine_check`, `public.svc_genuine_claim_notice` and `public.svc_genuine_set_not_found_ceiling` (EXECUTE for `service_role` only, as M601). `genuine_check` writes M627's item codes, checker records, check events, age confirmations and daily counts; on the ask-code path it reads the promo tables and, for a miss (also when the brand is over its ceiling), inserts one `invalid` row into `promo_verification_attempts`, with `metadata` source `genuine_check` so a redelivery never takes it for a promo claim, under the same advisory lock key as `claim_promo_code` (unchanged). Access: RLS on, no policy, REVOKE ALL from PUBLIC/anon/authenticated/service_role, then service_role SELECT/INSERT/UPDATE/DELETE only; a verify block checks the final state. No trigger, view, extension, or change to an existing function, table or grant (DB-001/DB-002/DB-006: new definers in `private` with an empty `search_path`, client roles cannot execute). Inert: nothing calls these functions until the genuine-check app ships, switched off. Rollback: `docs/ops/628-genuine-check-function-rollback.sql` (revert the app first; refused while a ceiling or ceiling change is recorded; M627 stays). Real-PostgreSQL proof: `lib/__tests__/genuine-check-db-628.pg.test.ts` (25 tests, release-oracle database, PostgreSQL 17). Catalog delta: `supabase/catalog-deltas/628_genuine_check_function.json`.

### Reservation — Waaiio Verify genuine check: retired bot codes (#1383)

| Version | Name | Branch | Status |
|---|---|---|---|
| 637 | retired_bot_codes | claude/genuine-check-m629 | Reserved; not applied |

Reserved 2026-12-17 by the coordinator after two independent CTO architecture reviews (PR #1408 comment 7825990382). Replaces unmerged number 629, which was below the existing release lock/catalog observation. No historical migration was changed. Current protected main `eaa8d07e820e3c2578549254145e78efa94aafd5` includes M636; 637 is reserved for this PR. Requirements #1383 r7 S9, Q7 A, C4. Creates `retired_bot_codes` with canonical uppercase primary key, nullable business FK ON DELETE SET NULL, and retirement date. Enables RLS with no policies, revokes all grants from PUBLIC/anon/authenticated/service_role, grants service_role SELECT only. Two private SECURITY DEFINER triggers with empty search_path and no application EXECUTE grants: business INSERT/UPDATE denies reuse case-insensitively and freezes bot_code after the first batch (including NULL ownership); the batch BEFORE INSERT takes the same business row lock and reserves the non-null current code. Both paths then take the same upper-case per-code advisory transaction lock; the batch refuses case variants held by another live business. Existing batches are backfilled idempotently and conflicts fail closed. The existing case-sensitive businesses uniqueness rule is unchanged. Code claiming/actual code changes and every batch insert require READ COMMITTED for lock-then-check semantics; unrelated writes are unaffected. Transaction has bounded lock_timeout. Application retirement lookups cover web provisioning, public and admin availability including admin pre-invite validation, and WhatsApp Flow allocation. Rollback: docs/ops/637-retired-bot-codes-rollback.sql (refuses if any permanent reservation exists). Real-PostgreSQL 17 proof: lib/__tests__/retired-bot-codes-637.pg.test.ts (46 cases, full replay). Catalog delta: supabase/catalog-deltas/637_retired_bot_codes.json.

### Reservation — Web shop bank transfer: inert managed tender authority (#1201)

| Version | Name | Branch | Status |
|---|---|---|---|
| 640 | web_bank_tender_authority | codex/web-bank-tender-640 | Reserved; not applied |

Reserved by the coordinator on 2026-12-18 (#1201 comment 7840314404) after M638 protected main ab47260ed3e6bf4dcf6618633500612c8ceeec16 passed and open migration reservation M639 was checked. Stage A installs owner-only managed order/tender identity, immutable offers, card attempts and audit, scoped compatibility guards and the exact prior legacy RPC authority. M636 legacy token association is isolated atomically for managed orders. The first bank deadline is fixed at 24 hours and an explicitly authorized pre-proof switch back to card receives at most 30 minutes capped by that original deadline (#1201 comment 7840469616); no new offer or retry extends the hard deadline. Offer references are unique in the transfer authority; a collision aborts the whole transaction, leaving a bounded same-revision retry safe with a new reference. No service or browser mutation/admission grants, no public admission RPC, no accepted-proof authority, no provider calls or new payment/fee custody. Managed admission retains existing active web-shop/ordering and country eligibility (Stripe/Paystack, no GH; bank NG/NGN only), matches the confirmed checkout auth identity, and rechecks the country gateway/currency before dispatch. The current active category template supplies the zero-public-configured-row DB fallback, excluding the admin-managed genuine_check row whether enabled or revoked and retaining every disabled public row as configured, matching Verify PR5. Missing/malformed mapping fails closed for managed activation, pending exact app legacy-category compatibility proof. Dispatched untaxed attempts cannot release based on raw payment status or gateway labels; the later verified immutable provider observation authority is required. The existing canonical taxable release ledger is retained. Ordinary WhatsApp and unmanaged web card paths retain their existing authority. Six legacy RPC bodies preserve prior ACL, ownership, search path and behavior outside managed orders. Rollback: docs/ops/640-web-bank-tender-authority-rollback.sql (later dependencies first, only while inert; refuses any durable managed data). M606/M595 historical rollback proof first removes the empty M640 dependency and retains original comparisons. Named real PG17 proof: lib/__tests__/web-bank-tender-640.pg.test.ts (32 cases, full replay and exact receipt). Catalog delta: supabase/catalog-deltas/640_web_bank_tender_authority.json (generated and reviewed by exact-head oracle before merge; ordered M639 predecessor required).

### Reservation — Waaiio Verify code batch authority (#1383 PR6)

| Version | Name | Branch | Status |
|---|---|---|---|
| 641 | genuine_code_batch_authority | codex/verify-pr6-batch-authority-641 | Reserved; local build; not applied |

Owner approved reservation on 2026-12-18; coordinator recorded #1383 comment 7842645364 against protected `eb96767839b099637ee1f22c98472f815143d842` and checked open reservations M639 (voice) and M640 (web bank), which precede M641. Requirements #1383 r7 F2–F4a/S4/S5/S13, Q2 B/Q3 B/Q9 A/Q11 A/Q21 A/Q26 A and Owner-authorized current-owner historical export. Adds inert line precision and admission generation, batch completion sequencing, reserved/committed capacity, fenced hash-only validation and insertion (including generated candidate promo collision retries), resumable cleanup, bounded void fanout, and ownership-revision-fenced current-owner historical export membership/audit, along with private import/export storage buckets. All new database mutation/read functions and tables are owner-only, with no application admission grants; existing M627/M628 grants remain in place until the separate dual-domain migration and application review. Requires M627/M628/M637 and empty Verify inventory; existing inventory or storage requires separate review. No provider access or activation. Rollback `docs/ops/641-genuine-code-batch-authority-rollback.sql` refuses durable state or later authority and must precede M637, M628 and M627 rollback. Older named tests retain their counts/assertions and remove only the empty M641 dependent layer in their isolated clones. Named full-replay PG17 suite `lib/__tests__/genuine-batch-authority-641.pg.test.ts` requires 27 passed, zero skips; evidence and generated catalog delta are pending disposable CI on the reviewed ordered head. No prior migration or catalog delta rewritten.

### M642 — genuine_check_v2_authority

| Migration | Purpose | Branch | Status |
|---|---|---|---|
| 642 | genuine_check_v2_authority | codex/verify-v2-authority-642 | Reserved; local build; not applied |

Owner approved M642 reservation; coordinator recorded #1383 comment 7846792196 after fresh collision scan at protected `a1d25b2cda708678d264fc5798bb67c9003292d6`. Separates genuine and promo digests with a distinct v2 pair, retires both M628 service-callable signatures without replacing their bodies, and checks current managed entitlement and completed M641 generation. Existing replay, promo claims, notices, admin ceiling and counter rules retained. Owner-only durable v2 usage marker is written before fresh check mutation or managed line/batch admission; no app/worker activation. Rollback `docs/ops/642-genuine-check-v2-authority-rollback.sql` requires removed app dependencies and empty unused Verify state, refuses durable provenance and preserves admin settings and ordinary promo attempts. Historical M627/M628/M637/M641 tests retain their counts/assertions at their exact boundaries by removing the empty dependent M642 layer first. New full-replay PG17 suite `lib/__tests__/genuine-check-v2-642.pg.test.ts` requires 30 passed and zero skips; exact artifact and ordered M639/M640/M641 replay remain pending. No prior migration or catalog delta rewritten.


### Reservation — shared-number voice admission (#1414)

| Version | Name | Branch | Status |
|---|---|---|---|
| 643 | voice_shared_admission | codex/voice-shared-admission-643 | Reserved; not applied |

Reserved 2026-12-18 by Owner approval in #1414, comment 7846796035. Requires M493/M567 shared conversation authority and M639 voice admission; ordered after the separately reserved M642. Adds the nullable, positive shared binding revision to the existing attempts table and a private durable use marker. Existing dedicated RPC signatures and grants are preserved. New shared service RPCs require the verified claim, same-channel receipt, exact active business/session/binding, and current session version before media and every dispatch boundary. They reuse the same M639 lock, rate, budget and merchant quota. The service-only shared voice escalation entrypoint rechecks the binding in the same transaction as M302's existing atomic human handoff. Owner-only internal functions and marker deny application-role writes. No historical migration was edited. Rollback: `docs/ops/643-voice-shared-admission-rollback.sql` (unused-only, retains prior dedicated history); M639 rollback requires M643 removed first. PostgreSQL 17 named suite: `lib/__tests__/voice-shared-643.pg.test.ts` (28 cases, including malformed pending STOP and PIN channel metadata, marker-only saved-card PINs and pinned atomic human escalation). Catalog delta: `supabase/catalog-deltas/643_voice_shared_admission.json`. Release and actual provider certification remain separately approved gates.

### 644 — Web bank proof and exact provider terminal authority (#1201)

| Version | Name | Branch | Status |
|---|---|---|---|
| 644 | web_bank_proof_authority | codex/web-bank-proof-authority-644 | Reserved; not applied |

Reserved by the coordinator on 2026-12-18 (#1201 comment 7847841652). Depends on M640; M641–M643 reservations are independently assigned and ordered integration is required. Inert migration B creates owner-only private verified receipt/recovery, bank proof/upload, audited current-owner proof resolution and explicit post-payment fulfillment decision, late direct-funds disposition and exact provider account/reference/terminal observation authority. A separate private proof bucket sets 10 MiB and JPEG/PNG/WebP/HEIC limits where Storage exposes these configuration columns, with a restrictive browser-denial policy and immutable admitted object guard. Proof acceptance is bounded by the original immutable bank deadline, with exact replay and a single notification intent. Upload reservations and validation leases clamp to the original deadline. Proposed technical limits: three uploads per offer, six per order, six per customer per shop per hour, twenty per sender hash per shop per hour, and two hundred per shop per hour; upload intent up to 15 minutes, validation lease up to 5 minutes. Actual upload/decoder, signed URL and provider adapter acceptance remain separate. No accepted-evidence deletion, automated orphan cleanup, application admission or provider certification. Existing connected provider split and platform-held manual settlement routes remain unchanged; direct bank merchant confirmation is a separately recorded zero-fee direct payment through canonical tax/stock/promo authority. The M376 invoker fee guard retains its existing attributes and all fee invariants, with a narrowly verified, accepted-proof transition for M532 managed web direct tax confirmation; ordinary provider transitions remain unchanged. The existing merchant fulfillment decision uses a bounded managed-only authority, restoring stock/promo once on rejection and preserving the direct payment winner; a taxed merchant refund obligation reserves canonical M532 full line allocation and commits the same non-provider obligation inside the transaction. Ordinary M479 nonmanaged approvals and rejections remain unchanged. The proof storage guard and bucket configuration require explicit verification in the migration gate because the existing catalog scope records Storage policies but does not enumerate these Storage objects. Rollback: `docs/ops/644-web-bank-proof-authority-rollback.sql` (refuses durable managed/proof/provider use or later admission; before M640 rollback). Named real PG17 proof: `lib/__tests__/web-bank-proof-644.pg.test.ts` (41 cases, exact zero-skip receipt enforced in CI). Generated local PG17 catalog delta: `supabase/catalog-deltas/644_web_bank_proof_authority.json` (245 changes; ordered M641–M643 replay and review still required). Historical tests retain assertions on their own exact predecessor clones. No migration application to staging or production, provider operation or release is authorized by this source record. Owner-approved unapplied migration correction (2026-12-19): staging preflight found an explicit default-equivalent fee-policy invoker ACL. Both migration and rollback validate the exact resolved ACL including grantors, grantees, privileges and grant options; canonical catalog object digests are unchanged. Historical reviewed migration SHA-256 `132fd2388227b5a15f2845be5b8cf6998c3c4f573464bef139397dd3eeac1c46`, corrected `8adac18a31f462af25b0da6ccd556a2908e34d961ef3d5a43bfdc1d15efbc1c6`; historical rollback SHA-256 `b8d46129832b2cf33fa0956d7ebf8ba289a0f691c9d5a073e6c151675e669541`, corrected `226f799e49ff05ae9fe2bcedca0729b06a58577adab94ac7c54da0dbe85e6c39`. Both environment ledgers had zero M644 entries before the correction. Separate staging and production approval remains required.

### M645 — genuine_service_authority

| Migration | Purpose | Branch | Status |
|---|---|---|---|
| 645 | genuine_service_authority | codex/verify-service-authority-645 | Reserved; local build; not applied |

Owner approved M645 reservation; coordinator recorded #1383 comment 7848645274 after a fresh collision scan. Depends on M641 and M642, with ordered M643 and M644 reviewed separately. Adds named service-only invoker/definer pairs for scoped merchant inventory access, admission, upload identity, immediate void, historical export and fenced job workers. Replaces the three M627 direct inventory table grants with scoped service authority, with no direct job table privileges or M641 private function grants, no app or feature activation. A durable upload-token validity envelope defers terminal storage cleanup until signed upload replay can no longer create an orphan, and version/digest/size accompany finalized uploads. Historical export requires the current owner and committed link audit plus post-sign recheck. Rollback docs/ops/645-genuine-service-authority-rollback.sql requires empty unused Verify authority and removed app dependencies. The existing M627/M628/M637/M641/M642 historical tests retain exact counts and assertions, with only empty M645 removed from their isolated clones first. New named full-replay PG17 suite lib/__tests__/genuine-service-authority-645.pg.test.ts requires 19 tests passed, zero skips. Catalog delta and ordered replay are subject to exact CI evidence. No prior migration or catalog delta rewritten.

### M646 — genuine_worker_checkpoints

| Migration | Purpose | Branch | Status |
|---|---|---|---|
| 646 | genuine_worker_checkpoints | codex/verify-worker-checkpoints-646 | Reserved; local build; not applied |

Owner approved M646 reservation, recorded #1383 comment 7849445352. Depends on M645. Adds bounded validation scan checkpoints, exact rejected-row counts and first 100 ordered slugs, both source digest checkpoints, final promo conflict attribution, immutable resumable export manifest and independent full-object digest checkpoints. New batch admission requires the exact canonical stored bot code, while historical replay remains available. Private export and signed-import cleanup duties persist when the parent is deleted, with lease/grace fencing and actual provider cleanup acknowledgements required. Exposes only named service-only pairs and closes superseded worker authority; leaves other service and historical migrations unchanged. Rollback docs/ops/646-genuine-worker-checkpoints-rollback.sql requires unused inactive authority and removed app dependencies, restores only the superseded grants. Existing M627/M628/M637/M641/M642/M645 named tests run unchanged at their historical boundaries after empty M646 rollback. New named full-replay PG17 suite lib/__tests__/genuine-worker-checkpoints-646.pg.test.ts requires 26 passed, zero skipped. No provider certification, activation or live changes.


### 647 — Web bank scoped service facade (#1201)

| Version | Name | Branch | Status |
|---|---|---|---|
| 647 | web_bank_service_authority | codex/web-bank-service-authority-647 | Reserved; not applied |

Reserved by the coordinator on 2026-12-18 (#1201 comment 7849448885). Depends on M640 and M644. Installs 28 narrowly named service invoker/private definer pairs and five private tables without browser or raw service table grants. The owner-controlled admission singleton defaults to false. Placement and receipt issuance are atomic; recovery uses an independently scoped fresh OTP, and receipt access and all customer mutations bind the exact merchant and order. Bank proof, current-owner decisions and existing historical receipt recovery remain available independently of new admission. Card preparation binds the canonical payment reservation, fee and immutable typed custody route in one transaction. Dispatch requires the exact current route, and provider responses or independently verified recovered references bind only the dispatched attempt. Uncertainty remains fenced; verified terminal evidence and canonical released-tax authority retain their respective existing requirements. Managed direct-payment generic refund reservation is refused; the original audited merchant obligation and canonical taxable line allocation remain intact. Separate bounded safe-close card and bank candidate selections apply the current order, reservation and competing-payment fences before their limits. The reconciliation lane preserves provider-checked legacy cleanup and exposes only blocked managed identities, with a durable `(deadline, order_id)` cursor across ticks and restart after an empty page. Locked release and close operations always recheck authority. Notification leasing avoids exposing proof content. Actual trusted application integration, provider account verification, provider certification, proof retention classification and activation require separate work and approvals. Rollback: `docs/ops/647-web-bank-service-authority-rollback.sql` (inert, empty managed state only; must precede M644). Named PG17 suite: `lib/__tests__/web-bank-service-647.pg.test.ts` (29 cases, exact zero-skip receipt enforced in CI). Catalog delta: `supabase/catalog-deltas/647_web_bank_service_authority.json`. Ordered M641–M646 integration and independent source reviews remain required before merge.

### M648 — genuine_invalid_record_checkpoint

| Migration | Purpose | Branch | Status |
|---|---|---|---|
| 648 | genuine_invalid_record_checkpoint | codex/verify-invalid-record-checkpoint-648 | Reserved; local build; not applied |

Owner approved M648 reservation, recorded #1383 comment 7850747214. Depends on M646. Adds finite, raw-free invalid-CSV discard checkpoints across worker leases, bound to exact source identity, committed record start and partial offset/state. A known record boundary commits exactly one existing validation error ordinal before clearing the checkpoint; an unclosed terminal structure fails distinctly without claiming additional records or a complete boundary. Closes the superseded context, validation and finish service authority while preserving other M646 operations. Rollback docs/ops/648-genuine-invalid-record-checkpoint-rollback.sql requires unused inactive authority and removed application dependencies. Existing M627/M628/M637/M641/M642/M645/M646 named tests run unchanged at their historical boundaries after empty M648 rollback. New named full-replay PG17 suite lib/__tests__/genuine-invalid-record-checkpoint-648.pg.test.ts requires 13 passed, zero skipped. Global rollout control will be separately gated by M649; no activation, provider certification or live changes.

### M649 — genuine_rollout_maintenance

| Migration | Purpose | Branch | Status |
|---|---|---|---|
| 649 | genuine_rollout_maintenance | codex/verify-rollout-maintenance-649 | Reserved; local build; not applied |

Owner approved M649 reservation in sequence after M648, recorded #1383 comment 7850747214. Depends on M648. Adds a private global rollout singleton default off, owner-only audited transition, shared transactional fence ahead of Verify producing authorities, and maintenance-only selectors for genuinely expired or ineligible jobs. Valid jobs pause until resume or their existing deadline, with bounded stale lease handling. Already-committed voids, private cleanup and orphan reconciliation continue. New work, publication and signed-link confirmation require enabled state; previously delivered bounded links retain their existing expiry. Separates prepared and dispatched export attempts with immutable dispatch-version and receipt authority; known private provider responses can be recorded while paused without permitting append or publication. Unknown attempts stay non-retryable, and cleanup uses the actual dispatched timestamp. Closes superseded service check, producer and worker authority while preserving historical reads, existing admin notice/ceiling and cleanup operations. Rollback docs/ops/649-genuine-rollout-maintenance-rollback.sql requires pristine inactive unused authority and removed application dependencies. Named real PG17 suite lib/__tests__/genuine-rollout-maintenance-649.pg.test.ts requires 25 passed, zero skipped. Historical M627/M628/M637/M641/M642/M645/M646/M648 tests retain exact boundaries after empty M649 rollback. No activation, app setter grant, provider calls or live changes.


### 650 — Web bank temporary proof maintenance and closed-offer history (#1201)

| Version | Name | Branch | Status |
|---|---|---|---|
| 650 | web_bank_proof_maintenance | codex/web-bank-proof-maintenance-650 | Reserved; not applied |

Owner-authorized coordinator reservation 2026-12-18, #1201 comment 7851180578. Depends on M647. Adds four scoped service invoker/private definer pairs and a private durable signed-upload envelope/cleanup lease table. Exact new admit replaces the old service admit pair. Current-owner closed-offer history exposes bounded disposition records and received remainder; original custody and mutations unchanged. Temporary object removal only after original intent, provider envelope and grace, and validation lease expiry; exact live claim and service Storage identity required, all updates and linked accepted proof deletion remain denied. Only authenticated provider absence and matching metadata absence allow exact lease completion; actual provider semantics remain separately certified. Accepted proof retained under approved payment-record policy; accepted expiry lifecycle is separate. Pristine rollback restores old service grants and storage guard, refuses durable use or later authority. Named PG17 suite `lib/__tests__/web-bank-proof-maintenance-650.pg.test.ts` expects 13/13, zero skips, exact SHA receipt; catalog `supabase/catalog-deltas/650_web_bank_proof_maintenance.json`. Ordered integration, both independent reviews and Owner gates pending.


### 651 — Web bank managed provider credential fence (#1201)

| Version | Name | Branch | Status |
|---|---|---|---|
| 651 | web_bank_provider_credential_fence | codex/web-bank-provider-credential-fence-651 | Reserved; not applied |

Owner-authorized coordinator reservation 2026-12-18, #1201 comment 7851180578. Depends on M647/M650. Adds opaque database-generated credential-row revision, private attestation record and three service invoker/private definer pairs. Exact preauthenticated typed custody route and credential revision checked under the existing order/accounting and routing row locks before preparation and dispatch. Prior prepare, dispatch and context pairs retired. Existing preparation and dispatch payment/fee/tax/stock mutations unchanged; historical provider recovery and terminal authority remain bound to original stable account and exact provider evidence. Frozen existing launch fee projected in scoped context. Pristine rollback restores prior service grants and refuses durable card attestation or later authority. Named PG17 suite `lib/__tests__/web-bank-provider-credential-fence-651.pg.test.ts` expects 14/14 zero skips, exact SHA receipt; catalog `supabase/catalog-deltas/651_web_bank_provider_credential_fence.json`. App integration, actual provider certification and Owner approval required separately.

### Reservation — Verify reciprocal VERIFY keyword exclusion (#1383)

| Version | Name | Branch | Status |
|---|---|---|---|
| 652 | genuine_verify_keyword_exclusion | codex/verify-keyword-exclusion-652 | Reserved; not applied |

Owner authorized reservation #1383 comment 7851457568 after checking 1,106 unique remote trees and 55 worktrees. Requires disabled M649 rollout. Q23 guards the exact VERIFY keyword across promo, keyword campaigns, custom flows and bot keyword scopes against effective managed Verify, including category changes and direct capability writers. Relevant transactions acquire a shared exclusion discipline with bounded retry, without changing ordinary keyword matching or other capability behavior. Rollback removes only the new guards when Verify is off and ungranted; M652 precedes M649 rollback. Install and rollback lock the disabled M649 singleton before domain locks and hold it through commit. Named full replay PostgreSQL17 suite `lib/__tests__/genuine-verify-keyword-exclusion-652.pg.test.ts` (18 cases, zero skips), generated catalog and ordered CI required. No activation or live operation.

### M653 — genuine_check_billing_purpose

| Migration | Purpose | Branch | Status |
|---|---|---|---|
| 653 | genuine_check_billing_purpose | codex/verify-billing-653 | Reserved; local build; not applied |

Owner authorized Q17 B reservation #1383 comment 7852473427 on 2026-12-18, after checking 1,109 unique remote branch trees and 59 worktrees. Requires M649 disabled rollout. Adds one immutable, service-only WhatsApp reply purpose, `genuine_check`, to M598's CHECK and exact M608 exempt classification, matching the typed purpose and daily reply guard. Trusted Verify attempt insertion requires the global rollout ON and a business-scoped service reply, with mandatory successful attempt recording regardless of the ordinary recording switch. Existing merchant payer and service, payment, refund, trial and warning authorities are preserved. Service-only read-only readiness RPC is a routing hint, while each authoritative write remains fenced. No result counters or external invoicing changed. Rollback `docs/ops/653-genuine-check-billing-purpose-rollback.sql` requires disabled rollout and no historical Verify attempts, and precedes M649 rollback. Real PostgreSQL 17 suite `lib/__tests__/genuine-check-billing-653.pg.test.ts` expects 20 passed and zero skips. The immutable per-attempt claim and one-shot transactional dispatch marker require enabled rollout at the final pre-emission transition; the dedicated exact-claim compensation records an abandoned attempt and safely releases an unused reservation without claiming a provider failure. Historical fair-use and Verify tests keep their original assertions and exact counts on isolated clones. No live application, activation, provider operation or release.

### M654 — genuine_report_authority

| Migration | Purpose | Branch | Status |
|---|---|---|---|
| 654 | genuine_report_authority | codex/verify-report-authority-654 | Reserved; local build; not applied |

Owner approved #1383 comment 7852654888 following the collision scan of 1,110 unique remote branch trees and 60 worktrees. Depends on M649; M652 and M653 ordered separately. F12/Q4 B/Q5 A: exact tenant/event/phone key eligibility, service-only report status and submission, one report per phone/code with atomic daily counters and no change to billable checks. Revoke direct report table grants; subsequent read/reveal/retention authority is reviewed separately. Requires disabled rollout for installation. Guarded rollback requires disabled state and no report history. Named full-replay PG17 suite `lib/__tests__/genuine-report-authority-654.pg.test.ts` requires all 12 passed, zero skips and exact SHA receipt; generated catalog `supabase/catalog-deltas/654_genuine_report_authority.json`. Historical Verify suites remove the pristine dependent layer first. No activation, public code publication or live change.

### Reservation — Verify dashboard and privacy authority (#1383)

| Version | Name | Branch | Status |
|---|---|---|---|
| 655 | genuine_dashboard_authority | codex/verify-dashboard-authority-655 | Reserved; not applied |

Owner authorized reservation #1383 comment 7852654888. Depends on M654 scoped report authority and disabled M649 rollout. Exact tenant/role scoped masked dashboard, audited current-contract contact reveal, flag review/dismiss, audited masked export, admin monthly counts and ceiling, daily 24-month report clearing and age expiry, and owner dashboard flag and daily local-time digest authority. No provider call or activation. Enterprise retention overrides require separately documented contract authority. Named PostgreSQL17 suite (16 tests, zero skips) and exact generated catalog required.

### Reservation — Verify hourly ceiling notifications (#1383)

| Version | Name | Branch | Status |
|---|---|---|---|
| 656 | genuine_ceiling_alerts | codex/verify-ceiling-alerts-656 | Reserved; not applied |

Owner authorized reservation #1383 comment 7853620288 after 1,114 unique remote trees and 65 worktrees were checked. Depends on M655 and disabled M649 rollout. Captures only the first canonical M642 ceiling claim per tenant/local-hour, creates one shared protected dashboard alert and two durable owner/platform-inbox email jobs. Exact current owner and notification preferences, active grant and rollout, one-time dispatch and receipt fencing; no replay of uncertain delivery or past hours. Named full replay PostgreSQL17 suite (13 cases, zero skips); no provider send or activation.


### Reservation — Titan dedicated virtual accounts, Stage 1 (#1465)

| Version | Name | Branch | Status |
|---|---|---|---|
| 658 | titan_dva_foundation | codex/titan-dva-stage1 | Proposed replacement; local only; not applied |
| 659 | titan_dva_verified_receipts | codex/titan-dva-stage1 | Proposed replacement; local only; not applied |
| 660 | titan_dva_apply_authority | codex/titan-dva-stage1 | Proposed replacement; local only; not applied |
| 661 | titan_dva_finalization_claim | codex/titan-dva-stage1 | Proposed replacement; local only; not applied |
| 662 | titan_dva_payable_exclusion | codex/titan-dva-stage1 | Proposed replacement; local only; not applied |
| 663 | titan_dva_refund_ledger | codex/titan-dva-stage1 | Proposed replacement; local only; not applied |
| 664 | titan_dva_notice_authority | codex/titan-dva-stage1 | Proposed replacement; local only; not applied |
| 665 | titan_dva_staging_administration | codex/titan-dva-stage1 | Proposed replacement; local only; not applied |

Owner-authorized reservations in #1465, including comment 7875699675 for M658–M660 and comment 7875986920 for M661–M664. M657 was subsequently allocated to service categories. The proposed replacement range M658–M665 is pending Owner reservation confirmation; the previous reservation remains historical. SQL identifiers and predecessor-fingerprint-bearing bodies retain their original versioned names. The eight migrations install the default-disabled account, verified receipt, order matching, finalization, payable filtering, refund ledger, notices, and staging administration in order. The test-mode activation path is isolated from live provider authority; outstanding late-refund accounting and provider certification remain rollout prerequisites. Existing payment routes remain supported. Rollback is limited to inactive unused authority. Disposable PostgreSQL 17 tests, exact catalog deltas, independent reviews, and later environment approvals are required.

### M670 — Titan account-ready notification authority

Owner-authorized in #1465 (reservation comment 7899218213). Adds durable, service-only notification intent and dispatch authority for the Titan test pilot. Default-disabled and additive. The original account creation, consent and exact merchant channel retain authority. Pristine rollback only, using `docs/ops/670-titan-dva-account-ready-rollback.sql`. Once any notification history exists, retain the schema and keep notification dispatch disabled if rollback is necessary. Exact catalog delta, disposable PostgreSQL tests, independent reviews and environment approval required.

### Reservation — Waaiio Verify enterprise group storage (#1385)

| Version | Name | Branch | Status |
|---|---|---|---|
| 681 | genuine_group_tables | claude/verify-enterprise-addendum-517d57 | Reserved; local build; not applied |

Slice A1 of the approved #1385 addendum build plan (issue comment 7978032885), under the Owner's acceptance of EQ1–EQ23 and the CTO's CQ1 = C. Number checked at reservation time against `scripts/release-v3/lock.json`, every open PR and every unmerged remote branch: `main` was at 678, 679 is the Owner's reserved card-payment number and 680 belongs to open PR #1534.

Storage only: eight `private` tables for groups, the contract list, members, links, add-on switches, the global results-feed switch, the group audit trail and group notices. No function, no trigger, no route, no activation, and no change to any phase 1 or promotion object. Every privilege is revoked, `service_role` included, so later addendum migrations' versioned authority functions are the only way in (the M645/M654/M655 pattern). Requires the M649 rollout disabled and the M654/M655 scoped authority present. Rollback is pristine-only via `docs/ops/681-genuine-group-tables-rollback.sql` (refused once any group row exists). Named full-replay PostgreSQL 17 suite `lib/__tests__/genuine-group-tables-681.pg.test.ts` (17 tests, zero skips) with its own catalog-oracle step, whose body is in `scripts/ci-verify-m681-group-storage.sh` because `.github/workflows/ci.yml` is within ~2 KB of GitHub's hard 500 KB workflow-file limit, and rollback proof; generated catalog delta `supabase/catalog-deltas/681_genuine_group_tables.json`. No activation and no environment application.

### Reservation — Waaiio Verify enterprise group authority (#1385)

| Version | Name | Branch | Status |
|---|---|---|---|
| 682 | genuine_group_authority | claude/verify-addendum-a2-authority | Reserved; local build; not applied |

Slice A2 of the #1385 addendum build plan, as corrected in issue comment 7991797933: A1 ships the storage and A2 carries both the authority functions and the SEC-005 step-up actions. The number was assigned by the coordinator, which verified independently that `origin/main` tops out at 680, that 681 is held by PR #1537 and that 682 is unclaimed across every local and remote ref, every worktree and every open PR; no session reserves its own number.

Functions only: five internal helpers granted to no role, and thirteen `private` `SECURITY DEFINER` actions with their `public.svc_*` `SECURITY INVOKER` wrappers, each with `search_path=''`, owned by `postgres`, revoked from every role and then granted EXECUTE to `service_role` alone (A6.4, DB-001, DB-002). No table, no trigger, and no change to any existing function. Every function refuses while the M649 rollout is off. The one shared object touched is `admin_step_up_authorizations_action_type_check`, restated from its exact final state behind M617's md5 drift guard (pinned md5 `0c9efa7656168d41bb5d6370c61e771a`) with two names added, `genuine_group_member_invite` and `genuine_group_close`; r6's third action is deliberately absent because the Owner's EQ1 A leaves no route that activates a link without the brand's own approval. Requires M681's eight tables with their privileges still fully revoked, and the M641/M649/M655 Verify helpers. Rollback is pristine-only via `docs/ops/682-genuine-group-authority-rollback.sql`, which also restores the step-up CHECK and proves the restoration by md5. Named full-replay PostgreSQL 17 suite `lib/__tests__/genuine-group-authority-682.pg.test.ts` (28 tests, zero skips) with its own catalog-oracle step, body in `scripts/ci-verify-m682-group-authority.sh`, and a rollback-exactness proof; generated catalog delta `supabase/catalog-deltas/682_genuine_group_authority.json`. No activation and no environment application.

### Reservation — Waaiio Verify warranty and registration storage (#1383)

| Version | Name | Branch | Status |
|---|---|---|---|
| 684 | genuine_warranty_storage | claude/verify-warranty-phase2-cc34af | Reserved; local build; not applied |

Phase 2 slice 1 of the approved #1383 requirements r7 (plan comment 7978325334, contract 7991807437), under the Owner's B/F approval and answers Q10 A, Q12 A and Q13 A. The number was handed out by the coordinator rather than self-reserved, after a check against `origin/main`, every remote ref, every worktree and every open PR: `main` topped out at 683, and nothing anywhere claimed 684. A number in a note is not a reservation — it is only held once the migration file exists on a pushed branch — and this slice lost 683 to a merge while it waited.

Storage and writer authority only. Adds `warranty_enabled`, `warranty_months` and `warranty_privacy_url` to `public.genuine_product_lines` under a new `genuine_line_warranty_684` CHECK, leaving M641's `genuine_line_authority_641` untouched; adds `public.genuine_warranty_registrations`, adapted from `public.genuine_reports` (permanent `phone_key` beside a clearable raw phone, name and email, so Q10 A retention drops the identifying columns and keeps the row), RLS enabled and deliberately **not** forced, matching the five phase 1 `public.genuine_*` tables, because forcing it would subject the owner to RLS as well and, with no policy, block the owner's own `SECURITY DEFINER` writers, which are the only way in; the self-verification asserts `NOT relforcerowsecurity`. No policy, every privilege revoked including from `service_role`; and adds a warranty-aware writer generation `private.genuine_create_line_684` / `genuine_edit_line_684` behind the fence pair `private.genuine_service_*_line_684` and the `public.svc_genuine_*_line_684` INVOKER wrappers, EXECUTE to `service_role` alone.

The M649 line writers are deliberately **left in place and still granted**. The app still calls `svc_genuine_create_line_649` and migrations land ahead of their app code, so revoking here would strand merchant product-line writes for the whole span between slices. The revoke — and the matching re-grant in its rollback, the pattern `docs/ops/649-genuine-rollout-maintenance-rollback.sql` establishes with its 34 restored grants — belongs to the slice that moves the caller.

No route, no activation, no customer-facing or merchant-facing behaviour, no change to the phase 1 check function, counters, limits, replay or billing. Requires the M649 rollout durably disabled; refuses to install otherwise. Six predecessor functions are pinned by `prosrc` SHA-256, `pg_get_functiondef` md5, `proacl`, `proconfig`, owner, `prosecdef` and `provolatile`, so the oracle replay fails rather than installing over a moved target. Rollback `docs/ops/684-genuine-warranty-storage-rollback.sql` restores no grant, because this slice takes none away. Named full-replay PostgreSQL 17 suite `lib/__tests__/genuine-warranty-684.pg.test.ts` (13 tests, zero skips, passing locally on PostgreSQL 17.12). That suite runs in CI as the "Verify M684 Waaiio Verify warranty storage (real PostgreSQL 17)" step of the catalog-oracle job, which runs `scripts/ci-verify-m684-warranty-storage.sh` and fails unless 13 tests pass with zero skips, then proves the rollback across three oracle clones over six catalog queries. It is excluded from the Main App and P0 runners, which clone a clean template rather than a migration-replayed database. `.github/workflows/ci.yml` is 433,164 bytes against GitHub's hard 512,000-byte cap, leaving 78,836 bytes; above that cap GitHub runs no job at all. The migration is additionally verified on every run by the oracle bootstrap, which applies it under `ON_ERROR_STOP=1`, and by the generic "Regenerate and compare catalog deltas" step. No activation and no environment application.

### Reservation — bank-transfer sales recorded in major units

| Version | Name | Branch | Status |
|---|---|---|---|
| 694 | bank_transfer_sale_major_units | claude/serene-liskov-d6e584 | Reserved; not applied |

Reserved by the coordinator 2026-12-25 (692 belongs to PR #1564 and 705 to PR #1565 — #1565 was renumbered from 693 to 705 after 694, 700 and 701 merged above it; the pricing work continues from 695). Checked the same day against `main` through M692 (31ea0b4cb), every remote branch and the open PRs: no 694 file. Re-declares `public.confirm_nonorder_transfer_atomic(uuid,uuid,uuid,boolean)` from its exact M589 definition (drift guard on the `pg_get_functiondef` md5). Two lines differ: step 7 writes the payment's amount in major units as `platform_fees.transaction_amount` for every transfer, and the comment above it says so. Signature, returned object, 0% fee, `SECURITY DEFINER`, `search_path=public`, owner and grants are unchanged and checked at the end. Existing rows are not changed. Rollback: `docs/ops/694-bank-transfer-sale-major-units-rollback.sql`.

### Reservation — an invoice paid by bank transfer shows the money received

| Version | Name | Branch | Status |
|---|---|---|---|
| 700 | invoice_transfer_amount_received | claude/invoice-transfer-amount-received | Reserved; not applied |

Reserved by the coordinator 2026-12-25, above the pricing work's 695 to 699. Checked the same day against `main` through M694 (c4aeb0073) and the open PRs: no 700 file. Re-declares `public.confirm_nonorder_transfer_atomic(uuid,uuid,uuid,boolean)` from its exact M694 definition (drift guard on the `pg_get_functiondef` md5). Five lines are added after the invoice is marked paid: they call the existing `public.apply_invoice_payment(uuid,uuid)`, which records the payment in `invoice_payment_applications` and sets `invoices.amount_paid`, and they undo the confirmation if the payment was not counted. `apply_invoice_payment` itself, the payment row, the 0% fee row, the signature, the returned object, `SECURITY DEFINER`, `search_path=public`, owner and grants are unchanged. Existing rows are not changed. Rollback: `docs/ops/700-invoice-transfer-amount-received-rollback.sql`; run it before M694's.

### Reservation — a shop can confirm a bank transfer for a sale that has a tax record

| Version | Name | Branch | Status |
|---|---|---|---|
| 701 | taxed_bank_transfer_confirm | claude/taxed-transfer-confirm | Reserved; not applied |

Reserved by the coordinator 2026-12-25, above 700. Checked the same day against `main` through M700 (21d1cba54) and the open PRs: no 701 file. Re-declares `private.record_direct_tax_payment_980(jsonb)` from its exact M532 definition, its only other declaration (drift guard on the `pg_get_functiondef` md5, `360ff3aee3a722f36246b072203bb4ed`). One line is added after the fee is bound: the payment steps to `dispatched`, so the existing update to `provider_confirmed` follows the state order that `guard_fee_policy_immutability` (M644) requires. The next writer of this function starts from fingerprint `83ccd3e052c7f7bcc4d340e754a98b3f`. The state rule, the signature, `SECURITY DEFINER`, `search_path=''`, owner and the closed access (no app role may execute it) are unchanged. Existing rows are not changed. Apply it before any app version that closes an unpaid payment link and then confirms. Rollback: `docs/ops/701-taxed-bank-transfer-confirm-rollback.sql`; not while such an app version is live.
