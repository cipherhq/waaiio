-- 585: align money-table grants with the reviewed catalog.
--
-- Sets one explicit grant state on public.refunds, public.business_payouts and
-- public.payout_adjustments, so every environment (and a fresh database) ends
-- the same:
--   anon           no table privileges
--   authenticated  SELECT only. Row-level security (unchanged) still limits rows
--                  to the owner's businesses or to admins. SELECT is kept
--                  because the merchant payout balance and history routes, the
--                  dashboard financials page and the admin finance pages read
--                  these tables with the signed-in user's session.
--   service_role   its reviewed table privileges; on business_payouts that is
--                  DELETE and SELECT only. Column grants are not changed.
-- Writes stay with service_role and the database functions. The catalog delta
-- for this migration records the final state and supersedes the 570/571
-- predictions for the two payout tables. No data is read or changed.

-- service_role column grants before the change, to prove they are kept.
DROP TABLE IF EXISTS pg_temp.m585_service_columns;
CREATE TEMP TABLE m585_service_columns AS
SELECT t.attrelid::regclass::text AS table_name, t.attname::text AS column_name, a.privilege_type
  FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) a
 WHERE t.attrelid IN ('public.refunds'::regclass, 'public.business_payouts'::regclass, 'public.payout_adjustments'::regclass)
   AND t.attnum > 0 AND NOT t.attisdropped AND a.grantee <> 0 AND pg_get_userbyid(a.grantee) = 'service_role';

REVOKE ALL ON public.refunds, public.business_payouts, public.payout_adjustments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.refunds, public.business_payouts, public.payout_adjustments TO authenticated;
REVOKE REFERENCES, TRIGGER, TRUNCATE ON public.business_payouts FROM service_role;
-- MAINTAIN exists from PostgreSQL 17 on (production and staging run 17).
DO $m585_maintain$
BEGIN
  IF current_setting('server_version_num')::int >= 170000 THEN
    EXECUTE 'REVOKE MAINTAIN ON public.business_payouts FROM service_role';
  END IF;
END $m585_maintain$;

DO $m585_verify$
DECLARE
  v_table regclass;
  v_bad text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['public.refunds'::regclass, 'public.business_payouts'::regclass, 'public.payout_adjustments'::regclass] LOOP
    -- anon and PUBLIC: nothing; authenticated: SELECT only.
    SELECT string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END || ':' || a.privilege_type, ' ')
      INTO v_bad
      FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
     WHERE c.oid = v_table
       AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) = 'anon'
            OR (pg_get_userbyid(a.grantee) = 'authenticated' AND a.privilege_type <> 'SELECT'));
    IF v_bad IS NOT NULL THEN
      RAISE EXCEPTION 'M585 verify: % still grants %', v_table, v_bad;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
                    WHERE c.oid = v_table AND a.grantee <> 0 AND pg_get_userbyid(a.grantee) = 'authenticated'
                      AND a.privilege_type = 'SELECT') THEN
      RAISE EXCEPTION 'M585 verify: % lost authenticated SELECT', v_table;
    END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = v_table) THEN
      RAISE EXCEPTION 'M585 verify: % row-level security is off', v_table;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) a
                WHERE t.attrelid = v_table AND t.attnum > 0 AND NOT t.attisdropped
                  AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))) THEN
      RAISE EXCEPTION 'M585 verify: % has column grants for anon, authenticated or PUBLIC', v_table;
    END IF;
  END LOOP;
  -- service_role on business_payouts: nothing beyond DELETE and SELECT.
  SELECT string_agg(a.privilege_type, ' ') INTO v_bad
    FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
   WHERE c.oid = 'public.business_payouts'::regclass AND a.grantee <> 0
     AND pg_get_userbyid(a.grantee) = 'service_role' AND a.privilege_type NOT IN ('DELETE', 'SELECT');
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'M585 verify: business_payouts still grants service_role %', v_bad;
  END IF;
  -- service_role column grants are exactly as before.
  IF EXISTS (
       (SELECT * FROM m585_service_columns
        EXCEPT
        SELECT t.attrelid::regclass::text, t.attname::text, a.privilege_type
          FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) a
         WHERE t.attrelid IN ('public.refunds'::regclass, 'public.business_payouts'::regclass, 'public.payout_adjustments'::regclass)
           AND t.attnum > 0 AND NOT t.attisdropped AND a.grantee <> 0 AND pg_get_userbyid(a.grantee) = 'service_role')
       UNION ALL
       (SELECT t.attrelid::regclass::text, t.attname::text, a.privilege_type
          FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) a
         WHERE t.attrelid IN ('public.refunds'::regclass, 'public.business_payouts'::regclass, 'public.payout_adjustments'::regclass)
           AND t.attnum > 0 AND NOT t.attisdropped AND a.grantee <> 0 AND pg_get_userbyid(a.grantee) = 'service_role'
        EXCEPT
        SELECT * FROM m585_service_columns)) THEN
    RAISE EXCEPTION 'M585 verify: service_role column grants changed';
  END IF;
  RAISE NOTICE 'M585: money-table grants aligned';
END $m585_verify$;
DROP TABLE pg_temp.m585_service_columns;
