-- 590: refund requests change only through the server routes.
--
-- Sets one explicit state on public.refund_requests, so every environment
-- (and a fresh database) ends the same:
--   policies       refund_requests_admin_select: SELECT where public.is_admin()
--                  (replaces refund_requests_admin_all from 355), and the
--                  unchanged owners_view_refund_requests (SELECT, own shops).
--   anon           no table privileges.
--   authenticated  SELECT only. Row-level security still limits rows to admins
--                  or the shop's owner. SELECT is kept because the admin
--                  Payments page reads this table with the signed-in admin's
--                  session; the owner read policy is kept as it is.
--   service_role   unchanged. The bot inserts requests, and the decide route
--                  and the admin refund route update them, as service_role.
-- No data is read or changed. No function is created or changed.

-- service_role table privileges and the owner policy before the change, to prove
-- they are kept.
DROP TABLE IF EXISTS pg_temp.m590_service_privileges;
CREATE TEMP TABLE m590_service_privileges AS
SELECT a.privilege_type
  FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
 WHERE c.oid = 'public.refund_requests'::regclass AND a.grantee <> 0
   AND pg_get_userbyid(a.grantee) = 'service_role';
DROP TABLE IF EXISTS pg_temp.m590_owner_policy;
CREATE TEMP TABLE m590_owner_policy AS
SELECT polcmd, polpermissive, polroles, pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS with_check
  FROM pg_policy
 WHERE polrelid = 'public.refund_requests'::regclass AND polname = 'owners_view_refund_requests';

DROP POLICY IF EXISTS refund_requests_admin_all ON public.refund_requests;
-- The 108 name; 355 already dropped it. Dropped again so a fresh database ends the same.
DROP POLICY IF EXISTS admin_all_refund_requests ON public.refund_requests;
DROP POLICY IF EXISTS refund_requests_admin_select ON public.refund_requests;
CREATE POLICY refund_requests_admin_select ON public.refund_requests FOR SELECT USING (public.is_admin());

REVOKE ALL ON public.refund_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.refund_requests TO authenticated;

DO $m590_verify$
DECLARE
  v_bad text;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.refund_requests'::regclass) THEN
    RAISE EXCEPTION 'M590 verify: refund_requests row-level security is off';
  END IF;
  -- Exactly two policies, both SELECT only.
  SELECT string_agg(polname::text || ':' || polcmd::text, ' ' ORDER BY polname) INTO v_bad
    FROM pg_policy WHERE polrelid = 'public.refund_requests'::regclass;
  IF v_bad IS DISTINCT FROM 'owners_view_refund_requests:r refund_requests_admin_select:r' THEN
    RAISE EXCEPTION 'M590 verify: refund_requests policies are %', v_bad;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policy
                  WHERE polrelid = 'public.refund_requests'::regclass AND polname = 'refund_requests_admin_select'
                    AND polpermissive AND polroles = ARRAY[0::oid]
                    AND pg_get_expr(polqual, polrelid) IN ('is_admin()', 'public.is_admin()') AND polwithcheck IS NULL) THEN
    RAISE EXCEPTION 'M590 verify: refund_requests_admin_select is not SELECT USING (public.is_admin())';
  END IF;
  -- The owner policy is exactly as before.
  IF EXISTS ((SELECT * FROM m590_owner_policy
              EXCEPT
              SELECT polcmd, polpermissive, polroles, pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)
                FROM pg_policy WHERE polrelid = 'public.refund_requests'::regclass AND polname = 'owners_view_refund_requests')
             UNION ALL
             (SELECT polcmd, polpermissive, polroles, pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)
                FROM pg_policy WHERE polrelid = 'public.refund_requests'::regclass AND polname = 'owners_view_refund_requests'
              EXCEPT
              SELECT * FROM m590_owner_policy)) THEN
    RAISE EXCEPTION 'M590 verify: owners_view_refund_requests changed';
  END IF;
  -- anon and PUBLIC: nothing; authenticated: SELECT only.
  SELECT string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END || ':' || a.privilege_type, ' ')
    INTO v_bad
    FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
   WHERE c.oid = 'public.refund_requests'::regclass
     AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) = 'anon'
          OR (pg_get_userbyid(a.grantee) = 'authenticated' AND a.privilege_type <> 'SELECT'));
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'M590 verify: refund_requests still grants %', v_bad;
  END IF;
  IF NOT has_table_privilege('authenticated', 'public.refund_requests', 'SELECT') THEN
    RAISE EXCEPTION 'M590 verify: refund_requests lost authenticated SELECT';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) a
              WHERE t.attrelid = 'public.refund_requests'::regclass AND t.attnum > 0 AND NOT t.attisdropped
                AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))) THEN
    RAISE EXCEPTION 'M590 verify: refund_requests has column grants for anon, authenticated or PUBLIC';
  END IF;
  -- service_role table privileges are exactly as before.
  IF EXISTS ((SELECT privilege_type FROM m590_service_privileges
              EXCEPT
              SELECT a.privilege_type FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
               WHERE c.oid = 'public.refund_requests'::regclass AND a.grantee <> 0 AND pg_get_userbyid(a.grantee) = 'service_role')
             UNION ALL
             (SELECT a.privilege_type FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
               WHERE c.oid = 'public.refund_requests'::regclass AND a.grantee <> 0 AND pg_get_userbyid(a.grantee) = 'service_role'
              EXCEPT
              SELECT privilege_type FROM m590_service_privileges)) THEN
    RAISE EXCEPTION 'M590 verify: service_role privileges on refund_requests changed';
  END IF;
  RAISE NOTICE 'M590: refund_requests is read-only for signed-in sessions';
END $m590_verify$;
DROP TABLE pg_temp.m590_service_privileges;
DROP TABLE pg_temp.m590_owner_policy;
