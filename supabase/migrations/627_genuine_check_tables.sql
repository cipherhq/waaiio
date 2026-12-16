-- ═══════════════════════════════════════════════════════
-- Migration 627: Waaiio Verify genuine check — phase 1 tables, RLS and grants.
-- Requirements #1383 r7 (reviewers A and B approved; Owner approved the B and F lines and accepted the
-- recommended answers Q1–Q27). Phase 1 build plan PR 2: S2 (data), S5 (access), Appendix A (access matrix).
--
-- What it adds (nine new tables in public; each has business_id → businesses ON DELETE CASCADE):
--   * genuine_product_lines        a brand's product line: Q2 B details (product name required; batch,
--                                  made on, made at, best before and one note line optional), Q21 A code
--                                  placement (hidden/visible), Q3 B flag threshold, Q9 A age switch (default
--                                  off), status active/archived (an archived line answers genuine.voided, F10a).
--   * genuine_upload_batches       generated or uploaded batch of codes (F3, S13): private file path (uploads
--                                  only), status, counts, resumable cursor, failed rows by row number and reason
--                                  only (never code text), voided_at (F4a batch void). Only codes of a
--                                  completed batch can match a check (F3). At most 5,000,000 rows (Q11 A).
--   * genuine_item_codes           one printed code: UNIQUE (business_id, normalized_code_hash), encrypted code
--                                  (export only, F4), last-4 display suffix, status active/void, first check
--                                  (time and phone key), distinct-checker count, flag and review state (F13,
--                                  Q27 A: open / reviewed / dismissed, dismissed_at and checkers since dismissal),
--                                  state_changed_at (C6, below).
--   * genuine_checker_records      one row per (item code, phone key): the first result that phone got and
--                                  whether it has been warned (a phone once warned stays warned, Q27 A).
--   * genuine_check_events         one row per answered check: the item code, or the submitted-code hash when
--                                  not found; phone key; result; inbound message id (required, with a plain unique
--                                  index: a redelivered message cannot add a second event, S6).
--   * genuine_reports              "Report this item" (F12, Q5 A, Q4 B): the check it was sent with, shop name or
--                                  area, optional pin, the reporter's raw phone and profile name (clearable,
--                                  Q10 A / S23); one report per phone per code.
--   * genuine_age_confirmations    a phone's YES to the age question per business (Q9 A; valid 30 days, read
--                                  by the check function, expired rows removed by the S23 job).
--   * genuine_line_daily_counts    per product line per business-local day (C5), a few shards per day so no
--                                  single row is hot (S13): checks, genuine first checks, warnings, reports,
--                                  codes flagged that day (F14).
--   * genuine_business_daily_counts per business per business-local day (C5), sharded: not-found checks and
--                                  reports on not-found codes (they have no product line), and billable checks
--                                  (S22, Q17 B).
--
-- Phones are stored as a keyed hash (the "phone key", HMAC-SHA256 hex with a server-only key, SEC-001); code
-- hashes reuse the promo keyed hash unchanged (S4, HMAC-SHA256 hex). A raw phone is stored only in reports
-- (Q26), in a clearable column. Nothing here writes a row.
--
-- Access (S5, Appendix A): RLS on with no policy on every table (DB-003, default deny). No privilege at all for
-- PUBLIC, anon or authenticated: the dashboard reads through API routes that check ownership, capability and the
-- Q26 role and mask phones and codes on the server. service_role (API routes, the check function, jobs) gets
-- SELECT, INSERT, UPDATE and DELETE, stated explicitly; never TRUNCATE, REFERENCES or TRIGGER.
--
-- Integrity: a batch, item code, counter row, checker record, check event or report cannot point at another
-- business's product line, batch, code or check (composite foreign keys on business_id). A checked code (one with checker records, check events or reports)
-- cannot be deleted, and a check event with a report cannot be deleted (NO ACTION); deleting the business still
-- removes everything (cascade).
--
-- Build-contract items C6 and C7 (#1383 comment 7722504268; asked for by #1385 r6, CQ1 C: no trigger on phase 1
-- tables, so #1385's minute sweep reads them by time):
--   * C6: genuine_item_codes.state_changed_at is a stored generated column, always the latest of flagged_at,
--     reviewed_at, dismissed_at and voided_at (NULL until the first of them), with a partial
--     (business_id, state_changed_at) index. It cannot be written directly (the database refuses any value), so
--     an update that writes no stamp leaves it as it is; it moves whenever a stamp is written, rewritten or
--     cleared. Two CHECKs hold the stamps in the new row: review_state must name the strictly latest of the set
--     flagged_at, reviewed_at and dismissed_at (so a review, dismissal or re-flag that keeps the other stamps
--     must write a newer one, and a code never flagged has no review or dismissal stamp), and every stamp must be
--     finite (never infinity).
--     Out of reach of a CHECK, which sees only the new row, not the old one, and cannot use the clock:
--       - clearing any stamp (un-void, un-flag, un-review, un-dismiss), including reviewed or dismissed -> open by
--         clearing that stamp while keeping the old flag; state_changed_at then moves back;
--       - rewriting any stamp earlier, including the void stamp, which has no ordering against the others;
--       - a stamp set in the future (a far-future finite time holds a sweep cursor much as infinity would).
--     These stay with each path PR's own tests: phase 1's flag, re-flag, review, dismiss and void paths (built in
--     later PRs) stamp with the database clock, never earlier than the code's last state change, and C6 stays
--     open until they merge.
--   * C7: (business_id, created_at) indexes on genuine_check_events and genuine_reports, built here while empty.
--
-- Not in this file (later phase 1 migrations): the check function, its svc_ wrapper and the limit state (per-
-- phone counters, once-per-hour reply state, the brand ceiling and its audit) are M628 (S6, F25); the retired
-- bot-code store is M629 (S9).
--
-- Additive: no existing table, column, function, grant, policy, trigger or row changes. No SECURITY DEFINER
-- function and no extension call (DB-001, DB-002 and DB-006 are not affected).
-- Must be applied BEFORE the genuine-check app (which ships switched off).
-- Idempotent: a re-run changes nothing (the self-check at the end must pass each time).
-- No BEGIN/COMMIT: applied as one whole-file statement.
-- Rollback: docs/ops/627-genuine-check-tables-rollback.sql.
-- ═══════════════════════════════════════════════════════

-- ── 1. Product lines ──
CREATE TABLE IF NOT EXISTS public.genuine_product_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_name text NOT NULL
    CONSTRAINT genuine_product_lines_name CHECK (length(btrim(product_name)) BETWEEN 1 AND 120 AND product_name !~ '[\r\n]'),
  batch_label text
    CONSTRAINT genuine_product_lines_batch CHECK (length(btrim(batch_label)) BETWEEN 1 AND 60 AND batch_label !~ '[\r\n]'),
  made_on date,
  made_at text
    CONSTRAINT genuine_product_lines_made_at CHECK (length(btrim(made_at)) BETWEEN 1 AND 120 AND made_at !~ '[\r\n]'),
  best_before date,
  note text
    CONSTRAINT genuine_product_lines_note CHECK (length(btrim(note)) BETWEEN 1 AND 300 AND note !~ '[\r\n]'),
  code_placement text NOT NULL
    CONSTRAINT genuine_product_lines_placement CHECK (code_placement IN ('hidden', 'visible')),
  flag_threshold integer NOT NULL
    CONSTRAINT genuine_product_lines_threshold CHECK (flag_threshold BETWEEN 2 AND 1000),
  age_check boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT genuine_product_lines_status CHECK (status IN ('active', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT genuine_product_lines_business_id UNIQUE (business_id, id)
);
COMMENT ON TABLE public.genuine_product_lines IS
  'M627: genuine check product line (Q2 B details, Q21 A placement, Q3 B threshold, Q9 A age switch). Written by API routes only.';

-- ── 2. Upload batches ──
CREATE TABLE IF NOT EXISTS public.genuine_upload_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_line_id uuid NOT NULL,
  source text NOT NULL
    CONSTRAINT genuine_upload_batches_source CHECK (source IN ('generated', 'uploaded')),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT genuine_upload_batches_status CHECK (status IN ('pending', 'validating', 'inserting', 'completed', 'failed')),
  file_path text
    CONSTRAINT genuine_upload_batches_file_path CHECK (length(file_path) BETWEEN 1 AND 512),
  total_rows integer NOT NULL DEFAULT 0
    CONSTRAINT genuine_upload_batches_total CHECK (total_rows BETWEEN 0 AND 5000000),
  inserted_rows integer NOT NULL DEFAULT 0,
  cursor_row integer NOT NULL DEFAULT 0,
  error_count integer NOT NULL DEFAULT 0
    CONSTRAINT genuine_upload_batches_error_count CHECK (error_count >= 0),
  -- Up to 100 failed rows, each {"row": <row number>, "reason": "<lower-case reason slug>"} and nothing else:
  -- a code always has a digit and a reason slug has none, so code text cannot be stored here (S2, F3).
  error_rows jsonb
    CONSTRAINT genuine_upload_batches_error_rows CHECK (CASE WHEN error_rows IS NULL THEN true
      WHEN jsonb_typeof(error_rows) = 'array' THEN
      jsonb_array_length(error_rows) BETWEEN 1 AND 100
      AND NOT jsonb_path_exists(error_rows,
        'lax $[*] ? (!(@.type() == "object") || !(@.row.type() == "number") || !(@.reason.type() == "string"))')
      AND NOT jsonb_path_exists(error_rows, 'lax $[*] ? (@.row < 1 || @.row != @.row.floor())')
      AND NOT jsonb_path_exists(error_rows, 'lax $[*] ? (!(@.reason like_regex "^[a-z_]{1,40}$"))')
      AND NOT jsonb_path_exists(error_rows, 'lax $[*].keyvalue() ? (@.key != "row" && @.key != "reason")')
      ELSE false END),
  failure_reason text
    CONSTRAINT genuine_upload_batches_failure_reason CHECK (failure_reason ~ '^[a-z_]{1,60}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  voided_at timestamptz,
  CONSTRAINT genuine_upload_batches_line FOREIGN KEY (business_id, product_line_id)
    REFERENCES public.genuine_product_lines (business_id, id),
  CONSTRAINT genuine_upload_batches_line_id UNIQUE (business_id, product_line_id, id),
  CONSTRAINT genuine_upload_batches_counts CHECK (inserted_rows BETWEEN 0 AND total_rows AND cursor_row BETWEEN 0 AND total_rows),
  CONSTRAINT genuine_upload_batches_file_only_uploads CHECK (file_path IS NULL OR source = 'uploaded'),
  CONSTRAINT genuine_upload_batches_completed CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  CONSTRAINT genuine_upload_batches_failed CHECK ((status = 'failed') = (failure_reason IS NOT NULL)),
  CONSTRAINT genuine_upload_batches_errors_on_failure CHECK (error_rows IS NULL OR status = 'failed'),
  CONSTRAINT genuine_upload_batches_void_completed CHECK (voided_at IS NULL OR status = 'completed')
);
COMMENT ON TABLE public.genuine_upload_batches IS
  'M627: genuine check code batch (F3, S13). Only codes of a completed, not voided batch can match a check. error_rows holds row numbers and reasons only.';

-- ── 3. Item codes ──
CREATE TABLE IF NOT EXISTS public.genuine_item_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_line_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  normalized_code_hash text NOT NULL
    CONSTRAINT genuine_item_codes_hash CHECK (normalized_code_hash ~ '^[0-9a-f]{64}$'),
  encrypted_code text NOT NULL
    CONSTRAINT genuine_item_codes_encrypted CHECK (length(encrypted_code) BETWEEN 1 AND 512),
  display_suffix text NOT NULL
    CONSTRAINT genuine_item_codes_suffix CHECK (display_suffix ~ '^[A-Z0-9]{4}$'),
  status text NOT NULL DEFAULT 'active'
    CONSTRAINT genuine_item_codes_status CHECK (status IN ('active', 'void')),
  voided_at timestamptz,
  first_checked_at timestamptz,
  first_checker_key text
    CONSTRAINT genuine_item_codes_first_checker CHECK (first_checker_key ~ '^[0-9a-f]{64}$'),
  distinct_checkers integer NOT NULL DEFAULT 0
    CONSTRAINT genuine_item_codes_distinct_checkers CHECK (distinct_checkers >= 0),
  flagged_at timestamptz,
  review_state text
    CONSTRAINT genuine_item_codes_review_state CHECK (review_state IN ('open', 'reviewed', 'dismissed')),
  reviewed_at timestamptz,
  dismissed_at timestamptz,
  checkers_since_dismissal integer NOT NULL DEFAULT 0
    CONSTRAINT genuine_item_codes_since_dismissal CHECK (checkers_since_dismissal >= 0),
  -- C6: when the code's state (flag, review, dismissal or void) last changed: always the latest of those four
  -- stamps, computed by the database; NULL until the first of them. It cannot be written directly.
  state_changed_at timestamptz GENERATED ALWAYS AS (greatest(flagged_at, reviewed_at, dismissed_at, voided_at)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT genuine_item_codes_business_hash UNIQUE (business_id, normalized_code_hash),
  -- Target of the checker record, check event and report links: they name a code of their own business.
  CONSTRAINT genuine_item_codes_business_id UNIQUE (business_id, id),
  -- The batch's own product line and business: a code cannot point at another line's or business's batch.
  CONSTRAINT genuine_item_codes_batch FOREIGN KEY (business_id, product_line_id, batch_id)
    REFERENCES public.genuine_upload_batches (business_id, product_line_id, id) ON DELETE CASCADE,
  CONSTRAINT genuine_item_codes_void_stamp CHECK ((status = 'void') = (voided_at IS NOT NULL)),
  CONSTRAINT genuine_item_codes_first_check CHECK ((first_checked_at IS NULL) = (first_checker_key IS NULL)),
  CONSTRAINT genuine_item_codes_checked_count CHECK ((first_checked_at IS NULL) = (distinct_checkers = 0)),
  CONSTRAINT genuine_item_codes_flag_state CHECK ((flagged_at IS NULL) = (review_state IS NULL)),
  CONSTRAINT genuine_item_codes_reviewed_stamp CHECK (review_state IS DISTINCT FROM 'reviewed' OR reviewed_at IS NOT NULL),
  CONSTRAINT genuine_item_codes_dismissed_stamp CHECK (review_state IS DISTINCT FROM 'dismissed' OR dismissed_at IS NOT NULL),
  -- C6: review_state names the strictly latest of the set flag, review and dismissal stamps, so a review, dismissal
  -- or re-flag that keeps the other stamps must write a newer one; a code never flagged has none of them.
  CONSTRAINT genuine_item_codes_latest_state CHECK (coalesce(CASE review_state
    WHEN 'open' THEN flagged_at > coalesce(greatest(reviewed_at, dismissed_at), '-infinity'::timestamptz)
    WHEN 'reviewed' THEN reviewed_at > greatest(flagged_at, dismissed_at)
    WHEN 'dismissed' THEN dismissed_at > greatest(flagged_at, reviewed_at)
    ELSE reviewed_at IS NULL AND dismissed_at IS NULL END, false)),
  -- C6: every stamp is a real time, never infinity, so state_changed_at is one too (a far-future time is out of
  -- reach of a CHECK; see C6 in the header).
  CONSTRAINT genuine_item_codes_finite_stamps CHECK (isfinite(voided_at) AND isfinite(first_checked_at)
    AND isfinite(flagged_at) AND isfinite(reviewed_at) AND isfinite(dismissed_at))
);
CREATE INDEX IF NOT EXISTS genuine_item_codes_batch_idx ON public.genuine_item_codes (batch_id);
CREATE INDEX IF NOT EXISTS genuine_item_codes_flagged_idx ON public.genuine_item_codes (business_id, flagged_at)
  WHERE flagged_at IS NOT NULL;
-- C6: the #1385 sweep reads changed codes per business by time.
CREATE INDEX IF NOT EXISTS genuine_item_codes_state_changed_idx ON public.genuine_item_codes (business_id, state_changed_at)
  WHERE state_changed_at IS NOT NULL;
COMMENT ON TABLE public.genuine_item_codes IS
  'M627: one printed genuine check code. The database never holds a raw code: hash for lookup, encrypted value for the audit-logged export only (S4, F4).';

-- ── 4. Checker records ──
CREATE TABLE IF NOT EXISTS public.genuine_checker_records (
  item_code_id uuid NOT NULL,
  phone_key text NOT NULL
    CONSTRAINT genuine_checker_records_phone_key CHECK (phone_key ~ '^[0-9a-f]{64}$'),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  first_result text NOT NULL
    CONSTRAINT genuine_checker_records_first_result CHECK (first_result IN ('first', 'repeat_below', 'repeat_warning', 'voided', 'age_no')),
  warned boolean NOT NULL DEFAULT false,
  first_checked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_code_id, phone_key),
  -- A code of the same business; NO ACTION, so a checked code cannot be deleted on its own.
  CONSTRAINT genuine_checker_records_code FOREIGN KEY (business_id, item_code_id)
    REFERENCES public.genuine_item_codes (business_id, id)
);
-- Per-business reads, and deleting a business, without a full scan.
CREATE INDEX IF NOT EXISTS genuine_checker_records_business_idx ON public.genuine_checker_records (business_id, item_code_id);
COMMENT ON TABLE public.genuine_checker_records IS
  'M627: one row per (item code, phone key): first result and whether warned. Phone key only, never a raw phone.';

-- ── 5. Check events ──
CREATE TABLE IF NOT EXISTS public.genuine_check_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  item_code_id uuid,
  submitted_code_hash text
    CONSTRAINT genuine_check_events_submitted_hash CHECK (submitted_code_hash ~ '^[0-9a-f]{64}$'),
  phone_key text NOT NULL
    CONSTRAINT genuine_check_events_phone_key CHECK (phone_key ~ '^[0-9a-f]{64}$'),
  result text NOT NULL
    CONSTRAINT genuine_check_events_result CHECK (result IN ('first', 'repeat_first_checker', 'first_checker_after_flag',
      'repeat_below', 'repeat_warning', 'not_found', 'voided', 'age_no')),
  -- Every check is one inbound WhatsApp message (B2, S6), so every event has its message id.
  inbound_message_id text NOT NULL
    CONSTRAINT genuine_check_events_message_id CHECK (length(inbound_message_id) BETWEEN 1 AND 256),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Target of the report link: a report names a check of its own business.
  CONSTRAINT genuine_check_events_business_id UNIQUE (business_id, id),
  -- A code of the same business (checked only when item_code_id is set); NO ACTION, as above.
  CONSTRAINT genuine_check_events_code FOREIGN KEY (business_id, item_code_id)
    REFERENCES public.genuine_item_codes (business_id, id),
  -- A found code names its item code; a not-found check keeps only the submitted code's hash.
  CONSTRAINT genuine_check_events_target CHECK (
    (result = 'not_found' AND item_code_id IS NULL AND submitted_code_hash IS NOT NULL)
    OR (result <> 'not_found' AND item_code_id IS NOT NULL AND submitted_code_hash IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS genuine_check_events_message_uq ON public.genuine_check_events (inbound_message_id);
CREATE INDEX IF NOT EXISTS genuine_check_events_item_idx ON public.genuine_check_events (item_code_id, created_at)
  WHERE item_code_id IS NOT NULL;
-- C7: per-business reads by time (dashboard lists and the #1385 sweep).
CREATE INDEX IF NOT EXISTS genuine_check_events_business_created_idx ON public.genuine_check_events (business_id, created_at);
COMMENT ON TABLE public.genuine_check_events IS
  'M627: one row per answered genuine check. Phone key only; inbound message id unique so a redelivery adds nothing (S6).';

-- ── 6. Reports ──
CREATE TABLE IF NOT EXISTS public.genuine_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  check_event_id uuid NOT NULL
    CONSTRAINT genuine_reports_one_per_check UNIQUE,
  item_code_id uuid,
  submitted_code_hash text
    CONSTRAINT genuine_reports_submitted_hash CHECK (submitted_code_hash ~ '^[0-9a-f]{64}$'),
  phone_key text NOT NULL
    CONSTRAINT genuine_reports_phone_key CHECK (phone_key ~ '^[0-9a-f]{64}$'),
  shop_text text
    CONSTRAINT genuine_reports_shop_text CHECK (length(btrim(shop_text)) BETWEEN 1 AND 200),
  location_lat numeric(10,7)
    CONSTRAINT genuine_reports_lat CHECK (location_lat BETWEEN -90 AND 90),
  location_lng numeric(10,7)
    CONSTRAINT genuine_reports_lng CHECK (location_lng BETWEEN -180 AND 180),
  reporter_phone text
    CONSTRAINT genuine_reports_phone CHECK (reporter_phone ~ '^\+[1-9][0-9]{6,14}$'),
  reporter_name text
    CONSTRAINT genuine_reports_name CHECK (length(btrim(reporter_name)) BETWEEN 1 AND 200),
  cleared_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- The check and the code are the same business's; NO ACTION, so a reported check or code cannot be deleted on its own.
  CONSTRAINT genuine_reports_check FOREIGN KEY (business_id, check_event_id)
    REFERENCES public.genuine_check_events (business_id, id),
  CONSTRAINT genuine_reports_item FOREIGN KEY (business_id, item_code_id)
    REFERENCES public.genuine_item_codes (business_id, id),
  CONSTRAINT genuine_reports_code CHECK ((item_code_id IS NULL) <> (submitted_code_hash IS NULL)),
  CONSTRAINT genuine_reports_pin CHECK ((location_lat IS NULL) = (location_lng IS NULL)),
  -- The shop name or area and the raw phone are required until the retention job clears the report (Q10 A).
  CONSTRAINT genuine_reports_shop_until_cleared CHECK (cleared_at IS NOT NULL OR shop_text IS NOT NULL),
  CONSTRAINT genuine_reports_phone_until_cleared CHECK ((cleared_at IS NULL) = (reporter_phone IS NOT NULL)),
  CONSTRAINT genuine_reports_cleared_name CHECK (cleared_at IS NULL OR reporter_name IS NULL)
);
-- One report per phone per code (F12): per item code, or per submitted code when it was not found.
CREATE UNIQUE INDEX IF NOT EXISTS genuine_reports_item_phone_uq ON public.genuine_reports (item_code_id, phone_key)
  WHERE item_code_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS genuine_reports_submitted_phone_uq
  ON public.genuine_reports (business_id, submitted_code_hash, phone_key) WHERE submitted_code_hash IS NOT NULL;
-- C7: per-business reads by time.
CREATE INDEX IF NOT EXISTS genuine_reports_business_created_idx ON public.genuine_reports (business_id, created_at);
COMMENT ON TABLE public.genuine_reports IS
  'M627: "Report this item" (F12). reporter_phone and reporter_name are raw values, cleared by the retention job (Q10 A); phone_key stays.';

-- ── 7. Age confirmations ──
CREATE TABLE IF NOT EXISTS public.genuine_age_confirmations (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  phone_key text NOT NULL
    CONSTRAINT genuine_age_confirmations_phone_key CHECK (phone_key ~ '^[0-9a-f]{64}$'),
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, phone_key)
);
CREATE INDEX IF NOT EXISTS genuine_age_confirmations_confirmed_idx ON public.genuine_age_confirmations (confirmed_at);
COMMENT ON TABLE public.genuine_age_confirmations IS
  'M627: a phone''s YES to the age question for one business (Q9 A, valid 30 days from confirmed_at).';

-- ── 8. Daily counts per product line (business-local day, C5; sharded, S13) ──
CREATE TABLE IF NOT EXISTS public.genuine_line_daily_counts (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  product_line_id uuid NOT NULL,
  day date NOT NULL,
  shard smallint NOT NULL
    CONSTRAINT genuine_line_daily_counts_shard CHECK (shard BETWEEN 0 AND 15),
  checks bigint NOT NULL DEFAULT 0,
  genuine_first_checks bigint NOT NULL DEFAULT 0,
  warnings bigint NOT NULL DEFAULT 0,
  reports bigint NOT NULL DEFAULT 0,
  flagged_codes bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (product_line_id, day, shard),
  CONSTRAINT genuine_line_daily_counts_line FOREIGN KEY (business_id, product_line_id)
    REFERENCES public.genuine_product_lines (business_id, id),
  CONSTRAINT genuine_line_daily_counts_not_negative
    CHECK (checks >= 0 AND genuine_first_checks >= 0 AND warnings >= 0 AND reports >= 0 AND flagged_codes >= 0)
);
CREATE INDEX IF NOT EXISTS genuine_line_daily_counts_business_day_idx ON public.genuine_line_daily_counts (business_id, day);
COMMENT ON TABLE public.genuine_line_daily_counts IS
  'M627: genuine check counts per product line per business-local day (C5), summed over shards on read (S13, F14).';

-- ── 9. Daily counts per business (business-local day, C5; sharded, S13) ──
CREATE TABLE IF NOT EXISTS public.genuine_business_daily_counts (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  day date NOT NULL,
  shard smallint NOT NULL
    CONSTRAINT genuine_business_daily_counts_shard CHECK (shard BETWEEN 0 AND 15),
  not_found_checks bigint NOT NULL DEFAULT 0,
  not_found_reports bigint NOT NULL DEFAULT 0,
  billable_checks bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (business_id, day, shard),
  CONSTRAINT genuine_business_daily_counts_not_negative
    CHECK (not_found_checks >= 0 AND not_found_reports >= 0 AND billable_checks >= 0)
);
COMMENT ON TABLE public.genuine_business_daily_counts IS
  'M627: genuine check counts per business per business-local day (C5): not-found checks and reports (no product line) and billable checks (S22).';

-- ── 10. RLS and grants (S5, Appendix A): no client access; service_role reads and writes ──
DO $m627_access$
DECLARE v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['genuine_product_lines', 'genuine_upload_batches', 'genuine_item_codes',
    'genuine_checker_records', 'genuine_check_events', 'genuine_reports', 'genuine_age_confirmations',
    'genuine_line_daily_counts', 'genuine_business_daily_counts'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role', v_table);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO service_role', v_table);
  END LOOP;
END $m627_access$;

-- ── 11. Self-check (DB-003, S5) ──
DO $m627_verify$
DECLARE v_table text; v_priv text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['genuine_product_lines', 'genuine_upload_batches', 'genuine_item_codes',
    'genuine_checker_records', 'genuine_check_events', 'genuine_reports', 'genuine_age_confirmations',
    'genuine_line_daily_counts', 'genuine_business_daily_counts'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = format('public.%I', v_table)::regclass) THEN
      RAISE EXCEPTION 'M627 verify: RLS off on %', v_table;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = format('public.%I', v_table)::regclass) THEN
      RAISE EXCEPTION 'M627 verify: unexpected policy on %', v_table;
    END IF;
    FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('anon', format('public.%I', v_table), v_priv)
         OR has_table_privilege('authenticated', format('public.%I', v_table), v_priv) THEN
        RAISE EXCEPTION 'M627 verify: client role has % on %', v_priv, v_table;
      END IF;
      IF has_table_privilege('service_role', format('public.%I', v_table), v_priv)
         <> (v_priv IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')) THEN
        RAISE EXCEPTION 'M627 verify: service_role % on %', v_priv, v_table;
      END IF;
    END LOOP;
  END LOOP;
END $m627_verify$;
