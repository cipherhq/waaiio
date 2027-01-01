-- M722 — Customer delete clears Scan to Pay contact details (#1764, Owner decision 2027-01-01 "Clear on request").
--
-- Adds one function for POST /api/customers/delete. For one business and one customer phone it removes
-- exactly three metadata keys, customer_name, customer_phone and customer_email, from that business's
-- Scan to Pay payments (metadata carries payment_link_id) whose stored phone matches, with or without "+".
-- One UPDATE, metadata minus those keys, so a concurrent write to the same row cannot lose other keys.
-- Amounts, currency, references, status, gateway fields, every other metadata key and the fee rows are
-- not touched. Another business's payments are never matched. A second run matches nothing.
--
-- SECURITY INVOKER with an empty search_path; EXECUTE for service_role only (the route's service client).
-- Returns the number of payments changed. Matching is exact: the normalized digits (at most one leading
-- "+" removed) must equal the stored phone with or without "+"; no LIKE or partial match. Rejects a phone
-- that is not 6 to 15 digits.
-- Ask to wait (Owner decision 2027-01-01, #1780): it refuses, changing nothing, while one of those
-- payments is still being confirmed: neither confirmation_sent_at nor a terminal reason, and either a
-- confirmation manifest or a confirmation claim from the last 5 minutes (the claim lease). It first locks
-- the matching rows (FOR UPDATE, the lock the confirmation claim and manifest set-up also take), then
-- checks, then erases only those locked rows, so a confirmation cannot start between the check and the
-- erase; a payment created after the lock is not touched (a later delete clears it). Erasing the
-- typed email while a confirmation is in flight would change its step list and break its retries.
-- Rollback: docs/ops/722-scan-to-pay-contact-erase-rollback.sql drops the function.
BEGIN;

CREATE FUNCTION public.svc_erase_scan_to_pay_contacts(p_business_id uuid, p_phone text)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  bare text := pg_catalog.regexp_replace(pg_catalog.btrim(COALESCE(p_phone, '')), '^\+', '');
  changed integer;
  locked uuid[];
BEGIN
  IF p_business_id IS NULL OR bare !~ '^[0-9]{6,15}$' THEN
    RAISE EXCEPTION 's2p_erase_refused: invalid_request' USING ERRCODE = '22023';
  END IF;
  -- Lock first, then check with a fresh snapshot (a new statement), then erase under the same locks.
  -- Only the rows locked here are checked and erased: a payment created after this lock is left
  -- for the next run (the shop can delete again), so nothing unchecked is ever erased.
  SELECT COALESCE(pg_catalog.array_agg(l.id), '{}') INTO locked FROM (
    SELECT p.id FROM public.payments p
     WHERE p.business_id = p_business_id
       AND p.metadata ? 'payment_link_id'
       AND p.metadata->>'customer_phone' IN (bare, '+' || bare)
     ORDER BY p.id
       FOR UPDATE) l;
  IF EXISTS (
    SELECT 1 FROM public.payments p
     WHERE p.id = ANY (locked)
       AND p.confirmation_sent_at IS NULL
       AND p.confirmation_terminal_reason IS NULL
       AND (EXISTS (SELECT 1 FROM public.payment_terminal_manifests m WHERE m.payment_id = p.id)
            OR p.confirmation_processing_at > pg_catalog.now() - interval '5 minutes')
  ) THEN
    RAISE EXCEPTION 's2p_erase_refused: confirmation_in_flight' USING ERRCODE = '55006';
  END IF;
  UPDATE public.payments p
     SET metadata = p.metadata - ARRAY['customer_name', 'customer_phone', 'customer_email']
   WHERE p.id = ANY (locked);
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed;
END $$;

REVOKE ALL ON FUNCTION public.svc_erase_scan_to_pay_contacts(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_erase_scan_to_pay_contacts(uuid, text) TO service_role;

DO $verify_m722$
DECLARE f oid := to_regprocedure('public.svc_erase_scan_to_pay_contacts(uuid,text)'); d record; acl text[];
BEGIN
  IF f IS NULL THEN RAISE EXCEPTION 'M722 verification FAILED: function missing'; END IF;
  SELECT p.prosecdef, p.proconfig, p.proacl, p.proowner INTO d FROM pg_proc p WHERE p.oid = f;
  IF d.prosecdef OR d.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[] THEN
    RAISE EXCEPTION 'M722 verification FAILED: must be SECURITY INVOKER with an empty search_path';
  END IF;
  IF d.proowner IS DISTINCT FROM (SELECT r.oid FROM pg_roles r WHERE r.rolname = current_user) THEN
    RAISE EXCEPTION 'M722 verification FAILED: owner is not the migrating role';
  END IF;
  -- Exact ACL: the owner and service_role hold EXECUTE, nobody else (no PUBLIC, anon or authenticated).
  SELECT array_agg(e ORDER BY e) INTO acl
    FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END || ':' || a.privilege_type AS e
          FROM aclexplode(d.proacl) a) x;
  IF d.proacl IS NULL OR acl IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(ARRAY[d.proowner::regrole::text || ':EXECUTE', 'service_role:EXECUTE']) x) THEN
    RAISE EXCEPTION 'M722 verification FAILED: EXECUTE must be the owner and service_role only, got %', acl;
  END IF;
  IF has_function_privilege('anon', f, 'EXECUTE') OR has_function_privilege('authenticated', f, 'EXECUTE')
     OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'M722 verification FAILED: EXECUTE must be service_role only';
  END IF;
END $verify_m722$;
COMMIT;
