-- 591: a customer's refund request follows the refund that pays it
-- (Owner 2026-12-07, D4 "Wait for Paystack to finish").
--
-- Approving a request claims it ('processing') before money moves (#1280). A
-- provider often accepts a refund and finishes it later (Paystack 'pending',
-- Stripe pending, unfinalized). The request now follows that refund:
--   refunds.status -> 'success' or 'merchant_settled'  request -> 'approved'
--   refunds.status -> 'failed' or 'declined'           request -> 'pending'
--                                                      (reviewer and link cleared)
--   any other status                                   request unchanged
--                                                      ("Refund in progress";
--                                                      fixed by hand, Owner D3)
-- Only a linked request still 'processing' is touched, never an approved,
-- rejected or pending one. Each change writes one admin_audit_logs row (only
-- aal2 admins can read that table).
--
-- Objects:
--   public.refund_requests.refund_id   new column, FK refunds(id) ON DELETE SET NULL,
--                                      partial index. The admin refund route writes it.
--   private.refund_request_follow_refund_591()   new trigger function; SECURITY
--                                      DEFINER, search_path '', no EXECUTE grants.
--                                      It replaces no earlier function.
--   refund_request_follow_refund_591   AFTER UPDATE OF status ON public.refunds,
--                                      per row, only when the status changed.
-- The trigger never blocks or changes the refund write: any error becomes a
-- WARNING naming the request and refund ids, and the request stays in progress.
-- refunds columns, grants and existing triggers, and refund_requests policies
-- and grants, are unchanged and verified. No data is read or changed.

-- State before the change, to prove it is kept.
DROP TABLE IF EXISTS pg_temp.m591_before;
CREATE TEMP TABLE m591_before AS
SELECT 'refunds_acl' AS item, coalesce((SELECT relacl::text FROM pg_class WHERE oid = 'public.refunds'::regclass), '') AS state
UNION ALL
SELECT 'refund_requests_acl', coalesce((SELECT relacl::text FROM pg_class WHERE oid = 'public.refund_requests'::regclass), '')
UNION ALL
SELECT 'refund_requests_policies', coalesce((SELECT string_agg(polname::text || ':' || polcmd::text || ':' || coalesce(pg_get_expr(polqual, polrelid), ''), ' ' ORDER BY polname)
  FROM pg_policy WHERE polrelid = 'public.refund_requests'::regclass), '')
UNION ALL
SELECT 'refunds_other_triggers', coalesce((SELECT string_agg(tgname, ' ' ORDER BY tgname) FROM pg_trigger
  WHERE tgrelid = 'public.refunds'::regclass AND NOT tgisinternal AND tgname <> 'refund_request_follow_refund_591'), '');

ALTER TABLE public.refund_requests ADD COLUMN IF NOT EXISTS refund_id uuid REFERENCES public.refunds(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_refund_requests_refund_id ON public.refund_requests (refund_id) WHERE refund_id IS NOT NULL;

CREATE OR REPLACE FUNCTION private.refund_request_follow_refund_591()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_next text;
  v_ids uuid[];
  v_row record;
BEGIN
  v_next := CASE
    WHEN NEW.status IN ('success', 'merchant_settled') THEN 'approved'
    WHEN NEW.status IN ('failed', 'declined') THEN 'pending'
  END;
  IF v_next IS NULL THEN
    RETURN NULL;
  END IF;

  BEGIN
    SELECT array_agg(r.id ORDER BY r.id) INTO v_ids
      FROM public.refund_requests r
     WHERE r.refund_id = NEW.id AND r.status = 'processing';
    IF v_ids IS NULL THEN
      RETURN NULL;
    END IF;

    FOR v_row IN
      WITH held AS (
        SELECT r.id, r.payment_id, r.business_id, r.reviewed_by
          FROM public.refund_requests r
         WHERE r.id = ANY (v_ids) AND r.status = 'processing'
           FOR UPDATE
      )
      UPDATE public.refund_requests r
         SET status = v_next,
             reviewed_by = CASE WHEN v_next = 'pending' THEN NULL ELSE r.reviewed_by END,
             reviewed_at = CASE WHEN v_next = 'pending' THEN NULL ELSE r.reviewed_at END,
             refund_id = CASE WHEN v_next = 'pending' THEN NULL ELSE r.refund_id END
        FROM held
       WHERE r.id = held.id AND r.status = 'processing'
      RETURNING held.id, held.payment_id, held.business_id, held.reviewed_by
    LOOP
      INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
      VALUES (
        v_row.reviewed_by,
        CASE WHEN v_next = 'approved' THEN 'refund_request_approved' ELSE 'refund_request_released' END,
        'refund_request',
        v_row.id,
        jsonb_build_object('payment_id', v_row.payment_id, 'business_id', v_row.business_id,
          'refund_id', NEW.id, 'refund_status', NEW.status, 'source', 'refund_settled')
      );
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'M591: refund request(s) % not updated for refund % (status %): %',
      coalesce(v_ids::text, 'unknown'), NEW.id, NEW.status, SQLERRM;
  END;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION private.refund_request_follow_refund_591() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS refund_request_follow_refund_591 ON public.refunds;
CREATE TRIGGER refund_request_follow_refund_591
  AFTER UPDATE OF status ON public.refunds
  FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION private.refund_request_follow_refund_591();

DO $m591_verify$
DECLARE
  v_fn oid := to_regprocedure('private.refund_request_follow_refund_591()');
  v_bad text;
BEGIN
  -- The link column: uuid, nullable, FK to refunds(id) ON DELETE SET NULL, partial index.
  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.refund_requests'::regclass AND attname = 'refund_id'
                   AND atttypid = 'uuid'::regtype AND NOT attnotnull AND NOT attisdropped) THEN
    RAISE EXCEPTION 'M591 verify: refund_requests.refund_id missing or not a nullable uuid';
  END IF;
  IF (SELECT count(*) FROM pg_constraint c
       WHERE c.conrelid = 'public.refund_requests'::regclass AND c.contype = 'f'
         AND c.confrelid = 'public.refunds'::regclass AND c.confdeltype = 'n'
         AND c.conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'public.refund_requests'::regclass AND attname = 'refund_id')]) <> 1 THEN
    RAISE EXCEPTION 'M591 verify: refund_requests.refund_id needs exactly one FK to refunds(id) ON DELETE SET NULL';
  END IF;
  IF to_regclass('public.idx_refund_requests_refund_id') IS NULL THEN
    RAISE EXCEPTION 'M591 verify: idx_refund_requests_refund_id missing';
  END IF;

  -- The function: private, SECURITY DEFINER, search_path '', nobody may call it.
  IF v_fn IS NULL THEN
    RAISE EXCEPTION 'M591 verify: private.refund_request_follow_refund_591() missing';
  END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = v_fn)
     OR (SELECT proconfig FROM pg_proc WHERE oid = v_fn) IS DISTINCT FROM ARRAY['search_path=""']
     OR (SELECT pronamespace FROM pg_proc WHERE oid = v_fn) <> 'private'::regnamespace THEN
    RAISE EXCEPTION 'M591 verify: trigger function must be private, SECURITY DEFINER, search_path ''''';
  END IF;
  SELECT string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END, ' ') INTO v_bad
    FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
   WHERE p.oid = v_fn AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'M591 verify: trigger function is executable by %', v_bad;
  END IF;

  -- The trigger: exactly one, enabled, AFTER UPDATE OF status, per row, on refunds.
  IF (SELECT count(*) FROM pg_trigger t
       WHERE t.tgrelid = 'public.refunds'::regclass AND t.tgname = 'refund_request_follow_refund_591'
         AND NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgfoid = v_fn
         AND (t.tgtype & 1) = 1      -- ROW
         AND (t.tgtype & 2) = 0      -- AFTER
         AND (t.tgtype & 16) = 16    -- UPDATE
         AND (t.tgtype & (4 | 8 | 32)) = 0
         AND t.tgattr::text = (SELECT attnum::text FROM pg_attribute WHERE attrelid = 'public.refunds'::regclass AND attname = 'status')
         AND pg_get_triggerdef(t.oid) LIKE '%WHEN ((old.status IS DISTINCT FROM new.status))%') <> 1 THEN
    RAISE EXCEPTION 'M591 verify: refund_request_follow_refund_591 is not one AFTER UPDATE OF status row trigger on refunds';
  END IF;

  -- Everything else is as before.
  SELECT string_agg(b.item, ' ') INTO v_bad
    FROM m591_before b
    JOIN (
      SELECT 'refunds_acl' AS item, coalesce((SELECT relacl::text FROM pg_class WHERE oid = 'public.refunds'::regclass), '') AS state
      UNION ALL
      SELECT 'refund_requests_acl', coalesce((SELECT relacl::text FROM pg_class WHERE oid = 'public.refund_requests'::regclass), '')
      UNION ALL
      SELECT 'refund_requests_policies', coalesce((SELECT string_agg(polname::text || ':' || polcmd::text || ':' || coalesce(pg_get_expr(polqual, polrelid), ''), ' ' ORDER BY polname)
        FROM pg_policy WHERE polrelid = 'public.refund_requests'::regclass), '')
      UNION ALL
      SELECT 'refunds_other_triggers', coalesce((SELECT string_agg(tgname, ' ' ORDER BY tgname) FROM pg_trigger
        WHERE tgrelid = 'public.refunds'::regclass AND NOT tgisinternal AND tgname <> 'refund_request_follow_refund_591'), '')
    ) a ON a.item = b.item
   WHERE a.state IS DISTINCT FROM b.state;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'M591 verify: changed unexpectedly: %', v_bad;
  END IF;
  RAISE NOTICE 'M591: refund requests follow their refunds';
END $m591_verify$;
DROP TABLE pg_temp.m591_before;
