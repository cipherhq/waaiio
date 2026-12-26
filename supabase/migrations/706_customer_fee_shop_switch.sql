-- M706: the shop's own switch for passing the payment fee on to its customer (S10, S24, F1, F3, F7).
--
-- Two tables and one writer. Nothing here switches anything on: a shop can only be switched on
-- through the API, and the API refuses while no country is open (M703), which is every country
-- today. Applying this migration therefore changes no shop's behaviour and adds no fee to any
-- payment.
--
-- Reuses the merchant tax-settings table and route shape (M528:5-28), with ONE deliberate
-- difference that is the point of this migration: that table grants INSERT and UPDATE to
-- `authenticated`, so a shop owner's browser can write it directly. This one must not. The
-- country, money-route and tax checks live in the API; if the owner's browser could write the
-- switch row, those checks would be optional and a shop in a closed country could turn the fee
-- on for its customers. The owner therefore gets SELECT on its own row and nothing else.
--
-- The change history reuses M628:168-180 (`genuine_not_found_ceiling_changes`) with the same one
-- difference stated in S24: no UPDATE and no DELETE for any role Waaiio connects as, `service_role`
-- included. A history the server can rewrite is not a history. The table's owner is the one role
-- that could, because a table owner cannot be revoked from itself; nothing in Waaiio connects as
-- the owner, and section 6 below proves the claim in exactly that form rather than overstating it.
--
-- Both writes happen in one database step inside `private.customer_fee_set_shop_switch`, so the
-- switch and its history row are saved together or not at all (S24). The API never writes either
-- table directly.
BEGIN;

-- ── 1. The switch, one row per shop (S10) ──
CREATE TABLE IF NOT EXISTS public.customer_fee_shop_settings (
  business_id uuid PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  -- Which version of the statement the owner ticked (F3). NULL only while the switch is off.
  statement_version integer
    CONSTRAINT customer_fee_shop_settings_statement_version
      CHECK (statement_version IS NULL OR statement_version >= 1),
  -- The person who ticked it. Not a foreign key to auth.users, matching M628's audit columns.
  accepted_by uuid,
  accepted_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- "On" can never exist without a recorded tick: who, when, and which statement (F3). A row that
  -- claimed to be on with no acceptance would let a shop charge customers a fee nobody agreed to.
  CONSTRAINT customer_fee_shop_settings_acceptance CHECK (
    enabled = false
    OR (statement_version IS NOT NULL AND accepted_by IS NOT NULL AND accepted_at IS NOT NULL)
  )
);
COMMENT ON TABLE public.customer_fee_shop_settings IS
  'M706: whether one shop passes the payment fee on to its customer (F1). No row means off, which '
  'is every shop until its owner turns it on. Written only by '
  'private.customer_fee_set_shop_switch; the owner''s browser can read its own row and nothing more.';

-- ── 2. One row per change, append-only (S24) ──
CREATE TABLE IF NOT EXISTS public.customer_fee_shop_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  changed_by uuid NOT NULL,
  was_enabled boolean NOT NULL,
  now_enabled boolean NOT NULL,
  -- The statement version accepted by this change. NULL when the change switched the fee off.
  statement_version integer
    CONSTRAINT customer_fee_shop_changes_statement_version
      CHECK (statement_version IS NULL OR statement_version >= 1),
  changed_at timestamptz NOT NULL DEFAULT now(),
  -- The same rule as the switch itself: a change that turned it on carries the tick it was given.
  CONSTRAINT customer_fee_shop_changes_acceptance CHECK (
    now_enabled = false OR statement_version IS NOT NULL
  )
);
CREATE INDEX IF NOT EXISTS customer_fee_shop_changes_business_idx
  ON public.customer_fee_shop_changes (business_id, changed_at);
COMMENT ON TABLE public.customer_fee_shop_changes IS
  'M706: one row per change to a shop''s payment-fee switch: who, when, before, after and the '
  'statement version (S24). Append-only: no role Waaiio connects as may update or delete a row, '
  'service_role included. Only the table''s owner could, and nothing connects as the owner. '
  'This answers who had it on and when; what a customer actually paid is pinned on the payment.';

-- ── 3. Row security and grants (S13, the access matrix) ──
-- The switch: row security on, nothing allowed by default, the owner may read its own row only.
ALTER TABLE public.customer_fee_shop_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_fee_shop_settings
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.customer_fee_shop_settings TO authenticated;
-- No DELETE: a shop's switch row goes only when the shop itself does, through the cascade.
GRANT SELECT, INSERT, UPDATE ON TABLE public.customer_fee_shop_settings TO service_role;
DROP POLICY IF EXISTS customer_fee_shop_owner_select ON public.customer_fee_shop_settings;
CREATE POLICY customer_fee_shop_owner_select ON public.customer_fee_shop_settings
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.businesses b
    WHERE b.id = customer_fee_shop_settings.business_id AND b.owner_id = (SELECT auth.uid())
  ));

-- The history: row security on and no policy at all, so `authenticated` is denied twice over —
-- once for having no grant and once for having no policy. The server reads and adds, never more.
ALTER TABLE public.customer_fee_shop_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.customer_fee_shop_changes
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.customer_fee_shop_changes TO service_role;

-- ── 4. The one writer: switch and history in a single step (S24, F3) ──
CREATE OR REPLACE FUNCTION private.customer_fee_set_shop_switch(
  p_business_id uuid,
  p_changed_by uuid,
  p_enabled boolean,
  p_statement_version integer
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M706: sets one shop's switch and records the change in the same transaction.
--
-- This deliberately does NOT check the country, the money route, the shop's tax setting or the
-- provider. Those are the API's checks (S10) and they need the versioned settings snapshot, which
-- is not this function's business. What it does enforce is the one rule that must hold however
-- the row is written: the fee cannot be on without a recorded tick (F3).
--
-- Turning the switch to the state it is already in writes no history row and reports no change,
-- so a repeated save from a double-clicked button does not fill the history with noise.
DECLARE
  v_was boolean;
  v_had_row boolean;
BEGIN
  IF p_business_id IS NULL OR p_changed_by IS NULL OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'customer_fee_set_shop_switch: business, person and state required'
      USING ERRCODE = '22023';
  END IF;
  IF p_enabled AND (p_statement_version IS NULL OR p_statement_version < 1) THEN
    RAISE EXCEPTION 'customer_fee_set_shop_switch: a statement version is required to turn it on'
      USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id) THEN
    RAISE EXCEPTION 'customer_fee_set_shop_switch: unknown business' USING ERRCODE = 'P0002';
  END IF;

  -- One shop at a time, so two saves cannot interleave and record the wrong "before" state.
  PERFORM pg_advisory_xact_lock(hashtext('customer_fee_shop:' || p_business_id::text));

  SELECT s.enabled INTO v_was
  FROM public.customer_fee_shop_settings s
  WHERE s.business_id = p_business_id;
  v_had_row := FOUND;
  IF NOT v_had_row THEN
    v_was := false;  -- No row means off (F1).
  END IF;

  IF v_was = p_enabled THEN
    RETURN jsonb_build_object('changed', false, 'enabled', p_enabled);
  END IF;

  INSERT INTO public.customer_fee_shop_settings AS s
    (business_id, enabled, statement_version, accepted_by, accepted_at, updated_at)
  VALUES (
    p_business_id,
    p_enabled,
    CASE WHEN p_enabled THEN p_statement_version END,
    CASE WHEN p_enabled THEN p_changed_by END,
    CASE WHEN p_enabled THEN now() END,
    now()
  )
  ON CONFLICT (business_id) DO UPDATE SET
    enabled = EXCLUDED.enabled,
    statement_version = EXCLUDED.statement_version,
    accepted_by = EXCLUDED.accepted_by,
    accepted_at = EXCLUDED.accepted_at,
    updated_at = EXCLUDED.updated_at;

  INSERT INTO public.customer_fee_shop_changes
    (business_id, changed_by, was_enabled, now_enabled, statement_version)
  VALUES (
    p_business_id,
    p_changed_by,
    v_was,
    p_enabled,
    CASE WHEN p_enabled THEN p_statement_version END
  );

  RETURN jsonb_build_object('changed', true, 'enabled', p_enabled);
END
$function$;

-- ── 5. The SECURITY INVOKER wrapper the server calls (M628:636-647 pattern) ──
CREATE OR REPLACE FUNCTION public.svc_customer_fee_set_shop_switch(
  p_business_id uuid,
  p_changed_by uuid,
  p_enabled boolean,
  p_statement_version integer
)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
  SELECT private.customer_fee_set_shop_switch(
    p_business_id, p_changed_by, p_enabled, p_statement_version);
$function$;

REVOKE ALL ON FUNCTION private.customer_fee_set_shop_switch(uuid, uuid, boolean, integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.svc_customer_fee_set_shop_switch(uuid, uuid, boolean, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.customer_fee_set_shop_switch(uuid, uuid, boolean, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.svc_customer_fee_set_shop_switch(uuid, uuid, boolean, integer)
  TO service_role;

-- ── 6. Check that the grants above were written as intended, at the moment they are written ──
--
-- What this check is, and what it is not. It reads the grants a few lines after this migration
-- set them, so it catches a mistake in THIS file: a REVOKE that missed a role, a GRANT with a
-- privilege too many. It cannot catch a later migration widening them, for two reasons — an
-- already-applied migration never runs again, and the repair step above would in any case put the
-- grant back before this check looked at it. Credit for guarding the invariant against a later
-- widening belongs to `lib/__tests__/customer-fee-shop-switch-db.test.ts`, which asserts it
-- against the FINAL cumulative state after the whole chain has replayed: after the full replay,
-- no role but the table's owner holds write on the history table, and none of the public roles
-- holds anything but read on the settings table. That is the assertion a widening trips.
-- Corrected after review on PR #1589, which proved this check succeeds on a widened grant.
DO $m706_check$
DECLARE
  v_bad text;
  v_owner text;
BEGIN
  -- No role that the application ever connects as may update or delete a history row. A mistake
  -- in the REVOKE and GRANT pair above fails this migration rather than shipping quietly.
  --
  -- The table's own owner is excluded, and that exclusion is a statement of fact rather than a
  -- loophole: a table's owner implicitly holds every privilege on it and cannot be revoked from
  -- itself. The guarantee S24 needs is the one that can actually be made — no role Waaiio's
  -- servers, browsers or API keys authenticate as can rewrite history. Nothing in Waaiio connects
  -- as the owner; `service_role` is the most privileged connection there is, and it gets INSERT
  -- and SELECT only.
  SELECT tableowner INTO v_owner
  FROM pg_tables WHERE schemaname = 'public' AND tablename = 'customer_fee_shop_changes';
  SELECT string_agg(format('%s:%s', grantee, privilege_type), ', ')
    INTO v_bad
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND table_name = 'customer_fee_shop_changes'
    AND grantee <> v_owner
    AND privilege_type IN ('UPDATE', 'DELETE');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'M706: customer_fee_shop_changes must be append-only, found %', v_bad;
  END IF;

  -- The owner's browser must not be able to write the switch. This is the one deliberate
  -- difference from the tax-settings table and the whole reason the API's checks mean anything.
  SELECT string_agg(format('%s:%s', grantee, privilege_type), ', ')
    INTO v_bad
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND table_name = 'customer_fee_shop_settings'
    AND grantee IN ('anon', 'authenticated', 'PUBLIC')
    AND privilege_type <> 'SELECT';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'M706: the switch must be server-written only, found %', v_bad;
  END IF;
END $m706_check$;

COMMIT;
