-- ═══════════════════════════════════════════════════════
-- Migration 597: a customer's refund request keeps pence and cents
-- (refund_requests.amount INTEGER -> numeric(20,2))
--
-- Why (Owner 2026-12-08, "Right after this"): payments.amount has been
-- numeric(20,2) since M529, but refund_requests.amount is still INTEGER (M108).
-- The WhatsApp bot saves a request for the payment's remaining amount, so a
-- request for £15.50 (or what is left after a part refund) is rejected by the
-- database: the customer gets "something went wrong" and nobody hears of it.
-- Same change as M529 (platform_fees) and M575 (reseller_payouts): whole
-- numbers keep their value exactly.
--
-- What it changes, on public.refund_requests only:
--   amount: INTEGER -> numeric(20,2). NOT NULL is kept; there is no default
--   (M108 has none) and no CHECK is added.
--
-- Not changed (snapshotted first and compared at the end): the table's ACL,
-- row-level security, policies (the M590 pair), indexes, constraints and
-- triggers. No function is replaced: the only database reader of this column,
-- public.refund_request_link_refund_591 (M591, plpgsql), reads it into a record
-- and casts with ::numeric, so it is late-bound. No rows change value.
--
-- At apply the table is rewritten under ACCESS EXCLUSIVE; it is small. A refund
-- status change that fires the M591 trigger during that moment waits up to its
-- own 2s lock_timeout, then leaves its request "processing" with a WARNING, so
-- apply at a quiet time. Forward-only; can be applied before or after the app
-- (requests with pence or cents work only once it is applied). Idempotent:
-- re-running on numeric(20,2) does not rewrite the table. Needs M590 and M591.
-- Ends with a self-check that raises, and so undoes the whole file, if the
-- result is not exactly this. No BEGIN/COMMIT: applied as one whole-file
-- statement.
-- ═══════════════════════════════════════════════════════

-- State before the change, to prove it is kept.
DROP VIEW IF EXISTS pg_temp.m597_state;
DROP TABLE IF EXISTS pg_temp.m597_before;
CREATE TEMP VIEW m597_state AS
SELECT 'acl' AS item, coalesce((SELECT relacl::text FROM pg_class WHERE oid = 'public.refund_requests'::regclass), '') AS state
UNION ALL
SELECT 'rls', (SELECT relrowsecurity::text || ':' || relforcerowsecurity::text FROM pg_class WHERE oid = 'public.refund_requests'::regclass)
UNION ALL
SELECT 'policies', coalesce((SELECT string_agg(polname::text || ':' || polcmd::text || ':' || polpermissive::text || ':' || polroles::text
    || ':' || coalesce(pg_get_expr(polqual, polrelid), '') || ':' || coalesce(pg_get_expr(polwithcheck, polrelid), ''), ' | ' ORDER BY polname)
  FROM pg_policy WHERE polrelid = 'public.refund_requests'::regclass), '')
UNION ALL
SELECT 'indexes', coalesce((SELECT string_agg(pg_get_indexdef(indexrelid), ' | ' ORDER BY pg_get_indexdef(indexrelid))
  FROM pg_index WHERE indrelid = 'public.refund_requests'::regclass), '')
UNION ALL
SELECT 'constraints', coalesce((SELECT string_agg(conname::text || ':' || pg_get_constraintdef(oid), ' | ' ORDER BY conname)
  FROM pg_constraint WHERE conrelid = 'public.refund_requests'::regclass), '')
UNION ALL
SELECT 'triggers', coalesce((SELECT string_agg(pg_get_triggerdef(oid), ' | ' ORDER BY tgname)
  FROM pg_trigger WHERE tgrelid = 'public.refund_requests'::regclass AND NOT tgisinternal), '');
CREATE TEMP TABLE m597_before AS SELECT * FROM pg_temp.m597_state;

ALTER TABLE public.refund_requests
  ALTER COLUMN amount TYPE numeric(20,2) USING amount::numeric(20,2);

-- ── Self-check ────────────────────────────────────────────────────────────
DO $m597_verify$
DECLARE
  v_bad text;
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_attribute a
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = 'public.refund_requests'::regclass
       AND a.attname = 'amount'
       AND NOT a.attisdropped
       AND format_type(a.atttypid, a.atttypmod) = 'numeric(20,2)'
       AND a.attnotnull
       AND d.adbin IS NULL) THEN
    RAISE EXCEPTION 'M597 verify: refund_requests.amount is not numeric(20,2) NOT NULL with no default';
  END IF;

  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.refund_requests'::regclass) THEN
    RAISE EXCEPTION 'M597 verify: row-level security is off on refund_requests';
  END IF;

  -- The M590 final state: exactly two SELECT policies.
  IF coalesce((SELECT string_agg(polname::text || ':' || polcmd::text, ' ' ORDER BY polname)
                 FROM pg_policy WHERE polrelid = 'public.refund_requests'::regclass), '')
     <> 'owners_view_refund_requests:r refund_requests_admin_select:r' THEN
    RAISE EXCEPTION 'M597 verify: refund_requests policies are not the M590 pair';
  END IF;

  -- Everything else is as before.
  SELECT string_agg(b.item, ' ' ORDER BY b.item) INTO v_bad
    FROM pg_temp.m597_before b
    JOIN pg_temp.m597_state a ON a.item = b.item
   WHERE a.state IS DISTINCT FROM b.state;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'M597 verify: changed unexpectedly: %', v_bad;
  END IF;
  RAISE NOTICE 'M597: refund request amounts keep pence and cents';
END $m597_verify$;
DROP TABLE pg_temp.m597_before;
DROP VIEW pg_temp.m597_state;
