-- ═══════════════════════════════════════════════════════
-- Migration 566: customer_subscriptions is written only by the service role
-- (least privilege, same shape as M558)
--
-- Why: every writer of customer_subscriptions is server code on the
-- service-role client, or a SECURITY DEFINER function that only service_role
-- may execute. Browser sessions only read it: the merchant recurring page
-- lists the business's own rows. The M017 policies and table grants were
-- wider than that use, so this narrows them.
--
-- What it changes, on public.customer_subscriptions only:
--   * the two browser write policies from M017 are dropped;
--   * "Service role full access on customer_subscriptions" is recreated
--     TO service_role;
--   * INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER are revoked from
--     PUBLIC, anon and authenticated (this also clears column-level grants);
--   * service_role keeps SELECT, INSERT, UPDATE, DELETE (granted again, so the
--     server writers work in every environment).
--
-- Not changed: SELECT grants, the two SELECT policies, rows, columns,
-- functions, triggers, constraints. Foreign-key actions run as the table
-- owner, so they are unaffected.
--
-- Can be applied before or after any app deploy. Idempotent. Ends with a
-- self-check that raises, and so undoes the whole file, if the result is not
-- exactly this. A database without these roles fails at the first statement
-- naming one. No BEGIN/COMMIT: applied as one whole-file statement.
-- ═══════════════════════════════════════════════════════

DROP POLICY IF EXISTS "Business owners can manage subscriptions" ON public.customer_subscriptions;
DROP POLICY IF EXISTS "Customers can update own subscriptions" ON public.customer_subscriptions;

DROP POLICY IF EXISTS "Service role full access on customer_subscriptions" ON public.customer_subscriptions;
CREATE POLICY "Service role full access on customer_subscriptions"
  ON public.customer_subscriptions
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON TABLE public.customer_subscriptions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.customer_subscriptions TO service_role;

-- ── Self-check ────────────────────────────────────────────────────────────
DO $$
DECLARE
  t CONSTANT text := 'public.customer_subscriptions';
  r text;
  priv text;
  p text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    FOREACH priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, t, priv) THEN
        RAISE EXCEPTION 'M566: % still has % on %', r, priv, t;
      END IF;
    END LOOP;
    -- Column privileges exist only for these three (and SELECT).
    FOREACH priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF has_any_column_privilege(r, t, priv) THEN
        RAISE EXCEPTION 'M566: % still has column % on %', r, priv, t;
      END IF;
    END LOOP;
  END LOOP;

  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF NOT has_table_privilege('service_role', t, priv) THEN
      RAISE EXCEPTION 'M566: service_role lost % on %', priv, t;
    END IF;
  END LOOP;

  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = t::regclass) THEN
    RAISE EXCEPTION 'M566: row level security is off on %', t;
  END IF;

  IF (SELECT count(*) FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'customer_subscriptions' AND cmd = 'SELECT'
        AND policyname IN ('Business owners can view subscriptions', 'Customers can view own subscriptions')) <> 2 THEN
    RAISE EXCEPTION 'M566: a read policy is missing on %', t;
  END IF;

  SELECT string_agg(policyname, ', ') INTO p
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'customer_subscriptions'
    AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
    AND roles && ARRAY['public', 'anon', 'authenticated']::name[];
  IF p IS NOT NULL THEN
    RAISE EXCEPTION 'M566: write policies still open to public/anon/authenticated: %', p;
  END IF;
END $$;
