-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for Migration 723 — Waaiio Pay slice 1: table codes, bills and bill payments (#1757).
--
-- Refuses while any table code, bill, bill payment or bill-linked order exists (durable money and order
-- state; settle or export it first). Otherwise it:
--   1. strips M723's block from public.cancel_stale_order_atomic(uuid) and its line from
--      public.capture_merchant_notification(), in place, keeping every attribute, and requires both bodies
--      to hash back to exactly the M640 / M721 definitions M723 was written against;
--   2. drops the fields guard, the orders constraints, index and columns, the three tables and the
--      seating_resources (id, business_id) index.
--
-- ORDER: roll M723 back FIRST, before any earlier rollback that checks cancel_stale_order_atomic's body
-- (640, 606, 595 and the chains that include them), and reapply it LAST.
-- Deploy an app version that no longer reads these objects before or with this rollback.
-- M724 (review requests) is numbered after M723 but merged first; the two share no object. Apply 723 BEFORE
-- 724 in every environment (neither is applied anywhere yet), and run 724's rollback BEFORE this one.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.orders IN SHARE ROW EXCLUSIVE MODE;

DO $m723_rollback_refuse$
DECLARE v_state boolean;
BEGIN
  -- Dynamic SQL, so a second run (objects already dropped) plans nothing that no longer exists.
  IF to_regclass('public.table_bills') IS NULL THEN RETURN; END IF;
  -- Lock the three tables too, so no row can be committed between this check and the DROPs below.
  EXECUTE 'LOCK TABLE public.table_codes, public.table_bills, public.table_bill_payments IN SHARE ROW EXCLUSIVE MODE';
  EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.table_codes) OR EXISTS (SELECT 1 FROM public.table_bills)
             OR EXISTS (SELECT 1 FROM public.table_bill_payments)
             OR EXISTS (SELECT 1 FROM public.orders WHERE table_bill_id IS NOT NULL)' INTO v_state;
  IF v_state THEN
    RAISE EXCEPTION 'M723 rollback refused: durable table-bill state exists';
  END IF;
END $m723_rollback_refuse$;

DO $m723_rollback_rewrite$
DECLARE
  r record;
  v_oid oid;
  v_count int;
  v_before record;
  v_after record;
  v_src text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public.cancel_stale_order_atomic(uuid)',
     E'\\n  -- M723 \\(Waaiio Pay, #1757 S1b\\): no timer ends an order on a table bill\\. It stays until the bill is\\n'
     || E'  -- paid, marked paid or closed as unpaid, and stock taken at send is never given back here \\(Q23 A\\)\\.\\n'
     || E'  IF EXISTS \\(SELECT 1 FROM public\\.orders o WHERE o\\.id = p_order_id AND o\\.table_bill_id IS NOT NULL\\) THEN\\n'
     || E'    RETURN jsonb_build_object\\(''cancelled'', false, ''reason'', ''table_bill''\\);\\n'
     || E'  END IF;\\n',
     '55263f3735a05e10e511aaf44f1d280a05aef1c376cf88f444dbd20aae324320'),
    ('public.capture_merchant_notification()',
     E'   IF n->>''table_bill_id'' IS NOT NULL THEN RETURN NEW; END IF; -- M723: table-bill orders send no sale alert \\(#1757 Q16 A\\)\\n',
     '4462beb8111955a1e6b322f69ee0508932eb44237123d2825f673a02fd7ee9c1')
  ) AS t(sig, pattern, sha) LOOP
    v_oid := pg_catalog.to_regprocedure(r.sig);
    SELECT prosrc INTO v_src FROM pg_catalog.pg_proc WHERE oid = v_oid;
    IF pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_src, 'UTF8')), 'hex') = r.sha THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches(v_src, r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M723 rollback: % has the M723 text % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl, provolatile, proparallel, proisstrict, proleakproof
      INTO v_before FROM pg_catalog.pg_proc WHERE oid = v_oid;
    EXECUTE regexp_replace(pg_catalog.pg_get_functiondef(v_oid), r.pattern, '');
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl, provolatile, proparallel, proisstrict, proleakproof
      INTO v_after FROM pg_catalog.pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl, v_after.provolatile,
        v_after.proparallel, v_after.proisstrict, v_after.proleakproof)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl,
        v_before.provolatile, v_before.proparallel, v_before.proisstrict, v_before.proleakproof) THEN
      RAISE EXCEPTION 'M723 rollback: % lost an attribute', r.sig;
    END IF;
    IF pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to((SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = v_oid), 'UTF8')), 'hex') <> r.sha THEN
      RAISE EXCEPTION 'M723 rollback: % is not the pre-M723 body after the strip', r.sig;
    END IF;
  END LOOP;
END $m723_rollback_rewrite$;

DROP TRIGGER IF EXISTS orders_table_fields_guard_723 ON public.orders;
DROP FUNCTION IF EXISTS private.orders_table_fields_guard_723();
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_table_bill_723;
ALTER TABLE public.orders DROP CONSTRAINT IF EXISTS orders_table_bill_fk_723;
DROP INDEX IF EXISTS public.orders_table_bill_idx_723;
ALTER TABLE public.orders DROP COLUMN IF EXISTS table_accepted_by;
ALTER TABLE public.orders DROP COLUMN IF EXISTS table_accepted_at;
ALTER TABLE public.orders DROP COLUMN IF EXISTS table_orderer_first_name;
ALTER TABLE public.orders DROP COLUMN IF EXISTS table_bill_id;
DROP TABLE IF EXISTS public.table_bill_payments;
DROP TABLE IF EXISTS public.table_bills;
DROP TABLE IF EXISTS public.table_codes;
DROP INDEX IF EXISTS public.seating_resources_id_business_723;

COMMIT;
