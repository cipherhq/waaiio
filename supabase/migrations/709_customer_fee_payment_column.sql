-- M709: the pass-on payment fee on the payment itself (requirements S1, S2).
-- Approved requirements: "Pass the payment fee on to its customer", revision r6
-- (sha256 ca99d6d3e2f583f0b8978857333571c5678feb593ea46e4c916f69b83d8ee8a2).
--
-- Everything stays OFF. No country carries an "allowed" reading (B5) and no shop can be switched on
-- (M706), so nothing writes either the column or the fee-basis key, and every check below is a
-- no-op for every payment that exists or can be made today.
--
-- §1  payments.customer_fee_amount (S1): the payment fee the customer paid, in the unit of
--     payments.amount. Two decimals; empty, or above 0 and below the amount charged.
--     payments.amount stays the FULL amount charged, so every provider check still matches
--     (P/authority.ts:238, P/webhook-handler.ts:104-107, byo-webhook route:414,465). Order,
--     booking, invoice, ticket and campaign totals stay fee-free: nothing here touches them.
-- §2  fee_basis accepts the same figure as one more optional, checked key (S2). public
--     .validate_fee_basis() refuses every unknown key, so the key and the column must ship
--     together or a writer could never pin both.
-- §3  The guard (S1, access matrix row "payments.customer_fee_amount / anyone, after the payment is
--     made / change / deny"): the figure is set once, when the payment is made, and never edited —
--     neither the column nor its fee-basis copy. At creation the two must agree: a payment may not
--     claim one fee in the column and another in the basis, because the money report (S25) reads
--     the column while the fee calculation reads the basis.
--
-- Reuses the proven shape of M609's delivery part of a payment, which solves the same problem — one
-- more Waaiio-side amount inside one payment: M609:56-61 (column, check, comment), M609:64-154 (the
-- fee-basis key), M609:168-246 (the pinned-at-creation guard). The in-place rewrite in §2 follows
-- M689 §4 rather than M609's whole-function replacement, because M689 has since added its own key:
-- replacing the function from M609's text would silently drop `country`.
--
-- DB-002: the guard is SECURITY DEFINER in private with search_path ''; no app role is granted
-- EXECUTE on it (a trigger function needs none). DB-001/DB-006: no extension call. No new table, so
-- no RLS decision. ROLLBACK: docs/ops/709-customer-fee-payment-column-rollback.sql, as a
-- reviewed migration. Revert the app first.
BEGIN;

-- ── 1. The fee the customer paid, on the payment (S1) ───────────────────────────────────────────
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS customer_fee_amount numeric(12,2);
ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_customer_fee_amount_check;
ALTER TABLE public.payments ADD CONSTRAINT payments_customer_fee_amount_check
  CHECK (customer_fee_amount IS NULL OR (customer_fee_amount > 0 AND customer_fee_amount < amount));
COMMENT ON COLUMN public.payments.customer_fee_amount IS
  'M709 S1: the payment fee this customer paid on top of the sale price, same unit as amount, which stays the full amount charged. Set once when the payment is made and never edited (§3). Empty on every payment that does not pass the fee on.';

-- ── 2. fee_basis accepts the figure as one more optional key (S2) ───────────────────────────────
-- Attribute-preserving, idempotent, exactly-once in-place rewrite, the same technique as M689 §4.
-- A whole-function replacement is NOT used: M376 created this function, M609 replaced it whole and
-- M689 rewrote it in place, so restating it from any earlier text would drop a later key.
DO $m709_basis$
DECLARE
  r record;
  v_oid oid;
  v_count int;
  v_def text;
  v_before record;
  v_after record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public.validate_fee_basis()',
     '(''country'' /\* M689[^*]*\*/)',
     '\1,
    ''customer_fee_amount'' /* M709 S2: optional, the payment fee the customer paid on this payment */',
     'M709 S2: optional, the payment fee'),
    ('public.validate_fee_basis()',
     '-- M609: waaiio_delivery_amount, when present, is a positive number',
     '-- M709 S2: customer_fee_amount, when present, is a positive number; the guard checks it against the column.
    IF NEW.fee_basis ? ''customer_fee_amount'' AND (jsonb_typeof(NEW.fee_basis -> ''customer_fee_amount'') <> ''number''
       OR (NEW.fee_basis ->> ''customer_fee_amount'')::numeric <= 0) THEN
      RAISE EXCEPTION ''fee_basis.customer_fee_amount must be a positive number'';
    END IF;
    -- M609: waaiio_delivery_amount, when present, is a positive number',
     'M709 S2: customer_fee_amount, when present')
  ) AS t(sig, pattern, replacement, marker) LOOP
    v_oid := to_regprocedure(r.sig);
    IF v_oid IS NULL THEN RAISE EXCEPTION 'M709: % is missing', r.sig; END IF;
    IF (SELECT prosrc FROM pg_proc WHERE oid = v_oid) LIKE '%' || r.marker || '%' THEN CONTINUE; END IF;
    SELECT count(*) INTO v_count FROM regexp_matches((SELECT prosrc FROM pg_proc WHERE oid = v_oid), r.pattern, 'g');
    IF v_count <> 1 THEN RAISE EXCEPTION 'M709: % matches % times, expected exactly 1', r.sig, v_count; END IF;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
    v_def := regexp_replace(pg_get_functiondef(v_oid), r.pattern, r.replacement);
    EXECUTE v_def;
    SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
    IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
       IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
      RAISE EXCEPTION 'M709: % lost an attribute on rewrite', r.sig;
    END IF;
  END LOOP;
END $m709_basis$;

-- ── 3. Set once when the payment is made, never edited (S1) ─────────────────────────────────────
CREATE OR REPLACE FUNCTION private.customer_fee_payment_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_key text;
BEGIN
  v_key := NEW.fee_basis ->> 'customer_fee_amount';
  IF TG_OP = 'UPDATE' THEN
    -- Neither the figure nor its fee-basis copy may be written, cleared or changed after creation.
    IF NEW.customer_fee_amount IS DISTINCT FROM OLD.customer_fee_amount
       OR v_key IS DISTINCT FROM (OLD.fee_basis ->> 'customer_fee_amount') THEN
      RAISE EXCEPTION 'customer_fee_refused: amount_pinned' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- At creation the column and the basis must say the same thing, or neither may say anything.
  -- A payment with no fee passed on carries no key; one that passes it on carries exactly its own
  -- figure. fee_basis is null on fee-policy v0 rows, which carry no key by definition.
  IF NEW.customer_fee_amount IS NULL THEN
    IF v_key IS NOT NULL THEN
      RAISE EXCEPTION 'customer_fee_refused: fee_basis_without_amount' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.fee_basis IS NOT NULL
        AND (v_key IS NULL OR v_key::numeric IS DISTINCT FROM NEW.customer_fee_amount) THEN
    RAISE EXCEPTION 'customer_fee_refused: fee_basis_amount_mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS payments_customer_fee_guard ON public.payments;
CREATE TRIGGER payments_customer_fee_guard BEFORE INSERT OR UPDATE ON public.payments
  FOR EACH ROW EXECUTE FUNCTION private.customer_fee_payment_guard();

COMMIT;
