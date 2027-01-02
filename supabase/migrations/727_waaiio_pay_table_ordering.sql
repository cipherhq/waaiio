-- ════════════════════════════════════════════════════════════════════════════
-- Migration 727 — Waaiio Pay slice 2a: table codes, table ordering and accept (#1757; requirements r10).
--
-- Inert: nothing calls these functions until slice 2b links the pages. No existing row changes.
--
-- CTO decisions (2027-01-02, recorded on #1757): Q2 A — stock for a table order is taken once, when the
-- order is sent, by the placement function below, and its order_stock_applications marker gets a new
-- class 'table' (M392's CHECK widened). Conditions: (a) the same product/variant locks in the same order
-- as the existing writers — the placement function takes them through the existing create_order_atomic,
-- unchanged, so it adds no new stock lock; (b) every marker reader is listed on the PR with how it treats
-- 'table'; (c) idempotent per checkout token under concurrency; (d) the rollback refuses while any 'table'
-- marker exists before it narrows the CHECK.
--
--   §1 Marker class 'table' (expires_at and payment_id stay NULL on it).
--   §2 Status guard: a table-bill order leaves 'pending' only through a later slice's bill function
--      (private.table_allow_status_change_727, the M606 pay-on-delivery pattern). Every existing path that
--      would cancel, confirm or reject it (cancel_order_immediate, reject_order_transfer_atomic,
--      apply_order_stock_once, the dashboard) is refused by the database, and its stock steps roll back.
--   §3 Table fields at insert: the placement function records an intent for its own transaction; a
--      BEFORE INSERT trigger copies it onto the order create_order_atomic inserts, so the bill link is on
--      the row from the start (M723's guard keeps it fixed; M723's sale-alert skip sees it).
--   §4 In-place rewrites (M723 technique: exactly-once anchor, every attribute kept, idempotent):
--      public.cancel_order_immediate — a table-bill order is refused as 'table_bill' (the web-order
--        cleanup job calls it for pending web orders past 30 minutes);
--      public.svc_dva_admit_order_payment_dispatch — a table-bill order is 'blocked', so no payment can be
--        opened for one order of a bill (every order payment start calls it, lib/bot/flows/shared/payment.ts);
--      private.orders_table_fields_guard_723 — the orderer's first name may be cleared (customer delete,
--        #1764 carry-forward) on a finished order, by the server only;
--      private.web_checkout_place_order — an unpaid table order is neither the guest's "order waiting for
--        payment" nor counted toward the shop's busy limit of unpaid web checkouts (M636).
--   §5 Writers (SECURITY DEFINER, search_path '', EXECUTE for service_role only, behind svc_ invoker
--      wrappers): issue or replace a table code; place a table order; accept a table order.
--
-- ORDER: apply after 723. Roll M727 back FIRST, before 723 or any earlier rollback that checks
-- cancel_order_immediate's body (640 and the chains that include it), and reapply it LAST.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.orders, public.order_stock_applications IN SHARE ROW EXCLUSIVE MODE;

-- ── §1 Marker class 'table' (CTO Q2 A) ──────────────────────────────────────────────────────────────────
ALTER TABLE public.order_stock_applications DROP CONSTRAINT IF EXISTS order_stock_applications_reservation_class_check;
ALTER TABLE public.order_stock_applications ADD CONSTRAINT order_stock_applications_reservation_class_check
  CHECK (reservation_class IN ('instant', 'bank_transfer', 'committed', 'prepayment', 'table'));
ALTER TABLE public.order_stock_applications DROP CONSTRAINT IF EXISTS order_stock_applications_table_727;
ALTER TABLE public.order_stock_applications ADD CONSTRAINT order_stock_applications_table_727
  CHECK (reservation_class <> 'table' OR (expires_at IS NULL AND payment_id IS NULL));

-- ── §2 Status guard (M606 pattern) ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS private.table_status_marks_727 (
  txid       bigint      NOT NULL,
  order_id   uuid        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (txid, order_id)
);
REVOKE ALL ON private.table_status_marks_727 FROM PUBLIC, anon, authenticated, service_role;

-- Called only by later slices' bill functions (confirm on paid, close unpaid, staff remove), which run as
-- their owner. No role may execute it.
CREATE OR REPLACE FUNCTION private.table_allow_status_change_727(p_order_id uuid)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
  DELETE FROM private.table_status_marks_727 WHERE created_at < pg_catalog.clock_timestamp() - interval '10 minutes';
  INSERT INTO private.table_status_marks_727 (txid, order_id) VALUES (pg_catalog.txid_current(), p_order_id)
  ON CONFLICT DO NOTHING;
$$;
REVOKE ALL ON FUNCTION private.table_allow_status_change_727(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- SECURITY DEFINER: it reads a table no app role can read. It refuses every caller, service_role included.
CREATE OR REPLACE FUNCTION private.orders_table_status_guard_727()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.table_bill_id IS NOT NULL AND OLD.status::text = 'pending' AND NEW.status IS DISTINCT FROM OLD.status
     AND NOT EXISTS (SELECT 1 FROM private.table_status_marks_727 m
                      WHERE m.txid = pg_catalog.txid_current() AND m.order_id = OLD.id) THEN
    RAISE EXCEPTION 'table_order_status_locked: an order on a table bill changes status only through its bill'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.orders_table_status_guard_727() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS orders_table_status_guard_727 ON public.orders;
CREATE TRIGGER orders_table_status_guard_727 BEFORE UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION private.orders_table_status_guard_727();

-- ── §3 Table fields at insert ──────────────────────────────────────────────────────────────────────────
-- One intent per transaction, written only by private.table_order_place_727 just before it calls
-- create_order_atomic, and consumed by the first order that transaction inserts for that business.
CREATE TABLE IF NOT EXISTS private.table_order_intents_727 (
  txid        bigint      PRIMARY KEY,
  business_id uuid        NOT NULL,
  bill_id     uuid        NOT NULL,
  first_name  text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp()
);
REVOKE ALL ON private.table_order_intents_727 FROM PUBLIC, anon, authenticated, service_role;

-- SECURITY DEFINER so any inserting role can run it (it reads a private table); it only ever finds an intent
-- inside the placement function's own transaction.
CREATE OR REPLACE FUNCTION private.orders_table_fill_727()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_bill uuid;
  v_name text;
BEGIN
  DELETE FROM private.table_order_intents_727 i
   WHERE i.txid = pg_catalog.txid_current() AND i.business_id = NEW.business_id
  RETURNING i.bill_id, i.first_name INTO v_bill, v_name;
  IF FOUND THEN
    NEW.table_bill_id := v_bill;
    NEW.table_orderer_first_name := v_name;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.orders_table_fill_727() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS orders_table_fill_727 ON public.orders;
CREATE TRIGGER orders_table_fill_727 BEFORE INSERT ON public.orders
  FOR EACH ROW EXECUTE FUNCTION private.orders_table_fill_727();

-- ── §4 In-place rewrites (M723 technique) ──────────────────────────────────────────────────────────────
DO $m727_rewrite$
DECLARE
  r record;
  v_oid oid;
  v_count int;
  v_before record;
  v_after record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    -- Right after the status gate, before the pay-on-delivery block and any payment, marker or stock step.
    ('public.cancel_order_immediate(uuid,text)',
     E'(RETURN jsonb_build_object\\(''cancelled'', false, ''reason'', v_order\\.status\\);\\n  END IF;\\n)',
     E'\\1\n  -- M727 (Waaiio Pay, #1757): an order on a table bill is ended only by its bill (paid, closed as unpaid or\n'
     || E'  -- removed by staff); no cancel path gives its stock back (Q23 A).\n'
     || E'  IF EXISTS (SELECT 1 FROM public.orders o WHERE o.id = p_order_id AND o.table_bill_id IS NOT NULL) THEN\n'
     || E'    RETURN jsonb_build_object(''cancelled'', false, ''reason'', ''table_bill'');\n'
     || E'  END IF;\n',
     'M727 (Waaiio Pay'),
    -- After the order is found and locked, before any payment row is marked dispatched.
    ('public.svc_dva_admit_order_payment_dispatch(uuid,uuid,uuid)',
     E'(   RETURN jsonb_build_object\\(''status'',''blocked''\\);\\n END IF;\\n)( IF p_payment_id IS NOT NULL THEN\\n)',
     E'\\1 IF o.table_bill_id IS NOT NULL THEN RETURN jsonb_build_object(''status'',''blocked''); END IF; -- M727: a table order is paid only through its bill (#1757)\n\\2',
     'M727: a table order'),
    -- #1764 carry-forward: the server may clear the orderer's first name on a finished order (customer delete).
    ('private.orders_table_fields_guard_723()',
     E'(     OR NEW\\.table_orderer_first_name IS DISTINCT FROM OLD\\.table_orderer_first_name) THEN\\n',
     E'\\1\n        AND NOT (NEW.table_orderer_first_name IS NULL AND NOT v_browser AND NEW.table_bill_id IS NOT DISTINCT FROM OLD.table_bill_id\n'
     || E'                 AND OLD.status::text IN (''delivered'', ''cancelled'')) THEN -- M727: erase on customer delete (#1764)\n',
     'M727: erase on customer delete'),
    -- Web checkout's "an order waiting for payment" and "shop busy" checks count unpaid web checkouts; an
    -- unpaid table order is paid through its bill and is neither (M636).
    ('private.web_checkout_place_order(uuid,uuid,uuid,jsonb)',
     E'(     AND status = ''pending''\\n)(     AND delivery_phone = v_token\\.phone_e164\\n)',
     E'\\1     AND table_bill_id IS NULL -- M727: a table order is not an unpaid checkout (#1757)\n\\2',
     'M727: a table order is not an unpaid checkout'),
    ('private.web_checkout_place_order(uuid,uuid,uuid,jsonb)',
     E'(     AND channel = ''web''\\n     AND status = ''pending'');\\n',
     E'\\1\n     AND table_bill_id IS NULL; -- M727: table orders do not count toward the busy limit (#1757)\n',
     'M727: table orders do not count')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := pg_catalog.to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M727: % is missing', r.sig; END IF;
    IF pg_catalog.strpos((SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = v_oid), r.marker) > 0 THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = v_oid), r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M727: % matches % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl, provolatile, proparallel, proisstrict, proleakproof
      INTO v_before FROM pg_catalog.pg_proc WHERE oid = v_oid;
    EXECUTE regexp_replace(pg_catalog.pg_get_functiondef(v_oid), r.pattern, r.replacement);
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl, provolatile, proparallel, proisstrict, proleakproof
      INTO v_after FROM pg_catalog.pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl, v_after.provolatile,
        v_after.proparallel, v_after.proisstrict, v_after.proleakproof)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl,
        v_before.provolatile, v_before.proparallel, v_before.proisstrict, v_before.proleakproof) THEN
      RAISE EXCEPTION 'M727: % lost an attribute on rewrite', r.sig;
    END IF;
    IF pg_catalog.strpos((SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = v_oid), r.marker) = 0 THEN
      RAISE EXCEPTION 'M727: % rewrite did not apply', r.sig;
    END IF;
  END LOOP;
END $m727_rewrite$;

-- ── §5 Writers ─────────────────────────────────────────────────────────────────────────────────────────

-- Give a table its QR code, or replace it (F8–F10). The token is made by the server route (144 random bits,
-- S9) and checked here. Replace stops the old code at once; the table's open bill stays (F10).
CREATE OR REPLACE FUNCTION private.table_code_issue_727(
  p_business_id uuid, p_resource_id uuid, p_token text, p_user_id uuid, p_replace boolean
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_code public.table_codes%ROWTYPE;
  v_replaced boolean := false;
BEGIN
  IF p_business_id IS NULL OR p_resource_id IS NULL OR p_replace IS NULL
     OR p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{22,64}$' THEN
    RETURN jsonb_build_object('error', 'invalid');
  END IF;
  PERFORM 1 FROM public.seating_resources r WHERE r.id = p_resource_id AND r.business_id = p_business_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'not_found'); END IF;

  SELECT * INTO v_code FROM public.table_codes c
   WHERE c.seating_resource_id = p_resource_id AND c.is_active FOR UPDATE;
  IF FOUND AND NOT p_replace THEN
    RETURN jsonb_build_object('token', v_code.token, 'created', false);
  END IF;
  IF FOUND THEN
    UPDATE public.table_codes SET is_active = false, replaced_at = pg_catalog.now() WHERE id = v_code.id;
    v_replaced := true;
  END IF;
  INSERT INTO public.table_codes (business_id, seating_resource_id, token, created_by)
  VALUES (p_business_id, p_resource_id, p_token, p_user_id);
  RETURN jsonb_build_object('token', p_token, 'created', true, 'replaced', v_replaced);
END;
$$;

-- Send a table order (F13–F15, F34, S1b; Q23 A stock at send). The verified phone code token (web checkout,
-- M636) is used up here, once: a repeat with the same token returns the same order (CTO Q2 A (c)).
-- Lock order: checkout token → table code (share) → open bill → the web checkout business lock (M636, so a
-- promo stays once per phone across web and table orders) → create_order_atomic's own promo, product and
-- variant locks (unchanged).
CREATE OR REPLACE FUNCTION private.table_order_place_727(
  p_table_token text, p_token_id uuid, p_user_id uuid, p_order jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_token  record;
  v_code   record;
  v_bill   uuid;
  v_result jsonb;
  v_order  uuid;
  v_ref    text;
  v_linked uuid;
  v_total  numeric;
BEGIN
  IF p_table_token IS NULL OR p_token_id IS NULL OR p_order IS NULL
     OR jsonb_typeof(p_order) <> 'object' THEN
    RETURN jsonb_build_object('error', 'invalid');
  END IF;
  v_total := (p_order->>'total_amount')::numeric;

  SELECT t.id, t.business_id, t.phone_e164, t.phone_verified, t.name_first, t.name_last, t.email, t.email_verified,
         t.expires_at, t.used_at, t.order_id
    INTO v_token
    FROM public.web_checkout_tokens t WHERE t.id = p_token_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'token_not_found'); END IF;

  SELECT c.id, c.business_id, c.seating_resource_id, c.is_active, r.is_active AS table_on
    INTO v_code
    FROM public.table_codes c
    JOIN public.seating_resources r ON r.id = c.seating_resource_id AND r.business_id = c.business_id
   WHERE c.token = p_table_token
   FOR SHARE OF c;
  IF NOT FOUND OR NOT v_code.is_active THEN RETURN jsonb_build_object('error', 'code_inactive'); END IF;
  IF v_code.business_id IS DISTINCT FROM v_token.business_id THEN RETURN jsonb_build_object('error', 'token_not_found'); END IF;

  -- A repeat of the same send returns the order it already made, on this table only.
  IF v_token.used_at IS NOT NULL THEN
    IF v_token.order_id IS NOT NULL THEN
      SELECT o.reference_code, o.table_bill_id INTO v_ref, v_linked FROM public.orders o WHERE o.id = v_token.order_id;
      IF v_linked IS NOT NULL AND EXISTS (SELECT 1 FROM public.table_bills b
                                           WHERE b.id = v_linked AND b.seating_resource_id = v_code.seating_resource_id) THEN
        RETURN jsonb_build_object('replay', true, 'order_id', v_token.order_id, 'reference_code', v_ref, 'bill_id', v_linked);
      END IF;
    END IF;
    RETURN jsonb_build_object('error', 'token_already_used');
  END IF;
  -- A new order needs its customer; a repeat (above) does not.
  IF p_user_id IS NULL THEN RETURN jsonb_build_object('error', 'invalid'); END IF;
  IF NOT v_token.phone_verified THEN RETURN jsonb_build_object('error', 'not_verified'); END IF;
  IF v_token.expires_at < pg_catalog.now() THEN RETURN jsonb_build_object('error', 'token_expired'); END IF;
  IF NOT v_code.table_on THEN RETURN jsonb_build_object('error', 'table_off'); END IF;
  IF v_total IS NULL OR v_total <= 0 THEN RETURN jsonb_build_object('error', 'invalid_total'); END IF;
  IF pg_catalog.btrim(v_token.name_first) = '' THEN RETURN jsonb_build_object('error', 'invalid'); END IF;

  -- The table's open bill, or a new one (F15: everyone at the table shares it until it is settled).
  SELECT b.id INTO v_bill FROM public.table_bills b
   WHERE b.seating_resource_id = v_code.seating_resource_id AND b.status = 'open' FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.table_bills (business_id, seating_resource_id)
    VALUES (v_code.business_id, v_code.seating_resource_id)
    ON CONFLICT (seating_resource_id) WHERE status = 'open' DO NOTHING;
    SELECT b.id INTO STRICT v_bill FROM public.table_bills b
     WHERE b.seating_resource_id = v_code.seating_resource_id AND b.status = 'open' FOR UPDATE;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('web_checkout:' || v_code.business_id::text, 0));

  -- WS-SEC6 (M636): a promo code once per verified phone, under the same lock as web checkout.
  IF NULLIF(p_order->>'promo_code_id', '') IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.orders o
     WHERE o.business_id = v_code.business_id AND o.delivery_phone = v_token.phone_e164
       AND o.promo_code_id = (p_order->>'promo_code_id')::uuid AND o.status <> 'cancelled'
  ) THEN
    RETURN jsonb_build_object('error', 'promo_already_used');
  END IF;

  -- WS-I6 (M636): link by phone; create with the name (and only a confirmed email).
  INSERT INTO public.customer_profiles (business_id, phone, name, email)
  VALUES (v_code.business_id, v_token.phone_e164, pg_catalog.btrim(v_token.name_first || ' ' || v_token.name_last),
          CASE WHEN v_token.email_verified THEN v_token.email END)
  ON CONFLICT (business_id, phone) DO NOTHING;

  INSERT INTO private.table_order_intents_727 (txid, business_id, bill_id, first_name)
  VALUES (pg_catalog.txid_current(), v_code.business_id, v_bill, pg_catalog.btrim(v_token.name_first));

  v_result := public.create_order_atomic(
    p_bot_session_id        => NULL,
    p_business_id           => v_code.business_id,
    p_user_id               => p_user_id,
    p_status                => 'pending',
    p_delivery_address      => NULL,
    p_delivery_phone        => v_token.phone_e164,
    p_total_amount          => v_total,
    p_discount_amount       => COALESCE((p_order->>'discount_amount')::numeric, 0),
    p_shipping_cost         => 0,
    p_promo_code_id         => NULLIF(p_order->>'promo_code_id', '')::uuid,
    p_channel               => 'web',
    p_notes                 => NULLIF(p_order->>'notes', ''),
    p_delivery_zone_id      => NULL,
    p_delivery_zone_name    => NULL,
    p_addons_total          => COALESCE((p_order->>'addons_total')::numeric, 0),
    p_volume_discount_amount=> COALESCE((p_order->>'volume_discount_amount')::numeric, 0),
    p_items                 => COALESCE(p_order->'items', '[]'::jsonb),
    p_validate_products     => true,
    p_expected_total        => v_total,
    p_expected_tax_snapshot => NULLIF(p_order->'tax_snapshot', 'null'::jsonb),
    p_preview               => false
  );
  -- An intent not taken (an error result) must not outlive this call.
  DELETE FROM private.table_order_intents_727 WHERE txid = pg_catalog.txid_current();
  IF v_result ? 'error' THEN RETURN v_result; END IF;

  v_order := (v_result->>'order_id')::uuid;
  SELECT o.table_bill_id INTO v_linked FROM public.orders o WHERE o.id = v_order;
  IF v_linked IS DISTINCT FROM v_bill THEN
    RAISE EXCEPTION 'table_order_link_failed' USING ERRCODE = 'P0001';
  END IF;

  -- Q23 A: the stock create_order_atomic took stays taken; no timer gives it back.
  UPDATE public.order_stock_applications
     SET reservation_class = 'table', expires_at = NULL
   WHERE order_id = v_order AND reservation_class = 'instant' AND payment_id IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'table_order_marker_missing' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.table_bills SET total_amount = total_amount + v_total WHERE id = v_bill;

  UPDATE public.web_checkout_tokens SET used_at = pg_catalog.now(), order_id = v_order WHERE id = p_token_id;

  RETURN v_result || jsonb_build_object('bill_id', v_bill);
END;
$$;

-- Staff "Accept" on an unpaid table order (F14; Q26 B, C1 (2) way (iii)): its own field, once.
CREATE OR REPLACE FUNCTION private.table_order_accept_727(p_business_id uuid, p_order_id uuid, p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order record;
BEGIN
  IF p_business_id IS NULL OR p_order_id IS NULL OR p_user_id IS NULL THEN
    RETURN jsonb_build_object('error', 'invalid');
  END IF;
  SELECT o.id, o.status::text AS status, o.table_bill_id, o.table_accepted_at
    INTO v_order FROM public.orders o WHERE o.id = p_order_id AND o.business_id = p_business_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error', 'not_found'); END IF;
  IF v_order.table_bill_id IS NULL THEN RETURN jsonb_build_object('error', 'not_table_order'); END IF;
  IF v_order.table_accepted_at IS NOT NULL THEN RETURN jsonb_build_object('accepted', true, 'already', true); END IF;
  IF v_order.status <> 'pending' THEN RETURN jsonb_build_object('error', 'not_pending'); END IF;
  UPDATE public.orders SET table_accepted_at = pg_catalog.now(), table_accepted_by = p_user_id WHERE id = p_order_id;
  RETURN jsonb_build_object('accepted', true, 'already', false);
END;
$$;

REVOKE ALL ON FUNCTION private.table_code_issue_727(uuid, uuid, text, uuid, boolean),
  private.table_order_place_727(text, uuid, uuid, jsonb),
  private.table_order_accept_727(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.table_code_issue_727(uuid, uuid, text, uuid, boolean),
  private.table_order_place_727(text, uuid, uuid, jsonb),
  private.table_order_accept_727(uuid, uuid, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.svc_table_code_issue_727(p_business_id uuid, p_resource_id uuid, p_token text, p_user_id uuid, p_replace boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = ''
AS $fn$ SELECT private.table_code_issue_727(p_business_id, p_resource_id, p_token, p_user_id, p_replace) $fn$;
CREATE OR REPLACE FUNCTION public.svc_table_order_place_727(p_table_token text, p_token_id uuid, p_user_id uuid, p_order jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = ''
AS $fn$ SELECT private.table_order_place_727(p_table_token, p_token_id, p_user_id, p_order) $fn$;
CREATE OR REPLACE FUNCTION public.svc_table_order_accept_727(p_business_id uuid, p_order_id uuid, p_user_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = ''
AS $fn$ SELECT private.table_order_accept_727(p_business_id, p_order_id, p_user_id) $fn$;

REVOKE ALL ON FUNCTION public.svc_table_code_issue_727(uuid, uuid, text, uuid, boolean),
  public.svc_table_order_place_727(text, uuid, uuid, jsonb),
  public.svc_table_order_accept_727(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_table_code_issue_727(uuid, uuid, text, uuid, boolean),
  public.svc_table_order_place_727(text, uuid, uuid, jsonb),
  public.svc_table_order_accept_727(uuid, uuid, uuid)
  TO service_role;

-- ── Self-check of the final state ───────────────────────────────────────────────────────────────────────
DO $m727_verify$
DECLARE
  v_sig text;
  v_proc pg_catalog.pg_proc%ROWTYPE;
BEGIN
  IF pg_catalog.pg_get_constraintdef((SELECT oid FROM pg_catalog.pg_constraint
        WHERE conrelid = 'public.order_stock_applications'::regclass
          AND conname = 'order_stock_applications_reservation_class_check')) NOT LIKE '%''table''%' THEN
    RAISE EXCEPTION 'M727 verification FAILED: marker class CHECK';
  END IF;
  -- Writers: definer, pinned empty search_path, service_role only.
  FOREACH v_sig IN ARRAY ARRAY['private.table_code_issue_727(uuid,uuid,text,uuid,boolean)',
      'private.table_order_place_727(text,uuid,uuid,jsonb)', 'private.table_order_accept_727(uuid,uuid,uuid)',
      'public.svc_table_code_issue_727(uuid,uuid,text,uuid,boolean)', 'public.svc_table_order_place_727(text,uuid,uuid,jsonb)',
      'public.svc_table_order_accept_727(uuid,uuid,uuid)'] LOOP
    SELECT * INTO STRICT v_proc FROM pg_catalog.pg_proc WHERE oid = v_sig::regprocedure;
    IF v_proc.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[]
       OR v_proc.prosecdef <> (v_sig LIKE 'private.%')
       OR pg_catalog.has_function_privilege('anon', v_proc.oid, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', v_proc.oid, 'EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role', v_proc.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'M727 verification FAILED: % attributes or grants', v_sig;
    END IF;
  END LOOP;
  -- Guards and helpers: no app role may execute them.
  FOREACH v_sig IN ARRAY ARRAY['private.table_allow_status_change_727(uuid)', 'private.orders_table_status_guard_727()',
      'private.orders_table_fill_727()', 'private.orders_table_fields_guard_723()'] LOOP
    SELECT * INTO STRICT v_proc FROM pg_catalog.pg_proc WHERE oid = v_sig::regprocedure;
    IF v_proc.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[]
       OR pg_catalog.has_function_privilege('anon', v_proc.oid, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', v_proc.oid, 'EXECUTE')
       OR pg_catalog.has_function_privilege('service_role', v_proc.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'M727 verification FAILED: % attributes or grants', v_sig;
    END IF;
  END LOOP;
  -- Rewritten functions keep their attributes (DB-002) and carry the M727 text.
  SELECT * INTO STRICT v_proc FROM pg_catalog.pg_proc WHERE oid = 'public.cancel_order_immediate(uuid,text)'::regprocedure;
  IF NOT v_proc.prosecdef OR v_proc.proconfig IS DISTINCT FROM ARRAY['search_path=public']::text[]
     OR pg_catalog.has_function_privilege('anon', v_proc.oid, 'EXECUTE')
     OR pg_catalog.has_function_privilege('authenticated', v_proc.oid, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', v_proc.oid, 'EXECUTE')
     OR pg_catalog.strpos(v_proc.prosrc, 'M727 (Waaiio Pay') = 0 THEN
    RAISE EXCEPTION 'M727 verification FAILED: cancel_order_immediate';
  END IF;
  SELECT * INTO STRICT v_proc FROM pg_catalog.pg_proc WHERE oid = 'public.svc_dva_admit_order_payment_dispatch(uuid,uuid,uuid)'::regprocedure;
  IF NOT v_proc.prosecdef OR v_proc.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[]
     OR pg_catalog.has_function_privilege('anon', v_proc.oid, 'EXECUTE')
     OR pg_catalog.has_function_privilege('authenticated', v_proc.oid, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', v_proc.oid, 'EXECUTE')
     OR pg_catalog.strpos(v_proc.prosrc, 'M727: a table order') = 0 THEN
    RAISE EXCEPTION 'M727 verification FAILED: svc_dva_admit_order_payment_dispatch';
  END IF;
  IF pg_catalog.strpos((SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = 'private.orders_table_fields_guard_723()'::regprocedure),
                       'M727: erase on customer delete') = 0 THEN
    RAISE EXCEPTION 'M727 verification FAILED: orders_table_fields_guard_723';
  END IF;
  IF pg_catalog.strpos((SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = 'private.web_checkout_place_order(uuid,uuid,uuid,jsonb)'::regprocedure),
                       'M727: table orders do not count') = 0
     OR pg_catalog.strpos((SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = 'private.web_checkout_place_order(uuid,uuid,uuid,jsonb)'::regprocedure),
                       'M727: a table order is not an unpaid checkout') = 0 THEN
    RAISE EXCEPTION 'M727 verification FAILED: web_checkout_place_order';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.orders'::regclass AND NOT tgisinternal
        AND tgname IN ('orders_table_status_guard_727', 'orders_table_fill_727')) <> 2 THEN
    RAISE EXCEPTION 'M727 verification FAILED: triggers';
  END IF;
END $m727_verify$;

COMMIT;
