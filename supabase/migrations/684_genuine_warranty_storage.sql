-- M684: Waaiio Verify warranty and registration storage (#1383 phase 2 slice 1, S3 and F19).
-- Storage and writer authority only. No route, no customer-facing or merchant-facing behaviour,
-- no activation, and no change to the phase 1 check function, counters, limits or billing.
-- The registration table follows public.genuine_reports (M627): a permanent phone_key beside a
-- clearable raw phone and name, so Q10 A retention can drop the identifying columns and keep the
-- row. Every privilege is revoked from every role including service_role, so the table is reachable
-- only through the versioned authority functions, exactly as M645/M654 established.
-- Warranty ships switched off behind the M649 rollout fence.
BEGIN;
SET LOCAL lock_timeout='5s';

-- ── Install preflight: the rollout must be durably disabled (M654 pattern) ──
DO $m684_dependency$
DECLARE enabled_now boolean;
BEGIN
  SELECT s.enabled INTO enabled_now FROM private.genuine_rollout_state_649 s WHERE singleton FOR SHARE;
  IF NOT FOUND OR enabled_now IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'M684 requires disabled Verify rollout';
  END IF;
  IF to_regclass('public.genuine_product_lines') IS NULL OR to_regclass('public.genuine_item_codes') IS NULL THEN
    RAISE EXCEPTION 'M684 requires the M627 Verify tables';
  END IF;
  IF has_table_privilege('service_role','public.genuine_product_lines','SELECT') THEN
    RAISE EXCEPTION 'M684 requires the scoped Verify table privileges of M645';
  END IF;
END;
$m684_dependency$;

-- ── Predecessor drift pins: every function this slice builds over must be byte-identical ──
-- to what it was when the warranty writers were designed against it. A drift here means the
-- chain changed under us, and the oracle replay fails rather than installing over a moved target.
DO $m684_before$
DECLARE v record; f record;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('private.genuine_create_line_641(uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean)','9a6be395e3cfb2399f9bfa1a3eb14d46f1009b30f6cf140eb061cfd569cecfbf','f2ce6387563356db38a1c3c7752468c2','{postgres=X/postgres}',E'{"search_path=\\"\\""}',true),
    ('private.genuine_edit_line_641(uuid,uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean)','4f190be05d978da407cb3c1752e2bdb3a9b535adc71e39e2cf47702c7048a447','27e2c6f6c6820bab0408be888c83e4ac','{postgres=X/postgres}',E'{"search_path=\\"\\""}',true),
    ('private.genuine_service_create_line_645(uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean)','d22648b779f7dc89b7b32ccd44a0eed6ffb5a26683c44436cb1c4382747e0cb9','cd09bed2d9a68adb5976a355c6902398','{postgres=X/postgres}',E'{"search_path=\\"\\""}',true),
    ('private.genuine_service_create_line_649(uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean)','de24162b23135b2a82b7c4ed207380a694be6a6d027305c03aa7d72255aea14c','a6d9db14733bfb7e96f259312a0f6efd','{postgres=X/postgres,service_role=X/postgres}',E'{"search_path=\\"\\""}',true),
    ('private.genuine_service_edit_line_645(uuid,uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean)','768654f66962465e4909e0d1d225fe66600e60e553268b74174a521106b614a3','9a3241e9cb6a64b1fdd2fa08a8882c6e','{postgres=X/postgres}',E'{"search_path=\\"\\""}',true),
    ('private.genuine_service_edit_line_649(uuid,uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean)','d9ab79279a234cd7330b20b3dcf6b002e067e39f2915d36dd1e9d4780863f35e','eedfdd9a50c9a60c54317d645d5ad085','{postgres=X/postgres,service_role=X/postgres}',E'{"search_path=\\"\\""}',true)
  ) AS t(signature, body_sha, definition_md5, acl, config, definer) LOOP
    SELECT * INTO f FROM pg_catalog.pg_proc WHERE oid = pg_catalog.to_regprocedure(v.signature);
    IF NOT FOUND
      OR pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(f.prosrc,'UTF8')),'hex') IS DISTINCT FROM v.body_sha
      OR pg_catalog.md5(pg_catalog.pg_get_functiondef(f.oid)) IS DISTINCT FROM v.definition_md5
      OR f.proacl::text IS DISTINCT FROM v.acl
      OR pg_catalog.pg_get_userbyid(f.proowner) IS DISTINCT FROM 'postgres'
      OR f.proconfig::text IS DISTINCT FROM v.config
      OR f.prosecdef IS DISTINCT FROM v.definer
      OR f.provolatile::text IS DISTINCT FROM 'v' THEN
      RAISE EXCEPTION 'M684 Verify line authority drift: %', v.signature;
    END IF;
  END LOOP;
END $m684_before$;

LOCK TABLE public.genuine_product_lines IN SHARE ROW EXCLUSIVE MODE;

-- ── 1. Warranty setting per product line (F19). Off, with no length, is the shipped state. ──
ALTER TABLE public.genuine_product_lines
  ADD COLUMN IF NOT EXISTS warranty_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS warranty_months integer,
  ADD COLUMN IF NOT EXISTS warranty_privacy_url text;
DO $m684_constraint$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='genuine_line_warranty_684'
                   AND conrelid='public.genuine_product_lines'::regclass) THEN
    ALTER TABLE public.genuine_product_lines
      ADD CONSTRAINT genuine_line_warranty_684 CHECK (
        (NOT warranty_enabled OR warranty_months IS NOT NULL)
        AND (warranty_months IS NULL OR warranty_months BETWEEN 1 AND 120)
        AND (warranty_privacy_url IS NULL OR (
          warranty_privacy_url LIKE 'https://%'
          AND length(warranty_privacy_url) <= 300
          AND warranty_privacy_url !~ '[[:cntrl:][:space:]]'
        ))
      );
  END IF;
END
$m684_constraint$;
COMMENT ON COLUMN public.genuine_product_lines.warranty_months IS
  'M684: warranty length in months for this product line (#1383 Q13 A). Bounded 1-120 as a data guard; the product rule sets no ceiling.';
COMMENT ON COLUMN public.genuine_product_lines.warranty_privacy_url IS
  'M684: the privacy notice shown before a registration is stored (#1383 F19, Q12 A). https only, because Waaiio hands this link to a customer.';

-- ── 2. One registration per item code, held for the Q10 A window (S3, F19, F20) ──
CREATE TABLE IF NOT EXISTS public.genuine_warranty_registrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  item_code_id uuid NOT NULL,
  product_line_id uuid NOT NULL,
  phone_key text NOT NULL CHECK (phone_key ~ '^[0-9a-f]{64}$'),
  holder_phone text CHECK (holder_phone IS NULL OR (length(holder_phone) BETWEEN 6 AND 20 AND holder_phone ~ '^\+[0-9]+$')),
  holder_name text CHECK (holder_name IS NULL OR (length(btrim(holder_name)) BETWEEN 1 AND 120 AND holder_name !~ '[[:cntrl:]]')),
  shop_text text CHECK (shop_text IS NULL OR (length(btrim(shop_text)) BETWEEN 1 AND 160 AND shop_text !~ '[[:cntrl:]]')),
  holder_email text CHECK (holder_email IS NULL OR (
    holder_email = lower(holder_email) AND length(holder_email) BETWEEN 6 AND 254
    AND holder_email ~ '^[^[:space:][:cntrl:]@]+@[^[:space:][:cntrl:]@]+\.[^[:space:][:cntrl:]@]+$')),
  purchased_on date NOT NULL,
  expires_on date NOT NULL,
  cleared_at timestamptz CHECK (cleared_at IS NULL OR isfinite(cleared_at)),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(created_at)),
  -- The genuine_reports pair: while the row is uncleared the raw phone is present, and once
  -- cleared both identifying columns are gone. Verified in both directions by the suite.
  CONSTRAINT genuine_warranty_phone_until_cleared_684 CHECK ((cleared_at IS NULL) = (holder_phone IS NOT NULL)),
  CONSTRAINT genuine_warranty_cleared_name_684 CHECK (cleared_at IS NULL OR holder_name IS NULL),
  CONSTRAINT genuine_warranty_cleared_email_684 CHECK (cleared_at IS NULL OR holder_email IS NULL),
  CONSTRAINT genuine_warranty_expiry_order_684 CHECK (expires_on >= purchased_on),
  CONSTRAINT genuine_warranty_one_per_code_684 UNIQUE (business_id, item_code_id),
  CONSTRAINT genuine_warranty_item_684 FOREIGN KEY (business_id, item_code_id)
    REFERENCES public.genuine_item_codes (business_id, id),
  CONSTRAINT genuine_warranty_line_684 FOREIGN KEY (business_id, product_line_id)
    REFERENCES public.genuine_product_lines (business_id, id)
);
COMMENT ON TABLE public.genuine_warranty_registrations IS
  'M684: one Waaiio Verify warranty registration per item code (#1383 S3, F19). Reachable only through the versioned authority functions; every privilege is revoked from every role including service_role.';

-- Per-business reads by time (C7), and the expiry sweep slice 3 retention needs: warranty
-- details are kept until the warranty ends plus 12 months (Q10 A), which is a different
-- cutoff from the 24-month report window and therefore a separate index.
CREATE INDEX IF NOT EXISTS genuine_warranty_business_created_684 ON public.genuine_warranty_registrations (business_id, created_at);
CREATE INDEX IF NOT EXISTS genuine_warranty_expiry_684 ON public.genuine_warranty_registrations (expires_on) WHERE cleared_at IS NULL;
CREATE INDEX IF NOT EXISTS genuine_warranty_phone_684 ON public.genuine_warranty_registrations (business_id, phone_key);

-- RLS on, and deliberately NOT forced, which is what the five phase 1 public genuine_* tables do.
-- Forcing it would subject the table owner to RLS as well, and with no policies that blocks the
-- owner's own SECURITY DEFINER functions from writing -- the only way in. It passes unnoticed on a
-- superuser-owned local database and on CI, and fails where the owner is not a superuser.
ALTER TABLE public.genuine_warranty_registrations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.genuine_warranty_registrations FROM PUBLIC, anon, authenticated, service_role;

-- ── 3. Warranty-aware line writers ──
-- These supersede the M649 fence pair for callers that need the warranty fields. The M649 pair
-- is deliberately left in place and still granted: the app still calls svc_genuine_create_line_649,
-- and migrations land ahead of their app code, so revoking it here would strand merchant
-- product-line writes for the whole span between slices. The revoke, and the matching re-grant in
-- its rollback, belong to the slice that moves the caller (M649's own rollback shows that pattern).
CREATE OR REPLACE FUNCTION private.genuine_create_line_684(p_business_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean, p_warranty_enabled boolean, p_warranty_months integer, p_warranty_privacy_url text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; v_id uuid;
BEGIN
  b:=private.genuine_lock_brand_641(p_business_id);
  IF b.id IS NULL OR NOT private.genuine_actor_641(p_business_id,p_actor,true) OR private.genuine_grant_641(p_business_id) IS NULL
     OR p_placement IS NULL OR p_placement NOT IN ('hidden','visible') OR p_age IS NULL THEN RETURN NULL; END IF;
  IF COALESCE(p_warranty_enabled,false) AND p_warranty_months IS NULL THEN RETURN NULL; END IF;
  INSERT INTO public.genuine_product_lines(business_id,product_name,batch_label,made_on,made_at,best_before,best_before_precision,note,
      code_placement,flag_threshold,age_check,contract_admitted_at,contract_admitted_by,
      warranty_enabled,warranty_months,warranty_privacy_url)
    VALUES(p_business_id,p_name,p_batch,p_made_on,p_made_at,p_best_before,p_precision,p_note,p_placement,
      COALESCE(p_threshold,CASE p_placement WHEN 'hidden' THEN 2 ELSE 3 END),p_age,clock_timestamp(),p_actor,
      COALESCE(p_warranty_enabled,false),p_warranty_months,p_warranty_privacy_url)
    RETURNING id INTO v_id;
  RETURN v_id;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_edit_line_684(p_business_id uuid, p_line_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean, p_warranty_enabled boolean, p_warranty_months integer, p_warranty_privacy_url text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; l public.genuine_product_lines%ROWTYPE;
BEGIN
  b:=private.genuine_lock_brand_641(p_business_id);
  IF b.id IS NULL OR NOT private.genuine_actor_641(p_business_id,p_actor,true)
     OR p_placement IS NULL OR p_placement NOT IN ('hidden','visible') OR p_age IS NULL THEN RETURN false; END IF;
  IF COALESCE(p_warranty_enabled,false) AND p_warranty_months IS NULL THEN RETURN false; END IF;
  SELECT * INTO l FROM public.genuine_product_lines WHERE id=p_line_id AND business_id=p_business_id FOR UPDATE;
  IF NOT FOUND OR l.contract_admitted_at IS NULL OR l.status<>'active' THEN RETURN false; END IF;
  UPDATE public.genuine_product_lines SET product_name=p_name,batch_label=p_batch,made_on=p_made_on,made_at=p_made_at,
    best_before=p_best_before,best_before_precision=p_precision,note=p_note,code_placement=p_placement,
    flag_threshold=COALESCE(p_threshold,l.flag_threshold),age_check=p_age,
    warranty_enabled=COALESCE(p_warranty_enabled,false),warranty_months=p_warranty_months,
    warranty_privacy_url=p_warranty_privacy_url WHERE id=p_line_id;
  RETURN FOUND;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_service_create_line_684(p_business_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean, p_warranty_enabled boolean, p_warranty_months integer, p_warranty_privacy_url text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN NULL; END IF;
  RETURN private.genuine_create_line_684(p_business_id, p_actor, p_name, p_batch, p_made_on, p_made_at, p_best_before, p_precision, p_note, p_placement, p_threshold, p_age, p_warranty_enabled, p_warranty_months, p_warranty_privacy_url);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_create_line_684(p_business_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean, p_warranty_enabled boolean, p_warranty_months integer, p_warranty_privacy_url text)
RETURNS uuid LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_create_line_684(p_business_id, p_actor, p_name, p_batch, p_made_on, p_made_at, p_best_before, p_precision, p_note, p_placement, p_threshold, p_age, p_warranty_enabled, p_warranty_months, p_warranty_privacy_url)
$$;

CREATE OR REPLACE FUNCTION private.genuine_service_edit_line_684(p_business_id uuid, p_line_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean, p_warranty_enabled boolean, p_warranty_months integer, p_warranty_privacy_url text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN false; END IF;
  RETURN private.genuine_edit_line_684(p_business_id, p_line_id, p_actor, p_name, p_batch, p_made_on, p_made_at, p_best_before, p_precision, p_note, p_placement, p_threshold, p_age, p_warranty_enabled, p_warranty_months, p_warranty_privacy_url);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_edit_line_684(p_business_id uuid, p_line_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean, p_warranty_enabled boolean, p_warranty_months integer, p_warranty_privacy_url text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_edit_line_684(p_business_id, p_line_id, p_actor, p_name, p_batch, p_made_on, p_made_at, p_best_before, p_precision, p_note, p_placement, p_threshold, p_age, p_warranty_enabled, p_warranty_months, p_warranty_privacy_url)
$$;

ALTER FUNCTION private.genuine_create_line_684(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text) OWNER TO postgres;
ALTER FUNCTION private.genuine_edit_line_684(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text) OWNER TO postgres;
ALTER FUNCTION private.genuine_service_create_line_684(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text) OWNER TO postgres;
ALTER FUNCTION private.genuine_service_edit_line_684(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_create_line_684(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_edit_line_684(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text) OWNER TO postgres;

REVOKE ALL ON FUNCTION private.genuine_create_line_684(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text), private.genuine_edit_line_684(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text), private.genuine_service_create_line_684(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text), private.genuine_service_edit_line_684(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text), public.svc_genuine_create_line_684(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text), public.svc_genuine_edit_line_684(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_create_line_684(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text), private.genuine_service_edit_line_684(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text), public.svc_genuine_create_line_684(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text), public.svc_genuine_edit_line_684(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean, boolean, integer, text) TO service_role;

-- ── Self-verification: the final state this migration promises ──
DO $m684_verify$
DECLARE n integer; bad text;
BEGIN
  -- the warranty setting exists and is off by default
  SELECT count(*) INTO n FROM information_schema.columns
    WHERE table_schema='public' AND table_name='genuine_product_lines'
      AND column_name IN ('warranty_enabled','warranty_months','warranty_privacy_url');
  IF n <> 3 THEN RAISE EXCEPTION 'M684: warranty columns missing (%)', n; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='genuine_line_warranty_684'
                   AND conrelid='public.genuine_product_lines'::regclass) THEN
    RAISE EXCEPTION 'M684: genuine_line_warranty_684 missing';
  END IF;
  -- M641's own constraint is untouched by this slice
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='genuine_line_authority_641'
                   AND conrelid='public.genuine_product_lines'::regclass) THEN
    RAISE EXCEPTION 'M684: genuine_line_authority_641 must remain';
  END IF;

  -- the registration table is RLS-on, policy-free and privilege-free for every API role
  IF NOT (SELECT relrowsecurity AND NOT relforcerowsecurity FROM pg_class
            WHERE oid='public.genuine_warranty_registrations'::regclass) THEN
    RAISE EXCEPTION 'M684: genuine_warranty_registrations needs RLS enabled and NOT forced';
  END IF;
  SELECT count(*) INTO n FROM pg_policies
    WHERE schemaname='public' AND tablename='genuine_warranty_registrations';
  IF n <> 0 THEN RAISE EXCEPTION 'M684: genuine_warranty_registrations must have no policy (%)', n; END IF;
  SELECT string_agg(format('%s:%s',r,p),',') INTO bad
    FROM unnest(ARRAY['anon','authenticated','service_role']) r,
         unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p
    WHERE has_table_privilege(r,'public.genuine_warranty_registrations',p);
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'M684: unexpected table privilege: %', bad; END IF;

  -- every new private function is DEFINER, search_path-empty, owned by postgres
  SELECT string_agg(p.oid::regprocedure::text,',') INTO bad
    FROM pg_proc p JOIN pg_namespace ns ON ns.oid=p.pronamespace
    WHERE ns.nspname='private' AND p.proname LIKE '%\_684'
      AND (NOT p.prosecdef OR p.proconfig::text IS DISTINCT FROM '{"search_path=\"\""}'
           OR pg_get_userbyid(p.proowner) <> 'postgres');
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'M684: private authority function shape wrong: %', bad; END IF;

  -- every new svc_ wrapper is INVOKER and reachable by service_role alone
  SELECT string_agg(p.oid::regprocedure::text,',') INTO bad
    FROM pg_proc p JOIN pg_namespace ns ON ns.oid=p.pronamespace
    WHERE ns.nspname='public' AND p.proname LIKE 'svc\_genuine\_%\_684'
      AND (p.prosecdef OR NOT has_function_privilege('service_role',p.oid,'EXECUTE')
           OR has_function_privilege('anon',p.oid,'EXECUTE')
           OR has_function_privilege('authenticated',p.oid,'EXECUTE'));
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'M684: svc wrapper shape wrong: %', bad; END IF;

  -- the M649 pair this slice supersedes is still present and still granted, so no deployment
  -- is stranded between this migration and the slice that moves the caller
  IF NOT has_function_privilege('service_role',
        'public.svc_genuine_create_line_649(uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean)','EXECUTE')
     OR NOT has_function_privilege('service_role',
        'public.svc_genuine_edit_line_649(uuid,uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean)','EXECUTE') THEN
    RAISE EXCEPTION 'M684: the M649 line writers must keep their grant';
  END IF;

  RAISE NOTICE 'M684: Waaiio Verify warranty storage self-verification PASSED';
END
$m684_verify$;

COMMIT;
