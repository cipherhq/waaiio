-- #1383 Verify PR6: separate check digest and managed inventory authority after M641.
-- Immutable M628 remains installed but both obsolete service-callable signatures are revoked.
-- No application wiring, no provider calls and no new worker admission grants.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE public.businesses IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.genuine_product_lines,
  public.genuine_upload_batches,
  public.genuine_item_codes,
  public.genuine_checker_records,
  public.genuine_check_events,
  public.genuine_reports,
  public.genuine_age_confirmations,
  public.genuine_line_daily_counts,
  public.genuine_business_daily_counts,
  public.genuine_phone_hours,
  public.genuine_business_hours,
  public.genuine_notices,
  public.genuine_silent_misses,
  public.genuine_brand_capacity,
  public.genuine_batch_jobs,
  public.genuine_validation_rows,
  public.genuine_void_jobs,
  public.genuine_export_jobs,
  public.genuine_export_parts,
  public.genuine_export_link_audit IN ACCESS EXCLUSIVE MODE;
LOCK TABLE storage.objects IN SHARE ROW EXCLUSIVE MODE;

DO $m642_preflight$
DECLARE f record;
BEGIN
  IF EXISTS(SELECT 1 FROM public.genuine_product_lines)
     OR EXISTS(SELECT 1 FROM public.genuine_upload_batches)
     OR EXISTS(SELECT 1 FROM public.genuine_item_codes)
     OR EXISTS(SELECT 1 FROM public.genuine_checker_records)
     OR EXISTS(SELECT 1 FROM public.genuine_check_events)
     OR EXISTS(SELECT 1 FROM public.genuine_reports)
     OR EXISTS(SELECT 1 FROM public.genuine_age_confirmations)
     OR EXISTS(SELECT 1 FROM public.genuine_line_daily_counts)
     OR EXISTS(SELECT 1 FROM public.genuine_business_daily_counts)
     OR EXISTS(SELECT 1 FROM public.genuine_phone_hours)
     OR EXISTS(SELECT 1 FROM public.genuine_business_hours)
     OR EXISTS(SELECT 1 FROM public.genuine_notices)
     OR EXISTS(SELECT 1 FROM public.genuine_silent_misses)
     OR EXISTS(SELECT 1 FROM public.genuine_brand_capacity)
     OR EXISTS(SELECT 1 FROM public.genuine_batch_jobs)
     OR EXISTS(SELECT 1 FROM public.genuine_validation_rows)
     OR EXISTS(SELECT 1 FROM public.genuine_void_jobs)
     OR EXISTS(SELECT 1 FROM public.genuine_export_jobs)
     OR EXISTS(SELECT 1 FROM public.genuine_export_parts)
     OR EXISTS(SELECT 1 FROM public.genuine_export_link_audit)
     OR EXISTS(SELECT 1 FROM storage.objects WHERE bucket_id IN ('genuine-imports','genuine-exports'))
     OR EXISTS(SELECT 1 FROM public.promo_verification_attempts WHERE metadata->>'source'='genuine_check') THEN
    RAISE EXCEPTION 'M642 requires separate review of existing Verify inventory or use';
  END IF;
  IF to_regclass('private.genuine_v2_use_642') IS NOT NULL THEN
    IF EXISTS(SELECT 1 FROM private.genuine_v2_use_642) THEN
      RAISE EXCEPTION 'M642 requires separate review of durable Verify v2 use';
    END IF;
  END IF;
  IF (has_function_privilege('service_role','private.genuine_check(uuid,text,text,text,text,text,text)','EXECUTE')
       IS DISTINCT FROM (to_regclass('private.genuine_v2_use_642') IS NULL))
     OR (has_function_privilege('service_role','public.svc_genuine_check(uuid,text,text,text,text,text,text)','EXECUTE')
       IS DISTINCT FROM (to_regclass('private.genuine_v2_use_642') IS NULL)) THEN
    RAISE EXCEPTION 'M642 predecessor service grants differ';
  END IF;
  FOR f IN SELECT p.oid, p.proowner, p.prosecdef, p.proconfig, p.prosrc, n.nspname
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE p.oid IN ('private.genuine_check(uuid,text,text,text,text,text,text)'::regprocedure,
                      'public.svc_genuine_check(uuid,text,text,text,text,text,text)'::regprocedure) LOOP
    IF pg_get_userbyid(f.proowner)<>'postgres'
       OR (f.nspname='private' AND (NOT f.prosecdef OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""']
           OR encode(sha256(convert_to(f.prosrc,'UTF8')),'hex')<>'65c1b2c6c59e27f3ec56b2bb28e0bd7de8bed863bebff7eabfc4f88f6b5a9e0a'))
       OR (f.nspname='public' AND (f.prosecdef OR f.proconfig IS DISTINCT FROM ARRAY['search_path=public, pg_temp']
           OR encode(sha256(convert_to(f.prosrc,'UTF8')),'hex')<>'ff7acc9811e44ea89c7d6b3cdbb6f4d8ee2784188f97a109831a20dfcdfdda4b'))
       OR EXISTS(SELECT 1 FROM aclexplode(COALESCE((SELECT proacl FROM pg_proc WHERE oid=f.oid),acldefault('f',f.proowner))) a
                 WHERE a.grantee NOT IN (f.proowner,'service_role'::regrole) OR a.is_grantable) THEN
      RAISE EXCEPTION 'M642 predecessor function attributes differ';
    END IF;
  END LOOP;
END $m642_preflight$;

-- A singleton retained independently of each brand and the counter retention windows.
CREATE TABLE IF NOT EXISTS private.genuine_v2_use_642 (
  singleton boolean PRIMARY KEY CHECK (singleton),
  first_used_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE private.genuine_v2_use_642 OWNER TO postgres;
ALTER TABLE private.genuine_v2_use_642 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.genuine_v2_use_642 FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.genuine_mark_v2_use()
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF NOT EXISTS(SELECT 1 FROM private.genuine_v2_use_642) THEN
    INSERT INTO private.genuine_v2_use_642(singleton) VALUES(true) ON CONFLICT DO NOTHING;
  END IF;
END; $$;

-- Only actual managed inventory admission establishes v2 publication provenance. Ordinary
-- promo writes and unchanged notice/ceiling RPCs do not invoke this trigger.
CREATE OR REPLACE FUNCTION private.genuine_mark_managed_use_642()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM private.genuine_mark_v2_use();
  RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS genuine_mark_line_use_642 ON public.genuine_product_lines;
CREATE TRIGGER genuine_mark_line_use_642 BEFORE INSERT OR UPDATE ON public.genuine_product_lines
  FOR EACH ROW WHEN (NEW.contract_admitted_at IS NOT NULL) EXECUTE FUNCTION private.genuine_mark_managed_use_642();
DROP TRIGGER IF EXISTS genuine_mark_batch_use_642 ON public.genuine_upload_batches;
CREATE TRIGGER genuine_mark_batch_use_642 BEFORE INSERT OR UPDATE ON public.genuine_upload_batches
  FOR EACH ROW WHEN (NEW.admitted_generation IS NOT NULL) EXECUTE FUNCTION private.genuine_mark_managed_use_642();

CREATE OR REPLACE FUNCTION private.genuine_check_answer_v2(p_result text, p_event_id uuid, p_code_id uuid, p_replay boolean)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
-- M642: the result, its check event and, for the results that show them (F7–F9), the line's display fields and
-- the code's counts. A voided code, an age NO and a not-found check show none (F10, F10a).
  SELECT jsonb_build_object('result', p_result, 'replay', p_replay, 'check_event_id', p_event_id)
    || CASE WHEN p_result IN ('first', 'repeat_first_checker', 'first_checker_after_flag', 'repeat_below', 'repeat_warning')
      THEN coalesce((SELECT jsonb_build_object('product_line_id', l.id, 'product_name', l.product_name, 'batch_label', l.batch_label,
              'made_on', l.made_on, 'made_at', l.made_at, 'best_before', l.best_before, 'best_before_precision', l.best_before_precision, 'note', l.note,
              'first_checked_at', c.first_checked_at, 'distinct_checkers', c.distinct_checkers,
              'checkers_since_dismissal', c.checkers_since_dismissal)
            FROM public.genuine_item_codes c
            JOIN public.genuine_product_lines l ON l.id = c.product_line_id AND l.business_id = c.business_id
            WHERE c.id = p_code_id), '{}'::jsonb)
      ELSE '{}'::jsonb END
$function$;

CREATE OR REPLACE FUNCTION private.genuine_check_v2(
  p_business_id uuid, p_genuine_hash text, p_promo_hash text, p_phone_key text, p_promo_phone text, p_inbound_message_id text,
  p_mode text, p_age_answer text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M642: same M628 result and accounting rules, with separate digest domains and managed inventory.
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
  PERFORM private.genuine_rc_641();
  IF p_business_id IS NULL THEN
    RAISE EXCEPTION 'genuine_check: business required' USING ERRCODE = '22023';
  END IF;
  IF p_genuine_hash IS NULL OR p_genuine_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'genuine_check: bad code hash' USING ERRCODE = '22023';
  END IF;
  IF p_phone_key IS NULL OR p_phone_key !~ '^[0-9a-f]{64}$' OR p_phone_key = p_genuine_hash THEN
    RAISE EXCEPTION 'genuine_check: bad phone key' USING ERRCODE = '22023';
  END IF;
  IF p_inbound_message_id IS NULL OR length(p_inbound_message_id) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'genuine_check: inbound message id required' USING ERRCODE = '22023';
  END IF;
  IF p_mode IS NULL OR p_mode NOT IN ('explicit', 'bare', 'ask_code') THEN
    RAISE EXCEPTION 'genuine_check: bad mode' USING ERRCODE = '22023';
  END IF;
  IF (p_mode IN ('bare', 'ask_code') AND p_promo_hash IS NULL)
     OR (p_promo_hash IS NOT NULL AND (p_promo_hash !~ '^[0-9a-f]{64}$'
          OR p_promo_hash IN (p_genuine_hash, p_phone_key))) THEN
    RAISE EXCEPTION 'genuine_check_v2: invalid promo digest domain' USING ERRCODE = '22023';
  END IF;
  IF p_mode = 'ask_code' AND (p_promo_phone IS NULL OR length(p_promo_phone) NOT BETWEEN 1 AND 32) THEN
    RAISE EXCEPTION 'genuine_check: promo phone required at the ask-code step' USING ERRCODE = '22023';
  END IF;
  IF p_age_answer IS NOT NULL AND p_age_answer NOT IN ('yes', 'no') THEN
    RAISE EXCEPTION 'genuine_check: bad age answer' USING ERRCODE = '22023';
  END IF;

  -- 1. Redelivery: a message already handled returns its first result and changes nothing.
  PERFORM pg_advisory_xact_lock(hashtext('genuine_msg:' || p_inbound_message_id));
  SELECT e.id, e.business_id, e.phone_key, e.result, e.item_code_id INTO v_event
    FROM public.genuine_check_events e WHERE e.inbound_message_id = p_inbound_message_id;
  IF FOUND THEN
    IF v_event.business_id <> p_business_id OR v_event.phone_key <> p_phone_key THEN
      RAISE EXCEPTION 'genuine_check: message id belongs to another check' USING ERRCODE = '22023';
    END IF;
    RETURN private.genuine_check_answer_v2(v_event.result, v_event.id, v_event.item_code_id, true);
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

  SELECT b.timezone INTO v_tz FROM public.businesses b WHERE b.id = p_business_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'genuine_check: unknown business' USING ERRCODE = 'P0002';
  END IF;
  -- M641 admission and capability writers take the same brand row FOR UPDATE. Shared checks
  -- can overlap one another and promo FK reads, but cannot overlap an authority or generation change.
  IF private.genuine_grant_641(p_business_id) IS NULL THEN
    RETURN CASE WHEN p_mode = 'bare'
      THEN jsonb_build_object('result', 'pass_through', 'replay', false, 'silent_miss', false)
      ELSE jsonb_build_object('result', 'unavailable', 'replay', false) END;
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

  -- The first mutable v2 path establishes durable usage, even for a subsequently refused attempt.
  PERFORM private.genuine_mark_v2_use();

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
         l.id AS line_id, l.status AS line_status, l.age_check, l.flag_threshold,
         b.admitted_generation, l.admission_generation
    INTO v_code
    FROM public.genuine_item_codes c
    JOIN public.genuine_upload_batches b ON b.id = c.batch_id AND b.business_id = c.business_id
    JOIN public.genuine_product_lines l ON l.id = c.product_line_id AND l.business_id = c.business_id
   WHERE c.business_id = p_business_id AND c.normalized_code_hash = p_genuine_hash AND b.status = 'completed'
     AND b.completion_sequence IS NOT NULL AND b.admitted_generation IS NOT NULL
     AND l.contract_admitted_at IS NOT NULL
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
    IF v_result IS NULL AND (v_code.status = 'void' OR v_code.batch_voided_at IS NOT NULL OR v_code.line_status = 'archived'
        OR v_code.admitted_generation < v_code.admission_generation) THEN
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
    RETURN private.genuine_check_answer_v2(v_result, v_event_id, v_code.id, false);
  END IF;

  -- 6. No item code matched.
  IF p_mode = 'bare' THEN
    -- Q8 A: no genuine reply. A live promo code (the active bare-code campaign's, unused or claimed) is not a miss.
    IF EXISTS (SELECT 1 FROM public.promo_campaigns pc
        JOIN public.promo_campaign_codes cc ON cc.campaign_id = pc.id AND cc.business_id = pc.business_id
        WHERE pc.business_id = p_business_id AND pc.accept_bare_codes AND pc.status = 'active'
          AND cc.normalized_code_hash = p_promo_hash AND cc.status IN ('unused', 'claimed')) THEN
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
              AND cc.normalized_code_hash = p_promo_hash AND cc.status IN ('unused', 'claimed')) THEN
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
    VALUES (p_business_id, v_campaign.id, p_promo_phone, p_promo_hash, 'invalid', p_inbound_message_id,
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
  VALUES (p_business_id, p_genuine_hash, p_phone_key, 'not_found', p_inbound_message_id)
  RETURNING id INTO v_event_id;
  UPDATE public.genuine_business_hours SET not_found = not_found + 1
    WHERE business_id = p_business_id AND hour_start = v_hour;
  INSERT INTO public.genuine_business_daily_counts AS t (business_id, day, shard, not_found_checks, billable_checks)
  VALUES (p_business_id, v_day, v_shard, 1, 1)
  ON CONFLICT (business_id, day, shard) DO UPDATE SET
    not_found_checks = t.not_found_checks + 1, billable_checks = t.billable_checks + 1;
  RETURN private.genuine_check_answer_v2('not_found', v_event_id, NULL, false);
END
$function$;

CREATE OR REPLACE FUNCTION public.svc_genuine_check_v2(
  p_business_id uuid, p_genuine_hash text, p_promo_hash text, p_phone_key text, p_promo_phone text, p_inbound_message_id text,
  p_mode text, p_age_answer text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.genuine_check_v2(p_business_id,p_genuine_hash,p_promo_hash,p_phone_key,p_promo_phone,p_inbound_message_id,
  p_mode,p_age_answer) $function$;

ALTER FUNCTION private.genuine_mark_v2_use() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_mark_v2_use() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_mark_managed_use_642() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_mark_managed_use_642() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_check_answer_v2(text,uuid,uuid,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_check_answer_v2(text,uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_check_v2(uuid,text,text,text,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_check_v2(uuid,text,text,text,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION public.svc_genuine_check_v2(uuid,text,text,text,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_check_v2(uuid,text,text,text,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_check_v2(uuid,text,text,text,text,text,text,text) TO service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_check_v2(uuid,text,text,text,text,text,text,text) TO service_role;
REVOKE ALL ON FUNCTION private.genuine_check(uuid,text,text,text,text,text,text),public.svc_genuine_check(uuid,text,text,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;

DO $m642_verify$
DECLARE f record; sig regprocedure;
BEGIN
  FOREACH sig IN ARRAY ARRAY[
    'private.genuine_mark_v2_use()'::regprocedure,
    'private.genuine_mark_managed_use_642()'::regprocedure,
    'private.genuine_check_answer_v2(text,uuid,uuid,boolean)'::regprocedure,
    'private.genuine_check_v2(uuid,text,text,text,text,text,text,text)'::regprocedure,
    'public.svc_genuine_check_v2(uuid,text,text,text,text,text,text,text)'::regprocedure] LOOP
    SELECT p.*,n.nspname INTO STRICT f FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.oid=sig;
    IF pg_get_userbyid(f.proowner)<>'postgres'
       OR f.prosecdef<>(f.proname IN ('genuine_check_v2','genuine_mark_managed_use_642'))
       OR f.proconfig IS DISTINCT FROM (CASE WHEN f.nspname='public' THEN ARRAY['search_path=public, pg_temp'] ELSE ARRAY['search_path=""'] END)
       OR has_function_privilege('anon',sig,'EXECUTE') OR has_function_privilege('authenticated',sig,'EXECUTE')
       OR has_function_privilege('service_role',sig,'EXECUTE')<>(f.proname IN ('genuine_check_v2','svc_genuine_check_v2'))
       OR EXISTS(SELECT 1 FROM aclexplode(COALESCE(f.proacl,acldefault('f',f.proowner))) a
                 WHERE a.grantee=0 OR a.is_grantable) THEN
      RAISE EXCEPTION 'M642 verify: unexpected function authority: %',sig;
    END IF;
  END LOOP;
  IF has_function_privilege('service_role','private.genuine_check(uuid,text,text,text,text,text,text)','EXECUTE')
     OR has_function_privilege('service_role','public.svc_genuine_check(uuid,text,text,text,text,text,text)','EXECUTE')
     OR NOT (SELECT relrowsecurity AND pg_get_userbyid(relowner)='postgres' FROM pg_class WHERE oid='private.genuine_v2_use_642'::regclass)
     OR EXISTS(SELECT 1 FROM pg_policy WHERE polrelid='private.genuine_v2_use_642'::regclass)
     OR EXISTS(SELECT 1 FROM pg_class c,LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a
                WHERE c.oid='private.genuine_v2_use_642'::regclass AND a.grantee<>c.relowner) THEN
    RAISE EXCEPTION 'M642 verify: obsolete authority or marker ACL';
  END IF;
END $m642_verify$;
COMMIT;
