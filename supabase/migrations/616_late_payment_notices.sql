-- M616: late payment notice claim/stamp (late payment part 3, L3).
--
-- Requirements: late payment requirements r6.1 (approved 2026-12-03), part L3:
-- S11 (claim column -> send -> mark sent), F20 (shop alert + email), LU1 (admin
-- email), R9/R10. CTO-16 (coordinator 2026-12-03): the late tables are written
-- only by private SECURITY DEFINER functions behind public.svc_* invoker
-- wrappers; service_role may only read. This adds the only writers L3 needs: a
-- claim and a stamp for the notice columns M601 created
-- (shop_notice_claimed_at/sent_at, admin_email_claimed_at/sent_at). It follows
-- the svc_claim_email_mark / svc_stamp_email_mark precedent (refund F63, M573):
-- claim once (or retry after an hour if the send failed), send in the app, then
-- stamp sent, so two workers never both send. The reconciliation job retries an
-- unstamped claim (S11). The customer notice columns are L4, untouched here.
--
-- Numbered 616, above the release lock (observed through 614): a number at or
-- below the lock fails release-v3-admission (Owner #813 precedent).
--
-- Additive: creates two private writers and their svc_ wrappers only. Changes no
-- existing table, column, function, trigger, grant, policy or row. The notice
-- columns are not in the M601 record guard's immutable or state checks, so a
-- notice-only update passes it. Forward-only; safe to re-run (the self-check at
-- the end must pass each time).

-- ── 1. Claim a notice, then stamp it sent ──
CREATE OR REPLACE FUNCTION private.late_payment_claim_notice(p_record_id uuid, p_which text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M616: claim one notice (shop or admin) for a late record. 'claimed' means this
-- caller should send it; 'already_sent' and 'in_progress' mean it must not. A
-- failed send leaves the claim set with no stamp; an hour later the claim is
-- reclaimable, so the reconciliation job resends it (S11).
DECLARE rec record;
BEGIN
  IF p_which IS NULL OR p_which NOT IN ('shop', 'admin') THEN
    RAISE EXCEPTION 'late_notice_invalid_which' USING ERRCODE = '22023';
  END IF;
  SELECT id, shop_notice_claimed_at, shop_notice_sent_at, admin_email_claimed_at, admin_email_sent_at
    INTO rec FROM public.late_payments WHERE id = p_record_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'late_notice_record_not_found' USING ERRCODE = 'P0002';
  END IF;
  -- 'retry' is false on the first claim (no claim stamped yet) and true on a
  -- reclaim after a failed send, so the caller fires a once-only side effect
  -- (the dashboard alert) on the first claim only, while the email still retries.
  IF p_which = 'shop' THEN
    IF rec.shop_notice_sent_at IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'already_sent', 'which', 'shop');
    END IF;
    IF rec.shop_notice_claimed_at IS NULL THEN
      UPDATE public.late_payments SET shop_notice_claimed_at = now() WHERE id = p_record_id;
      RETURN jsonb_build_object('status', 'claimed', 'which', 'shop', 'retry', false);
    END IF;
    IF rec.shop_notice_claimed_at < now() - interval '1 hour' THEN
      UPDATE public.late_payments SET shop_notice_claimed_at = now() WHERE id = p_record_id;
      RETURN jsonb_build_object('status', 'claimed', 'which', 'shop', 'retry', true);
    END IF;
    RETURN jsonb_build_object('status', 'in_progress', 'which', 'shop');
  ELSE
    IF rec.admin_email_sent_at IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'already_sent', 'which', 'admin');
    END IF;
    IF rec.admin_email_claimed_at IS NULL THEN
      UPDATE public.late_payments SET admin_email_claimed_at = now() WHERE id = p_record_id;
      RETURN jsonb_build_object('status', 'claimed', 'which', 'admin', 'retry', false);
    END IF;
    IF rec.admin_email_claimed_at < now() - interval '1 hour' THEN
      UPDATE public.late_payments SET admin_email_claimed_at = now() WHERE id = p_record_id;
      RETURN jsonb_build_object('status', 'claimed', 'which', 'admin', 'retry', true);
    END IF;
    RETURN jsonb_build_object('status', 'in_progress', 'which', 'admin');
  END IF;
END
$function$;

CREATE OR REPLACE FUNCTION private.late_payment_stamp_notice(p_record_id uuid, p_which text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M616: stamp a notice sent (idempotent: only the first stamp wins). Returns
-- whether this call did the stamping.
BEGIN
  IF p_which = 'shop' THEN
    UPDATE public.late_payments SET shop_notice_sent_at = now()
      WHERE id = p_record_id AND shop_notice_sent_at IS NULL;
  ELSIF p_which = 'admin' THEN
    UPDATE public.late_payments SET admin_email_sent_at = now()
      WHERE id = p_record_id AND admin_email_sent_at IS NULL;
  ELSE
    RAISE EXCEPTION 'late_notice_invalid_which' USING ERRCODE = '22023';
  END IF;
  RETURN FOUND;
END
$function$;

-- ── 2. Wrappers for the app (M601 / M518 pattern) ──
CREATE OR REPLACE FUNCTION public.svc_late_payment_claim_notice(p_record_id uuid, p_which text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.late_payment_claim_notice(p_record_id, p_which) $function$;

CREATE OR REPLACE FUNCTION public.svc_late_payment_stamp_notice(p_record_id uuid, p_which text)
 RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.late_payment_stamp_notice(p_record_id, p_which) $function$;

-- ── 3. Grants (writers reached only through the wrappers; service_role only) ──
REVOKE ALL ON FUNCTION private.late_payment_claim_notice(uuid, text), private.late_payment_stamp_notice(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.late_payment_claim_notice(uuid, text), private.late_payment_stamp_notice(uuid, text)
  TO service_role;
REVOKE ALL ON FUNCTION public.svc_late_payment_claim_notice(uuid, text), public.svc_late_payment_stamp_notice(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_late_payment_claim_notice(uuid, text), public.svc_late_payment_stamp_notice(uuid, text)
  TO service_role;

-- ── 4. Verification (DB-001/DB-002/DB-006) ──
DO $m616_verify$
DECLARE v_sig text;
BEGIN
  -- Writers: definer, empty search_path; their wrappers: invoker, fixed search_path.
  FOREACH v_sig IN ARRAY ARRAY['private.late_payment_claim_notice(uuid,text)', 'private.late_payment_stamp_notice(uuid,text)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND prosecdef AND proconfig = ARRAY['search_path=""']) THEN
      RAISE EXCEPTION 'M616 verify: % writer attributes', v_sig;
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY['public.svc_late_payment_claim_notice(uuid,text)', 'public.svc_late_payment_stamp_notice(uuid,text)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND NOT prosecdef AND proconfig = ARRAY['search_path=public, pg_temp']) THEN
      RAISE EXCEPTION 'M616 verify: % wrapper attributes', v_sig;
    END IF;
  END LOOP;
  -- Grants: service_role EXECUTE only; never a client role.
  FOREACH v_sig IN ARRAY ARRAY['private.late_payment_claim_notice(uuid,text)', 'private.late_payment_stamp_notice(uuid,text)',
      'public.svc_late_payment_claim_notice(uuid,text)', 'public.svc_late_payment_stamp_notice(uuid,text)'] LOOP
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M616 verify: % grants', v_sig;
    END IF;
  END LOOP;
  -- The late tables stay service_role SELECT-only (M601 unchanged): no new write grant leaked in.
  FOREACH v_sig IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE'] LOOP
    IF has_table_privilege('service_role', 'public.late_payments', v_sig) THEN
      RAISE EXCEPTION 'M616 verify: service_role gained % on late_payments', v_sig;
    END IF;
  END LOOP;
END $m616_verify$;
