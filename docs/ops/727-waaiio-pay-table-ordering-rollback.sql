-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for Migration 727 — Waaiio Pay slice 2a: table codes, table ordering and accept (#1757).
--
-- Refuses while any table code, bill, bill-linked order or 'table' stock marker exists (durable money,
-- order and stock state; settle or export it first). Otherwise it:
--   1. strips M727's text from public.cancel_order_immediate(uuid,text),
--      public.svc_dva_admit_order_payment_dispatch(uuid,uuid,uuid), private.orders_table_fields_guard_723() and
--      private.web_checkout_place_order(uuid,uuid,uuid,jsonb), in place, keeping every attribute, and requires
--      each body to hash back to exactly the definition M727 was written against (M640, M671, M723, M636);
--   2. drops the writers and their wrappers, the fill and status triggers with their functions and
--      private tables;
--   3. narrows the marker class CHECK back to M392's four classes (CTO Q2 A (d): only after the refusal).
--
-- ORDER: roll M727 back FIRST, before 723 or any earlier rollback that checks cancel_order_immediate's body
-- (640 and the chains that include it), and reapply it LAST.
-- Deploy an app version that no longer calls these functions before or with this rollback.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.orders, public.order_stock_applications IN SHARE ROW EXCLUSIVE MODE;

DO $m727_rollback_refuse$
DECLARE v_state boolean;
BEGIN
  IF to_regprocedure('private.table_order_place_727(text,uuid,uuid,jsonb)') IS NULL
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'order_stock_applications_table_727') THEN
    RETURN;
  END IF;
  EXECUTE 'LOCK TABLE public.table_codes, public.table_bills IN SHARE ROW EXCLUSIVE MODE';
  EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.table_codes) OR EXISTS (SELECT 1 FROM public.table_bills)
             OR EXISTS (SELECT 1 FROM public.orders WHERE table_bill_id IS NOT NULL)
             OR EXISTS (SELECT 1 FROM public.order_stock_applications WHERE reservation_class = ''table'')' INTO v_state;
  IF v_state THEN
    RAISE EXCEPTION 'M727 rollback refused: durable table-order state exists';
  END IF;
END $m727_rollback_refuse$;

DO $m727_rollback_rewrite$
DECLARE
  r record;
  v_oid oid;
  v_count int;
  v_before record;
  v_after record;
  v_src text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public.cancel_order_immediate(uuid,text)',
     E'\\n  -- M727 \\(Waaiio Pay, #1757\\): an order on a table bill is ended only by its bill \\(paid, closed as unpaid or\\n'
     || E'  -- removed by staff\\); no cancel path gives its stock back \\(Q23 A\\)\\.\\n'
     || E'  IF EXISTS \\(SELECT 1 FROM public\\.orders o WHERE o\\.id = p_order_id AND o\\.table_bill_id IS NOT NULL\\) THEN\\n'
     || E'    RETURN jsonb_build_object\\(''cancelled'', false, ''reason'', ''table_bill''\\);\\n'
     || E'  END IF;\\n',
     ''),
    ('public.svc_dva_admit_order_payment_dispatch(uuid,uuid,uuid)',
     E' IF o\\.table_bill_id IS NOT NULL THEN RETURN jsonb_build_object\\(''status'',''blocked''\\); END IF; -- M727: a table order is paid only through its bill \\(#1757\\)\\n',
     ''),
    ('private.orders_table_fields_guard_723()',
     E'\\n        AND NOT \\(NEW\\.table_orderer_first_name IS NULL AND NOT v_browser AND NEW\\.table_bill_id IS NOT DISTINCT FROM OLD\\.table_bill_id\\n'
     || E'                 AND OLD\\.status::text IN \\(''delivered'', ''cancelled''\\)\\) THEN -- M727: erase on customer delete \\(#1764\\)\\n',
     E' THEN\n'),
    ('private.web_checkout_place_order(uuid,uuid,uuid,jsonb)',
     E'     AND table_bill_id IS NULL -- M727: a table order is not an unpaid checkout \\(#1757\\)\\n',
     ''),
    ('private.web_checkout_place_order(uuid,uuid,uuid,jsonb)',
     E'\\n     AND table_bill_id IS NULL; -- M727: table orders do not count toward the busy limit \\(#1757\\)\\n',
     E';\n')
  ) AS t(sig, pattern, replacement) LOOP
    v_oid := pg_catalog.to_regprocedure(r.sig);
    IF v_oid IS NULL THEN CONTINUE; END IF;
    SELECT prosrc INTO v_src FROM pg_catalog.pg_proc WHERE oid = v_oid;
    SELECT count(*) INTO v_count FROM regexp_matches(v_src, r.pattern, 'g');
    IF v_count = 0 THEN CONTINUE; END IF;  -- already stripped (a second run)
    IF v_count <> 1 THEN RAISE EXCEPTION 'M727 rollback: % has the M727 text % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl, provolatile, proparallel, proisstrict, proleakproof
      INTO v_before FROM pg_catalog.pg_proc WHERE oid = v_oid;
    EXECUTE regexp_replace(pg_catalog.pg_get_functiondef(v_oid), r.pattern, r.replacement);
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl, provolatile, proparallel, proisstrict, proleakproof
      INTO v_after FROM pg_catalog.pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl, v_after.provolatile,
        v_after.proparallel, v_after.proisstrict, v_after.proleakproof)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl,
        v_before.provolatile, v_before.proparallel, v_before.proisstrict, v_before.proleakproof) THEN
      RAISE EXCEPTION 'M727 rollback: % lost an attribute', r.sig;
    END IF;
  END LOOP;
  -- Every body is exactly the one M727 was written against.
  FOR r IN SELECT * FROM (VALUES
    ('public.cancel_order_immediate(uuid,text)', 'e59d0e14e087d753780954a2bc27436772b17ab32c960b7f3c24fd339b3fd5f5'),
    ('public.svc_dva_admit_order_payment_dispatch(uuid,uuid,uuid)', 'bd31a84f005fc0e8dbc9f17da06f49d1b67725488026b04cbdc1150596819eb8'),
    ('private.orders_table_fields_guard_723()', '67a9a2ff17d0d34ac61326f6acc1edfa926a3b1762bc2db2aaa62dd2c7a0ccf5'),
    ('private.web_checkout_place_order(uuid,uuid,uuid,jsonb)', 'f4db789320cff5f8a21325c810d324323981740d19bb3787c5acf7ca2611cd26')
  ) AS t(sig, sha) LOOP
    v_oid := pg_catalog.to_regprocedure(r.sig);
    IF v_oid IS NULL THEN CONTINUE; END IF;
    IF pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to((SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = v_oid), 'UTF8')), 'hex') <> r.sha THEN
      RAISE EXCEPTION 'M727 rollback: % is not the pre-M727 body after the strip', r.sig;
    END IF;
  END LOOP;
END $m727_rollback_rewrite$;

DROP FUNCTION IF EXISTS public.svc_table_code_issue_727(uuid, uuid, text, uuid, boolean);
DROP FUNCTION IF EXISTS public.svc_table_order_place_727(text, uuid, uuid, jsonb);
DROP FUNCTION IF EXISTS public.svc_table_order_accept_727(uuid, uuid, uuid);
DROP FUNCTION IF EXISTS private.table_code_issue_727(uuid, uuid, text, uuid, boolean);
DROP FUNCTION IF EXISTS private.table_order_place_727(text, uuid, uuid, jsonb);
DROP FUNCTION IF EXISTS private.table_order_accept_727(uuid, uuid, uuid);
DROP TRIGGER IF EXISTS orders_table_fill_727 ON public.orders;
DROP FUNCTION IF EXISTS private.orders_table_fill_727();
DROP TABLE IF EXISTS private.table_order_intents_727;
DROP TRIGGER IF EXISTS orders_table_status_guard_727 ON public.orders;
DROP FUNCTION IF EXISTS private.orders_table_status_guard_727();
DROP FUNCTION IF EXISTS private.table_allow_status_change_727(uuid);
DROP TABLE IF EXISTS private.table_status_marks_727;

ALTER TABLE public.order_stock_applications DROP CONSTRAINT IF EXISTS order_stock_applications_table_727;
ALTER TABLE public.order_stock_applications DROP CONSTRAINT IF EXISTS order_stock_applications_reservation_class_check;
ALTER TABLE public.order_stock_applications ADD CONSTRAINT order_stock_applications_reservation_class_check
  CHECK (reservation_class IN ('instant', 'bank_transfer', 'committed', 'prepayment'));

COMMIT;
