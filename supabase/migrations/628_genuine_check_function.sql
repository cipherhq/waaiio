-- ═══════════════════════════════════════════════════════
-- Migration 628: Waaiio Verify genuine check — the check function, its limit state and the brand ceiling.
-- Requirements #1383 r7 (reviewers A and B approved; Owner approved the B and F lines and accepted the
-- recommended answers Q1–Q27). Phase 1 build plan PR 3: S6 (check function), F7–F10a (results), Q8 A (bare codes
-- and the promo hand-off), Q18 A (limits), F25 (the ceiling and its audit), build-contract items C1, C2, C3, C5
-- and C6 (flag and re-flag). Built on M627 (the nine genuine_ tables).
--
-- New tables (public; RLS on, no policy; no privilege for PUBLIC, anon or authenticated; service_role SELECT,
-- INSERT, UPDATE, DELETE, as Appendix A lists for every other new genuine-check table):
--   * genuine_phone_hours            per business, phone key and business-local clock hour: answered checks and
--                                    prompts (Q18 A: 100), not-found attempts (Q18 A: 20) and attempts refused
--                                    over a limit (a counter, never a row per attempt).
--   * genuine_business_hours         per business and business-local clock hour: answered not-found checks (the
--                                    Q18 A ceiling), not-found attempts refused over it, and when the hour's
--                                    ceiling alert was claimed (at most one alert per business per hour).
--   * genuine_notices                once-per-hour reply state by phone key, not by business (S6): too_many,
--                                    busy, wrong_chat, unknown_business, switch_hint, switch_hint_pin.
--   * genuine_silent_misses          a bare code at the menu that matched nothing and is not a live promo code
--                                    (Q8 A silent miss), kept by inbound message id so a redelivery adds nothing.
--   * genuine_not_found_ceilings     a Waaiio admin's not-found ceiling per business per hour (Q18 A; no row
--                                    means the default 2,000).
--   * genuine_not_found_ceiling_changes  one row per ceiling change: the admin, the old and the new value (F25).
--
-- Functions (each `private` SECURITY DEFINER with search_path '', called through a `public.svc_*` SECURITY
-- INVOKER wrapper with search_path public, pg_temp; only service_role may EXECUTE either; DB-002: every
-- attribute is stated on create):
--   * genuine_check(business, code hash, phone key, promo phone, inbound message id, mode, age answer)
--       The bot passes the promo keyed hash of the normalized code (S4) and the phone key (keyed hash of the
--       canonical +E.164 phone, SEC-001); the database never sees a raw code and never hashes (no digest(),
--       DB-001 not affected). Mode is 'explicit' (verify prefill or keyword), 'bare' (a bare code at the menu or
--       right after a check reply) or 'ask_code' (the code asked for after Check a product / Check another).
--       In order:
--         1. Redelivery (S6): a transaction lock on the inbound message id; a message that already has a check
--            event, a silent miss or (bare and ask_code) a promo attempt or redemption returns its first result
--            and changes nothing. Before the promo lookup, bare and ask_code also take claim_promo_code's own
--            message lock (C2), so a redelivery that overlaps the claim of the same message waits for it and then
--            sees its row, instead of recording a genuine not_found or a silent miss for a message the promo
--            recorded. Lock order: this message, the claim's message key, the phone, the claim's campaign and
--            phone key; claim_promo_code takes only the last of those after its message key, so none waits in a
--            cycle. The check's own miss attempt (step 6, tagged metadata source 'genuine_check') is not a promo
--            receipt: with no check event it was refused busy, and its redelivery runs again like any refused
--            message, without a second attempt row.
--         2. Phone limits (Q18 A): a transaction lock on the business and phone key; 100 answered checks and
--            prompts per business-local clock hour; 20 not-found attempts. Over a limit: 'too_many' (notice at
--            most once per phone per hour, 'send' false after that, never billed) and the hour's refused
--            counter goes up. A bare code is not looked up when the phone is over either limit ('pass_through').
--            An ask-code is not looked up when the phone is over its not-found limit ('too_many').
--         3. Item lookup: only a code of a completed batch matches (F3), its row locked FOR UPDATE.
--         4. Age (Q9 A): on an age-checked line with no YES from this phone in the last 30 days the first call
--            returns 'age_question' and records and counts nothing; the answer call stores YES and goes on, or
--            records 'age_no'.
--         5. Results (F7–F10a, Q3 B, Q27 A): 'voided' (void code, voided batch or archived line); 'first';
--            'repeat_first_checker' or 'first_checker_after_flag' for the first checker (flagged and not
--            dismissed); 'repeat_below' or 'repeat_warning' for another phone. A new phone at the line's
--            threshold flags the code, and after a dismissal only phones since the dismissal count towards the
--            threshold; a phone once warned stays warned. Flag and re-flag set flagged_at and review_state 'open'
--            (C6): the stamp is taken after the row lock and is strictly later than the code's last state
--            change, as M627's latest-state CHECK requires, so M627's generated state_changed_at moves to it.
--            Checks that write no stamp leave state_changed_at as it is.
--         6. No match: 'bare' → 'pass_through' (no genuine reply; a live promo code is not a miss, anything
--            else is a silent miss that counts only towards this phone's not-found limit, never the ceiling, the
--            counts or billing). 'ask_code' → the promo pre-check (C1): when the business's active bare-code
--            campaign would still accept an attempt from this phone (status, dates, the claim function's own
--            window and lifetime counts, under its own lock key, with the raw inbound phone the promo handler
--            passes to the claim), a live promo code returns 'promo_hit' with the campaign and records nothing
--            (the bot hands it to the unchanged verifyPromoCode → claim_promo_code with the same message id, C2);
--            a miss is recorded once as an 'invalid' attempt of that campaign with the message id. Then
--            'not_found', or 'busy' when the business's not-found checks this hour have reached its ceiling
--            (notice at most once per phone per hour, never billed; the first refusal of the hour also returns
--            ceiling_alert_due). An over-ceiling attempt writes no event row, but it does record the promo
--            attempt when the campaign would accept one, so the promo's per-phone limits still apply while the
--            brand is over its ceiling. The check's attempt row carries metadata {"source": "genuine_check"}.
--            Refused attempts (too_many, busy) are counters, not rows (S6), so a redelivered refused message is
--            counted again; it still gets no second notice. A busy attempt counts towards the phone's limits, so
--            an over-ceiling brand cannot be used to test codes without limit.
--         7. Every answered check writes one check event (the billable result message, S22) and adds to the
--            sharded daily counts of the business-local day (C5; an unknown time zone falls back to UTC).
--       Returns jsonb: result, replay, and by result check_event_id, the line's display fields and the code's
--       counts, send / retry_minutes (too_many), send / next_hour / ceiling_alert_due (busy), campaign_id
--       (promo_hit), silent_miss (pass_through).
--   * genuine_claim_notice(phone key, kind) → true at most once per phone key and kind per hour (S6), for the
--       router's wrong_chat, unknown_business, switch_hint and switch_hint_pin and the check's own notices.
--   * genuine_set_not_found_ceiling(business, admin user, per hour) → sets the ceiling and writes its audit row
--       in one transaction (F25); returns the old and new values.
--
-- Not in this file: the bot routing, the replies and their words (later phase 1 PRs, switched off); review,
-- dismiss and void actions (each writes its own newer stamp and proves it in its own PR, C6); reports; the retention job that
-- clears old hour, notice and silent-miss rows (S23).
--
-- Additive: no existing table, column, function, grant, policy, trigger or row changes. claim_promo_code and the
-- promo tables are unchanged (the pre-check only reads them and adds one 'invalid' attempt row,
-- tagged metadata source 'genuine_check', on a miss).
-- DB-001 and DB-006 not affected; DB-002: new functions only, every attribute stated.
-- Must be applied AFTER M627 and BEFORE the genuine-check app (which ships switched off).
-- Idempotent: a re-run changes nothing (the self-check at the end must pass each time).
-- No BEGIN/COMMIT: applied as one whole-file statement.
-- Rollback: docs/ops/628-genuine-check-function-rollback.sql.
-- ═══════════════════════════════════════════════════════

-- ── 1. Phone hours (Q18 A per-phone limits) ──
CREATE TABLE IF NOT EXISTS public.genuine_phone_hours (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  phone_key text NOT NULL
    CONSTRAINT genuine_phone_hours_phone_key CHECK (phone_key ~ '^[0-9a-f]{64}$'),
  hour_start timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  not_found integer NOT NULL DEFAULT 0,
  over_limit integer NOT NULL DEFAULT 0,
  PRIMARY KEY (business_id, phone_key, hour_start),
  CONSTRAINT genuine_phone_hours_not_negative CHECK (attempts >= 0 AND not_found >= 0 AND over_limit >= 0)
);
CREATE INDEX IF NOT EXISTS genuine_phone_hours_hour_idx ON public.genuine_phone_hours (hour_start);
COMMENT ON TABLE public.genuine_phone_hours IS
  'M628: genuine check attempts per business, phone key and business-local clock hour (Q18 A limits). Counters, never a row per attempt.';

-- ── 2. Business hours (Q18 A ceiling) ──
CREATE TABLE IF NOT EXISTS public.genuine_business_hours (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  hour_start timestamptz NOT NULL,
  not_found integer NOT NULL DEFAULT 0,
  over_ceiling integer NOT NULL DEFAULT 0,
  ceiling_alert_at timestamptz,
  PRIMARY KEY (business_id, hour_start),
  CONSTRAINT genuine_business_hours_not_negative CHECK (not_found >= 0 AND over_ceiling >= 0)
);
CREATE INDEX IF NOT EXISTS genuine_business_hours_hour_idx ON public.genuine_business_hours (hour_start);
COMMENT ON TABLE public.genuine_business_hours IS
  'M628: answered not-found genuine checks per business-local clock hour (Q18 A ceiling), refusals over it and the hour''s single ceiling alert.';

-- ── 3. Once-per-hour notices by phone key (S6) ──
CREATE TABLE IF NOT EXISTS public.genuine_notices (
  phone_key text NOT NULL
    CONSTRAINT genuine_notices_phone_key CHECK (phone_key ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL
    CONSTRAINT genuine_notices_kind CHECK (kind IN ('too_many', 'busy', 'wrong_chat', 'unknown_business', 'switch_hint',
      'switch_hint_pin')),
  last_sent_at timestamptz NOT NULL,
  PRIMARY KEY (phone_key, kind)
);
CREATE INDEX IF NOT EXISTS genuine_notices_sent_idx ON public.genuine_notices (last_sent_at);
COMMENT ON TABLE public.genuine_notices IS
  'M628: when each once-per-hour genuine check notice was last sent to a phone key (S6). Not per business: unknown_business has none.';

-- ── 4. Silent misses (Q8 A), by inbound message id ──
CREATE TABLE IF NOT EXISTS public.genuine_silent_misses (
  inbound_message_id text PRIMARY KEY
    CONSTRAINT genuine_silent_misses_message_id CHECK (length(inbound_message_id) BETWEEN 1 AND 256),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  phone_key text NOT NULL
    CONSTRAINT genuine_silent_misses_phone_key CHECK (phone_key ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS genuine_silent_misses_created_idx ON public.genuine_silent_misses (created_at);
COMMENT ON TABLE public.genuine_silent_misses IS
  'M628: a bare code at the menu that matched no item code and no live promo code (Q8 A silent miss); kept so a redelivered message adds nothing.';

-- ── 5. Not-found ceiling per business (Q18 A, F25) and its audit ──
CREATE TABLE IF NOT EXISTS public.genuine_not_found_ceilings (
  business_id uuid PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  per_hour integer NOT NULL
    CONSTRAINT genuine_not_found_ceilings_per_hour CHECK (per_hour >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NOT NULL
);
COMMENT ON TABLE public.genuine_not_found_ceilings IS
  'M628: a Waaiio admin''s not-found genuine check ceiling per hour for one business (Q18 A). No row: the default, 2,000. Set through genuine_set_not_found_ceiling.';

CREATE TABLE IF NOT EXISTS public.genuine_not_found_ceiling_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  changed_by uuid NOT NULL,
  old_per_hour integer NOT NULL
    CONSTRAINT genuine_not_found_ceiling_changes_old CHECK (old_per_hour >= 0),
  new_per_hour integer NOT NULL
    CONSTRAINT genuine_not_found_ceiling_changes_new CHECK (new_per_hour >= 0),
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS genuine_not_found_ceiling_changes_business_idx
  ON public.genuine_not_found_ceiling_changes (business_id, changed_at);
COMMENT ON TABLE public.genuine_not_found_ceiling_changes IS
  'M628: one row per not-found ceiling change: the admin, the old and the new value per hour (F25).';

-- ── 6. RLS and grants on the new tables (S5, Appendix A) ──
DO $m628_access$
DECLARE v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['genuine_phone_hours', 'genuine_business_hours', 'genuine_notices',
    'genuine_silent_misses', 'genuine_not_found_ceilings', 'genuine_not_found_ceiling_changes'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role', v_table);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO service_role', v_table);
  END LOOP;
END $m628_access$;

-- ── 7. Once-per-hour notice (S6) ──
CREATE OR REPLACE FUNCTION private.genuine_claim_notice(p_phone_key text, p_kind text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M628: true when this notice may be sent to this phone key now (none of this kind in the last hour), and
-- records the send; false otherwise. One statement, so two concurrent calls cannot both return true.
DECLARE v_claimed boolean;
BEGIN
  IF p_phone_key IS NULL OR p_phone_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'genuine_claim_notice: bad phone key' USING ERRCODE = '22023';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('too_many', 'busy', 'wrong_chat', 'unknown_business', 'switch_hint', 'switch_hint_pin') THEN
    RAISE EXCEPTION 'genuine_claim_notice: bad kind' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.genuine_notices AS n (phone_key, kind, last_sent_at)
  VALUES (p_phone_key, p_kind, now())
  ON CONFLICT (phone_key, kind) DO UPDATE SET last_sent_at = EXCLUDED.last_sent_at
    WHERE n.last_sent_at <= EXCLUDED.last_sent_at - interval '1 hour'
  RETURNING true INTO v_claimed;
  RETURN coalesce(v_claimed, false);
END
$function$;

-- ── 8. The answer for a check event (internal) ──
CREATE OR REPLACE FUNCTION private.genuine_check_answer(p_result text, p_event_id uuid, p_code_id uuid, p_replay boolean)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
-- M628: the result, its check event and, for the results that show them (F7–F9), the line's display fields and
-- the code's counts. A voided code, an age NO and a not-found check show none (F10, F10a).
  SELECT jsonb_build_object('result', p_result, 'replay', p_replay, 'check_event_id', p_event_id)
    || CASE WHEN p_result IN ('first', 'repeat_first_checker', 'first_checker_after_flag', 'repeat_below', 'repeat_warning')
      THEN coalesce((SELECT jsonb_build_object('product_line_id', l.id, 'product_name', l.product_name, 'batch_label', l.batch_label,
              'made_on', l.made_on, 'made_at', l.made_at, 'best_before', l.best_before, 'note', l.note,
              'first_checked_at', c.first_checked_at, 'distinct_checkers', c.distinct_checkers,
              'checkers_since_dismissal', c.checkers_since_dismissal)
            FROM public.genuine_item_codes c
            JOIN public.genuine_product_lines l ON l.id = c.product_line_id AND l.business_id = c.business_id
            WHERE c.id = p_code_id), '{}'::jsonb)
      ELSE '{}'::jsonb END
$function$;

-- ── 9. The check (S6) ──
CREATE OR REPLACE FUNCTION private.genuine_check(
  p_business_id uuid, p_code_hash text, p_phone_key text, p_promo_phone text, p_inbound_message_id text,
  p_mode text, p_age_answer text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M628: one genuine check, atomically (see the file header for the order of the rules).
DECLARE
  c_phone_limit CONSTANT integer := 100;           -- Q18 A: checks per phone per brand per hour
  c_phone_not_found_limit CONSTANT integer := 20;  -- Q18 A: of which not found
  c_default_ceiling CONSTANT integer := 2000;      -- Q18 A: not-found checks per brand per hour
  c_age_valid CONSTANT interval := interval '30 days';  -- Q9 A
  v_now timestamptz := now();
  v_tz text;
  v_local timestamp;
  v_day date;
  v_hour timestamptz;
  v_next_hour timestamptz;
  v_shard smallint;
  v_event record;
  v_ph record;
  v_bh record;
  v_code record;
  v_campaign record;
  v_result text;
  v_event_id uuid;
  v_warned boolean;
  v_known boolean;
  v_flagged boolean;
  v_flag boolean := false;
  v_distinct integer;
  v_since integer;
  v_stamp timestamptz;
  v_promo_open boolean := false;
  v_ceiling integer;
  v_alert_due boolean;
BEGIN
  -- Arguments
  IF p_business_id IS NULL THEN
    RAISE EXCEPTION 'genuine_check: business required' USING ERRCODE = '22023';
  END IF;
  IF p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'genuine_check: bad code hash' USING ERRCODE = '22023';
  END IF;
  IF p_phone_key IS NULL OR p_phone_key !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'genuine_check: bad phone key' USING ERRCODE = '22023';
  END IF;
  IF p_inbound_message_id IS NULL OR length(p_inbound_message_id) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'genuine_check: inbound message id required' USING ERRCODE = '22023';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('explicit', 'bare', 'ask_code') THEN
    RAISE EXCEPTION 'genuine_check: bad mode' USING ERRCODE = '22023';
  END IF;
  IF p_mode = 'ask_code' AND (p_promo_phone IS NULL OR length(p_promo_phone) NOT BETWEEN 1 AND 32) THEN
    RAISE EXCEPTION 'genuine_check: promo phone required at the ask-code step' USING ERRCODE = '22023';
  END IF;
  IF p_age_answer IS NOT NULL AND p_age_answer NOT IN ('yes', 'no') THEN
    RAISE EXCEPTION 'genuine_check: bad age answer' USING ERRCODE = '22023';
  END IF;

  SELECT b.timezone INTO v_tz FROM public.businesses b WHERE b.id = p_business_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'genuine_check: unknown business' USING ERRCODE = 'P0002';
  END IF;
  -- C5: the business's local date and clock hour; an unknown time zone falls back to UTC.
  BEGIN
    v_local := v_now AT TIME ZONE v_tz;
  EXCEPTION WHEN invalid_parameter_value THEN
    v_tz := 'UTC';
    v_local := v_now AT TIME ZONE v_tz;
  END;
  v_day := v_local::date;
  v_hour := date_trunc('hour', v_local) AT TIME ZONE v_tz;
  v_next_hour := v_hour + interval '1 hour';
  v_shard := get_byte(decode(substr(p_phone_key, 1, 2), 'hex'), 0) % 16;

  -- 1. Redelivery: a message already handled returns its first result and changes nothing.
  PERFORM pg_advisory_xact_lock(hashtext('genuine_msg:' || p_inbound_message_id));
  SELECT e.id, e.business_id, e.phone_key, e.result, e.item_code_id INTO v_event
    FROM public.genuine_check_events e WHERE e.inbound_message_id = p_inbound_message_id;
  IF FOUND THEN
    IF v_event.business_id <> p_business_id OR v_event.phone_key <> p_phone_key THEN
      RAISE EXCEPTION 'genuine_check: message id belongs to another check' USING ERRCODE = '22023';
    END IF;
    RETURN private.genuine_check_answer(v_event.result, v_event.id, v_event.item_code_id, true);
  END IF;
  SELECT m.business_id, m.phone_key INTO v_event
    FROM public.genuine_silent_misses m WHERE m.inbound_message_id = p_inbound_message_id;
  IF FOUND THEN
    IF v_event.business_id <> p_business_id OR v_event.phone_key <> p_phone_key THEN
      RAISE EXCEPTION 'genuine_check: message id belongs to another check' USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object('result', 'pass_through', 'replay', true, 'silent_miss', true);
  END IF;
  IF p_mode IN ('bare', 'ask_code') THEN
    -- C2: claim_promo_code holds this key while it records the same message; waiting here means the lookup
    -- below sees a claim that was in flight, not only one already committed.
    PERFORM pg_advisory_xact_lock(hashtext('promo_msg:' || p_inbound_message_id));
    SELECT a.campaign_id INTO v_event FROM public.promo_verification_attempts a
      WHERE a.inbound_message_id = p_inbound_message_id AND a.business_id = p_business_id
        -- The check's own miss row is no hand-off: with no check event (above) it was refused busy, and a
        -- refused message runs again (S6); its attempt insert below does nothing the second time.
        AND a.metadata->>'source' IS DISTINCT FROM 'genuine_check';
    IF NOT FOUND THEN
      SELECT r.campaign_id INTO v_event FROM public.promo_redemptions r
        WHERE r.inbound_message_id = p_inbound_message_id AND r.business_id = p_business_id;
    END IF;
    IF FOUND THEN
      -- Instant Win's claim already recorded this message (the genuine check recorded nothing for it).
      IF p_mode = 'bare' THEN
        RETURN jsonb_build_object('result', 'pass_through', 'replay', true, 'silent_miss', false);
      END IF;
      RETURN jsonb_build_object('result', 'promo_hit', 'replay', true, 'campaign_id', v_event.campaign_id);
    END IF;
  END IF;

  -- 2. Phone limits (Q18 A), per business and phone key, this business-local clock hour.
  PERFORM pg_advisory_xact_lock(hashtext('genuine_rate:' || p_business_id::text || ':' || p_phone_key));
  INSERT INTO public.genuine_phone_hours (business_id, phone_key, hour_start)
  VALUES (p_business_id, p_phone_key, v_hour) ON CONFLICT DO NOTHING;
  SELECT h.attempts, h.not_found INTO v_ph FROM public.genuine_phone_hours h
    WHERE h.business_id = p_business_id AND h.phone_key = p_phone_key AND h.hour_start = v_hour;
  IF v_ph.attempts >= c_phone_limit OR (p_mode <> 'explicit' AND v_ph.not_found >= c_phone_not_found_limit) THEN
    IF p_mode = 'bare' THEN
      -- Not looked up: the menu handles it as today.
      RETURN jsonb_build_object('result', 'pass_through', 'replay', false, 'silent_miss', false);
    END IF;
    UPDATE public.genuine_phone_hours SET over_limit = over_limit + 1
      WHERE business_id = p_business_id AND phone_key = p_phone_key AND hour_start = v_hour;
    RETURN jsonb_build_object('result', 'too_many', 'replay', false,
      'send', private.genuine_claim_notice(p_phone_key, 'too_many'),
      'retry_minutes', greatest(1, ceil(extract(epoch FROM v_next_hour - v_now) / 60))::integer);
  END IF;

  -- 3. Item lookup: only a code of a completed batch matches (F3).
  SELECT c.id, c.status, c.first_checker_key, c.distinct_checkers, c.flagged_at, c.review_state,
         c.checkers_since_dismissal, c.state_changed_at, b.voided_at AS batch_voided_at,
         l.id AS line_id, l.status AS line_status, l.age_check, l.flag_threshold
    INTO v_code
    FROM public.genuine_item_codes c
    JOIN public.genuine_upload_batches b ON b.id = c.batch_id AND b.business_id = c.business_id
    JOIN public.genuine_product_lines l ON l.id = c.product_line_id AND l.business_id = c.business_id
   WHERE c.business_id = p_business_id AND c.normalized_code_hash = p_code_hash AND b.status = 'completed'
   FOR UPDATE OF c;

  IF FOUND THEN
    -- 4. Age (Q9 A): asked before any result on an age-checked line.
    IF v_code.age_check AND NOT EXISTS (SELECT 1 FROM public.genuine_age_confirmations a
        WHERE a.business_id = p_business_id AND a.phone_key = p_phone_key AND a.confirmed_at > v_now - c_age_valid) THEN
      IF p_age_answer IS NULL THEN
        -- Only the question: nothing is recorded or counted (a miss still counts, so this reveals nothing new).
        RETURN jsonb_build_object('result', 'age_question', 'replay', false);
      ELSIF p_age_answer = 'yes' THEN
        INSERT INTO public.genuine_age_confirmations AS a (business_id, phone_key, confirmed_at)
        VALUES (p_business_id, p_phone_key, v_now)
        ON CONFLICT (business_id, phone_key) DO UPDATE SET confirmed_at = EXCLUDED.confirmed_at;
      ELSE
        v_result := 'age_no';
      END IF;
    END IF;

    -- 5. Results.
    IF v_result IS NULL AND (v_code.status = 'void' OR v_code.batch_voided_at IS NOT NULL OR v_code.line_status = 'archived') THEN
      v_result := 'voided';  -- F10a: no genuine claim, no counts
    END IF;
    IF v_result IS NULL THEN
      SELECT r.warned INTO v_warned FROM public.genuine_checker_records r
        WHERE r.item_code_id = v_code.id AND r.phone_key = p_phone_key;
      v_known := FOUND;
      v_flagged := v_code.flagged_at IS NOT NULL AND v_code.review_state <> 'dismissed';
      IF v_code.first_checker_key IS NULL THEN
        v_result := 'first';
        UPDATE public.genuine_item_codes SET first_checked_at = v_now, first_checker_key = p_phone_key, distinct_checkers = 1
          WHERE id = v_code.id;
        INSERT INTO public.genuine_checker_records (item_code_id, phone_key, business_id, first_result, warned, first_checked_at)
        VALUES (v_code.id, p_phone_key, p_business_id, 'first', false, v_now);
      ELSIF v_code.first_checker_key = p_phone_key THEN
        -- F8, Q3 B: the first checker is never warned; after a flag (not dismissed) the reply is not "genuine".
        v_result := CASE WHEN v_flagged THEN 'first_checker_after_flag' ELSE 'repeat_first_checker' END;
      ELSIF v_known THEN
        -- Q27 A: a phone once warned stays warned; otherwise it is warned while the code is flagged.
        IF v_warned OR v_flagged THEN
          v_result := 'repeat_warning';
          IF NOT v_warned THEN
            UPDATE public.genuine_checker_records SET warned = true
              WHERE item_code_id = v_code.id AND phone_key = p_phone_key;
          END IF;
        ELSE
          v_result := 'repeat_below';
        END IF;
      ELSE
        -- A new phone (Q3 B threshold; Q27 A after a dismissal only phones since the dismissal count).
        v_distinct := v_code.distinct_checkers + 1;
        v_since := v_code.checkers_since_dismissal + CASE WHEN v_code.review_state = 'dismissed' THEN 1 ELSE 0 END;
        IF v_flagged THEN
          v_result := 'repeat_warning';
        ELSIF v_code.review_state = 'dismissed' THEN
          v_flag := v_since >= v_code.flag_threshold;
        ELSE
          v_flag := v_distinct >= v_code.flag_threshold;
        END IF;
        IF v_result IS NULL THEN
          v_result := CASE WHEN v_flag THEN 'repeat_warning' ELSE 'repeat_below' END;
        END IF;
        IF v_flag THEN
          -- C6: the flag stamp is strictly later than every earlier stamp (M627's latest-state CHECK), so the
          -- generated state_changed_at moves to it and never backwards, even if a stamp is ahead of this clock.
          v_stamp := greatest(clock_timestamp(),
                              coalesce(v_code.state_changed_at + interval '1 microsecond', '-infinity'::timestamptz));
          UPDATE public.genuine_item_codes
             SET distinct_checkers = v_distinct, checkers_since_dismissal = v_since,
                 flagged_at = v_stamp, review_state = 'open'
           WHERE id = v_code.id;
        ELSE
          UPDATE public.genuine_item_codes SET distinct_checkers = v_distinct, checkers_since_dismissal = v_since
           WHERE id = v_code.id;
        END IF;
        INSERT INTO public.genuine_checker_records (item_code_id, phone_key, business_id, first_result, warned, first_checked_at)
        VALUES (v_code.id, p_phone_key, p_business_id, v_result, v_result = 'repeat_warning', v_now);
      END IF;
    END IF;

    -- 7. The answered check: one event (one billable result message, S22) and the day's counts (C5).
    INSERT INTO public.genuine_check_events (business_id, item_code_id, phone_key, result, inbound_message_id)
    VALUES (p_business_id, v_code.id, p_phone_key, v_result, p_inbound_message_id)
    RETURNING id INTO v_event_id;
    UPDATE public.genuine_phone_hours SET attempts = attempts + 1
      WHERE business_id = p_business_id AND phone_key = p_phone_key AND hour_start = v_hour;
    INSERT INTO public.genuine_line_daily_counts AS t
      (business_id, product_line_id, day, shard, checks, genuine_first_checks, warnings, flagged_codes)
    VALUES (p_business_id, v_code.line_id, v_day, v_shard, 1, (v_result = 'first')::integer,
      (v_result = 'repeat_warning')::integer, v_flag::integer)
    ON CONFLICT (product_line_id, day, shard) DO UPDATE SET
      checks = t.checks + 1, genuine_first_checks = t.genuine_first_checks + EXCLUDED.genuine_first_checks,
      warnings = t.warnings + EXCLUDED.warnings, flagged_codes = t.flagged_codes + EXCLUDED.flagged_codes;
    INSERT INTO public.genuine_business_daily_counts AS t (business_id, day, shard, billable_checks)
    VALUES (p_business_id, v_day, v_shard, 1)
    ON CONFLICT (business_id, day, shard) DO UPDATE SET billable_checks = t.billable_checks + 1;
    RETURN private.genuine_check_answer(v_result, v_event_id, v_code.id, false);
  END IF;

  -- 6. No item code matched.
  IF p_mode = 'bare' THEN
    -- Q8 A: no genuine reply. A live promo code (the active bare-code campaign's, unused or claimed) is not a miss.
    IF EXISTS (SELECT 1 FROM public.promo_campaigns pc
        JOIN public.promo_campaign_codes cc ON cc.campaign_id = pc.id AND cc.business_id = pc.business_id
        WHERE pc.business_id = p_business_id AND pc.accept_bare_codes AND pc.status = 'active'
          AND cc.normalized_code_hash = p_code_hash AND cc.status IN ('unused', 'claimed')) THEN
      RETURN jsonb_build_object('result', 'pass_through', 'replay', false, 'silent_miss', false);
    END IF;
    -- A silent miss: only this phone's own not-found limit (never the ceiling, the counts or billing).
    INSERT INTO public.genuine_silent_misses (inbound_message_id, business_id, phone_key)
    VALUES (p_inbound_message_id, p_business_id, p_phone_key);
    UPDATE public.genuine_phone_hours SET not_found = not_found + 1
      WHERE business_id = p_business_id AND phone_key = p_phone_key AND hour_start = v_hour;
    RETURN jsonb_build_object('result', 'pass_through', 'replay', false, 'silent_miss', true);
  END IF;

  IF p_mode = 'ask_code' THEN
    -- Q8 A, C1: the promo pre-check, only when the active bare-code campaign would still accept an attempt from
    -- this phone, by the claim function's own rules and under its own lock key, with the raw promo phone.
    SELECT pc.id, pc.start_at, pc.end_at, pc.rate_limit_window_minutes, pc.rate_limit_max_attempts,
           pc.max_attempts_per_phone
      INTO v_campaign
      FROM public.promo_campaigns pc
     WHERE pc.business_id = p_business_id AND pc.accept_bare_codes AND pc.status = 'active'
     LIMIT 1;
    IF FOUND AND (v_campaign.start_at IS NULL OR v_now >= v_campaign.start_at)
        AND (v_campaign.end_at IS NULL OR v_now <= v_campaign.end_at) THEN
      PERFORM pg_advisory_xact_lock(hashtext('promo_rate:' || v_campaign.id::text || ':' || p_promo_phone));
      IF (SELECT count(*) FROM public.promo_verification_attempts a
            WHERE a.campaign_id = v_campaign.id AND a.phone_e164 = p_promo_phone
              AND a.created_at > v_now - (v_campaign.rate_limit_window_minutes || ' minutes')::interval)
           < v_campaign.rate_limit_max_attempts
         AND (SELECT count(*) FROM public.promo_verification_attempts a
            WHERE a.campaign_id = v_campaign.id AND a.phone_e164 = p_promo_phone)
           < v_campaign.max_attempts_per_phone THEN
        v_promo_open := true;
        IF EXISTS (SELECT 1 FROM public.promo_campaign_codes cc
            WHERE cc.business_id = p_business_id AND cc.campaign_id = v_campaign.id
              AND cc.normalized_code_hash = p_code_hash AND cc.status IN ('unused', 'claimed')) THEN
          -- C2: a hit records nothing here; the bot passes it to the unchanged bare-code promo path.
          RETURN jsonb_build_object('result', 'promo_hit', 'replay', false, 'campaign_id', v_campaign.id);
        END IF;
      END IF;
    END IF;
  ELSIF v_ph.not_found >= c_phone_not_found_limit THEN
    -- 'explicit': the code was looked up and not found, and the phone is over its not-found limit.
    UPDATE public.genuine_phone_hours SET over_limit = over_limit + 1
      WHERE business_id = p_business_id AND phone_key = p_phone_key AND hour_start = v_hour;
    RETURN jsonb_build_object('result', 'too_many', 'replay', false,
      'send', private.genuine_claim_notice(p_phone_key, 'too_many'),
      'retry_minutes', greatest(1, ceil(extract(epoch FROM v_next_hour - v_now) / 60))::integer);
  END IF;

  -- The brand's not-found ceiling this hour (Q18 A, F25).
  SELECT coalesce((SELECT n.per_hour FROM public.genuine_not_found_ceilings n WHERE n.business_id = p_business_id),
    c_default_ceiling) INTO v_ceiling;
  INSERT INTO public.genuine_business_hours (business_id, hour_start)
  VALUES (p_business_id, v_hour) ON CONFLICT DO NOTHING;
  SELECT h.not_found, h.ceiling_alert_at INTO v_bh FROM public.genuine_business_hours h
    WHERE h.business_id = p_business_id AND h.hour_start = v_hour FOR UPDATE;
  UPDATE public.genuine_phone_hours SET attempts = attempts + 1, not_found = not_found + 1
    WHERE business_id = p_business_id AND phone_key = p_phone_key AND hour_start = v_hour;
  IF v_promo_open THEN
    -- Q8 A: the miss is one 'invalid' attempt of the campaign, once per message.
    -- Recorded before the ceiling check so promo caps stay enforced even when the brand is over its ceiling.
    -- Tagged, so the redelivery lookup in step 1 never takes it for a promo hand-off receipt.
    INSERT INTO public.promo_verification_attempts
      (business_id, campaign_id, phone_e164, submitted_code_hash, result, inbound_message_id, metadata)
    VALUES (p_business_id, v_campaign.id, p_promo_phone, p_code_hash, 'invalid', p_inbound_message_id,
      jsonb_build_object('source', 'genuine_check'))
    ON CONFLICT (inbound_message_id) WHERE inbound_message_id IS NOT NULL DO NOTHING;
  END IF;
  IF v_bh.not_found >= v_ceiling THEN
    v_alert_due := v_bh.ceiling_alert_at IS NULL;
    UPDATE public.genuine_business_hours
       SET over_ceiling = over_ceiling + 1, ceiling_alert_at = coalesce(ceiling_alert_at, v_now)
     WHERE business_id = p_business_id AND hour_start = v_hour;
    RETURN jsonb_build_object('result', 'busy', 'replay', false,
      'send', private.genuine_claim_notice(p_phone_key, 'busy'), 'next_hour', v_next_hour,
      'ceiling_alert_due', v_alert_due);
  END IF;
  INSERT INTO public.genuine_check_events (business_id, submitted_code_hash, phone_key, result, inbound_message_id)
  VALUES (p_business_id, p_code_hash, p_phone_key, 'not_found', p_inbound_message_id)
  RETURNING id INTO v_event_id;
  UPDATE public.genuine_business_hours SET not_found = not_found + 1
    WHERE business_id = p_business_id AND hour_start = v_hour;
  INSERT INTO public.genuine_business_daily_counts AS t (business_id, day, shard, not_found_checks, billable_checks)
  VALUES (p_business_id, v_day, v_shard, 1, 1)
  ON CONFLICT (business_id, day, shard) DO UPDATE SET
    not_found_checks = t.not_found_checks + 1, billable_checks = t.billable_checks + 1;
  RETURN private.genuine_check_answer('not_found', v_event_id, NULL, false);
END
$function$;

-- ── 10. The not-found ceiling, set with its audit row (F25) ──
CREATE OR REPLACE FUNCTION private.genuine_set_not_found_ceiling(p_business_id uuid, p_changed_by uuid, p_per_hour integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M628: one transaction sets the ceiling and records the admin, the old value (the default when none was set)
-- and the new value. The caller (an admin API route) has already checked the admin.
DECLARE
  c_default_ceiling CONSTANT integer := 2000;
  v_old integer;
BEGIN
  IF p_business_id IS NULL OR p_changed_by IS NULL THEN
    RAISE EXCEPTION 'genuine_set_not_found_ceiling: business and admin required' USING ERRCODE = '22023';
  END IF;
  IF p_per_hour IS NULL OR p_per_hour < 0 THEN
    RAISE EXCEPTION 'genuine_set_not_found_ceiling: bad ceiling' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id) THEN
    RAISE EXCEPTION 'genuine_set_not_found_ceiling: unknown business' USING ERRCODE = 'P0002';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('genuine_ceiling:' || p_business_id::text));
  SELECT coalesce((SELECT n.per_hour FROM public.genuine_not_found_ceilings n WHERE n.business_id = p_business_id),
    c_default_ceiling) INTO v_old;
  INSERT INTO public.genuine_not_found_ceilings AS n (business_id, per_hour, updated_at, updated_by)
  VALUES (p_business_id, p_per_hour, now(), p_changed_by)
  ON CONFLICT (business_id) DO UPDATE SET per_hour = EXCLUDED.per_hour, updated_at = EXCLUDED.updated_at,
    updated_by = EXCLUDED.updated_by;
  INSERT INTO public.genuine_not_found_ceiling_changes (business_id, changed_by, old_per_hour, new_per_hour)
  VALUES (p_business_id, p_changed_by, v_old, p_per_hour);
  RETURN jsonb_build_object('old_per_hour', v_old, 'new_per_hour', p_per_hour);
END
$function$;

-- ── 11. svc_ wrappers (SECURITY INVOKER) ──
CREATE OR REPLACE FUNCTION public.svc_genuine_check(
  p_business_id uuid, p_code_hash text, p_phone_key text, p_promo_phone text, p_inbound_message_id text,
  p_mode text, p_age_answer text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.genuine_check(p_business_id, p_code_hash, p_phone_key, p_promo_phone, p_inbound_message_id,
  p_mode, p_age_answer) $function$;

CREATE OR REPLACE FUNCTION public.svc_genuine_claim_notice(p_phone_key text, p_kind text)
 RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.genuine_claim_notice(p_phone_key, p_kind) $function$;

CREATE OR REPLACE FUNCTION public.svc_genuine_set_not_found_ceiling(p_business_id uuid, p_changed_by uuid, p_per_hour integer)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.genuine_set_not_found_ceiling(p_business_id, p_changed_by, p_per_hour) $function$;

-- ── 12. Function grants ──
GRANT USAGE ON SCHEMA private TO service_role;
REVOKE ALL ON FUNCTION private.genuine_check_answer(text, uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.genuine_check(uuid, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.genuine_check(uuid, text, text, text, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION private.genuine_claim_notice(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.genuine_claim_notice(text, text) TO service_role;
REVOKE ALL ON FUNCTION private.genuine_set_not_found_ceiling(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.genuine_set_not_found_ceiling(uuid, uuid, integer) TO service_role;
REVOKE ALL ON FUNCTION public.svc_genuine_check(uuid, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_genuine_check(uuid, text, text, text, text, text, text) TO service_role;
REVOKE ALL ON FUNCTION public.svc_genuine_claim_notice(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_genuine_claim_notice(text, text) TO service_role;
REVOKE ALL ON FUNCTION public.svc_genuine_set_not_found_ceiling(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_genuine_set_not_found_ceiling(uuid, uuid, integer) TO service_role;

-- ── 13. Self-check (DB-002, DB-003, S5, S6) ──
DO $m628_verify$
DECLARE v_table text; v_priv text; v_fn record;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['genuine_phone_hours', 'genuine_business_hours', 'genuine_notices',
    'genuine_silent_misses', 'genuine_not_found_ceilings', 'genuine_not_found_ceiling_changes'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = format('public.%I', v_table)::regclass) THEN
      RAISE EXCEPTION 'M628 verify: RLS off on %', v_table;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = format('public.%I', v_table)::regclass) THEN
      RAISE EXCEPTION 'M628 verify: unexpected policy on %', v_table;
    END IF;
    FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege('anon', format('public.%I', v_table), v_priv)
         OR has_table_privilege('authenticated', format('public.%I', v_table), v_priv) THEN
        RAISE EXCEPTION 'M628 verify: client role has % on %', v_priv, v_table;
      END IF;
      IF has_table_privilege('service_role', format('public.%I', v_table), v_priv)
         <> (v_priv IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')) THEN
        RAISE EXCEPTION 'M628 verify: service_role % on %', v_priv, v_table;
      END IF;
    END LOOP;
  END LOOP;
  FOR v_fn IN SELECT p.oid, p.oid::regprocedure::text AS sig, p.prosecdef, p.proconfig, n.nspname
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE (n.nspname = 'private' AND p.proname IN ('genuine_check', 'genuine_claim_notice', 'genuine_set_not_found_ceiling',
               'genuine_check_answer'))
         OR (n.nspname = 'public' AND p.proname IN ('svc_genuine_check', 'svc_genuine_claim_notice',
               'svc_genuine_set_not_found_ceiling')) LOOP
    IF v_fn.nspname = 'private' AND v_fn.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN
      RAISE EXCEPTION 'M628 verify: % search_path', v_fn.sig;
    END IF;
    IF v_fn.nspname = 'public' AND (v_fn.prosecdef OR v_fn.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']) THEN
      RAISE EXCEPTION 'M628 verify: wrapper % attributes', v_fn.sig;
    END IF;
    IF v_fn.prosecdef <> (v_fn.sig <> 'private.genuine_check_answer(text,uuid,uuid,boolean)' AND v_fn.nspname = 'private') THEN
      RAISE EXCEPTION 'M628 verify: % security', v_fn.sig;
    END IF;
    IF has_function_privilege('anon', v_fn.oid, 'EXECUTE') OR has_function_privilege('authenticated', v_fn.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'M628 verify: client role may execute %', v_fn.sig;
    END IF;
    IF has_function_privilege('service_role', v_fn.oid, 'EXECUTE')
       <> (v_fn.sig <> 'private.genuine_check_answer(text,uuid,uuid,boolean)') THEN
      RAISE EXCEPTION 'M628 verify: service_role EXECUTE on %', v_fn.sig;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE (n.nspname = 'private' AND p.proname IN ('genuine_check', 'genuine_claim_notice', 'genuine_set_not_found_ceiling',
               'genuine_check_answer'))
         OR (n.nspname = 'public' AND p.proname IN ('svc_genuine_check', 'svc_genuine_claim_notice',
               'svc_genuine_set_not_found_ceiling'))) <> 7 THEN
    RAISE EXCEPTION 'M628 verify: expected exactly 7 functions';
  END IF;
END $m628_verify$;
