-- #1383 Verify PR6, first inert database migration.
-- Worker, quota, generation cutoff and historical export authority. No app
-- mutation grants or public RPCs; M642 installs dual-domain check separately.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE public.businesses IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.genuine_product_lines, public.genuine_upload_batches,
  public.genuine_item_codes IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE storage.objects,storage.buckets IN SHARE ROW EXCLUSIVE MODE;

DO $m641_preflight$
BEGIN
  IF EXISTS(SELECT 1 FROM public.genuine_product_lines)
     OR EXISTS(SELECT 1 FROM public.genuine_upload_batches)
     OR EXISTS(SELECT 1 FROM public.genuine_item_codes)
     OR EXISTS(SELECT 1 FROM public.genuine_check_events) THEN
    RAISE EXCEPTION 'M641 requires separate review of existing Verify inventory';
  END IF;
  IF to_regclass('public.genuine_batch_jobs') IS NULL AND EXISTS(SELECT 1 FROM storage.buckets WHERE id IN ('genuine-imports','genuine-exports')) THEN
    RAISE EXCEPTION 'M641 requires separate review of an existing Verify bucket';
  END IF;
  IF EXISTS(SELECT 1 FROM storage.objects WHERE bucket_id IN ('genuine-imports','genuine-exports')) THEN
    RAISE EXCEPTION 'M641 requires separate review of existing Verify storage objects';
  END IF;
END $m641_preflight$;

ALTER TABLE public.genuine_product_lines
  ADD COLUMN IF NOT EXISTS best_before_precision text,
  ADD COLUMN IF NOT EXISTS admission_generation bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS contract_admitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS contract_admitted_by uuid;
ALTER TABLE public.genuine_product_lines DROP CONSTRAINT IF EXISTS genuine_line_authority_641;
ALTER TABLE public.genuine_product_lines ADD CONSTRAINT genuine_line_authority_641 CHECK (
  admission_generation>=0 AND ((contract_admitted_at IS NULL)=(contract_admitted_by IS NULL))
  AND (best_before_precision IS NULL OR best_before_precision IN ('day','month'))
  AND (best_before_precision IS NULL OR best_before IS NOT NULL)
  AND (contract_admitted_at IS NULL OR ((best_before IS NULL)=(best_before_precision IS NULL)))
  AND (best_before_precision IS DISTINCT FROM 'month'
       OR (isfinite(best_before) AND best_before=(date_trunc('month',best_before::timestamp)+interval '1 month - 1 day')::date))
  AND (best_before IS NULL OR isfinite(best_before)) AND (made_on IS NULL OR isfinite(made_on))
);
ALTER TABLE public.genuine_upload_batches
  ADD COLUMN IF NOT EXISTS admitted_generation bigint,
  ADD COLUMN IF NOT EXISTS completion_sequence bigint;
ALTER TABLE public.genuine_upload_batches DROP CONSTRAINT IF EXISTS genuine_batch_generation_641;
ALTER TABLE public.genuine_upload_batches ADD CONSTRAINT genuine_batch_generation_641 CHECK(
  (admitted_generation IS NULL OR admitted_generation>=0)
  AND (completion_sequence IS NULL OR (completion_sequence>0 AND admitted_generation IS NOT NULL AND status='completed'))
  AND (admitted_generation IS NULL OR ((status='completed')=(completion_sequence IS NOT NULL)))
);
CREATE UNIQUE INDEX IF NOT EXISTS genuine_batch_completion_641 ON public.genuine_upload_batches(business_id,completion_sequence)
  WHERE completion_sequence IS NOT NULL;
CREATE INDEX IF NOT EXISTS genuine_batch_generation_lookup_641 ON public.genuine_upload_batches(business_id,product_line_id,admitted_generation,completion_sequence);
CREATE INDEX IF NOT EXISTS genuine_item_line_keyset_641 ON public.genuine_item_codes(business_id,product_line_id,id);

CREATE TABLE IF NOT EXISTS public.genuine_brand_capacity (
  business_id uuid PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  committed_rows bigint NOT NULL DEFAULT 0 CHECK (committed_rows>=0),
  reserved_rows bigint NOT NULL DEFAULT 0 CHECK (reserved_rows>=0),
  completion_highwater bigint NOT NULL DEFAULT 0 CHECK (completion_highwater>=0),
  owner_revision bigint NOT NULL DEFAULT 0 CHECK (owner_revision>=0),
  CHECK (committed_rows+reserved_rows<=50000000)
);

CREATE TABLE IF NOT EXISTS public.genuine_batch_jobs (
  batch_id uuid PRIMARY KEY,
  business_id uuid NOT NULL,
  product_line_id uuid NOT NULL,
  request_id uuid NOT NULL,
  admitted_by uuid NOT NULL,
  grant_id uuid NOT NULL,
  phase text NOT NULL CHECK (phase IN ('awaiting_upload','validating','inserting','completed_cleanup','failed_cleanup','completed','failed')),
  reserved_rows integer NOT NULL CHECK (reserved_rows BETWEEN 1 AND 5000000),
  validation_cursor integer NOT NULL DEFAULT 0 CHECK (validation_cursor BETWEEN 0 AND 5000000),
  insertion_cursor integer NOT NULL DEFAULT 0 CHECK (insertion_cursor BETWEEN 0 AND 5000000),
  validation_byte bigint NOT NULL DEFAULT 0 CHECK (validation_byte>=0),
  insertion_byte bigint NOT NULL DEFAULT 0 CHECK (insertion_byte>=0),
  object_bytes bigint CHECK (object_bytes>0),
  object_digest text CHECK (object_digest ~ '^[0-9a-f]{64}$'),
  object_deleted_at timestamptz,
  lease_token uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline timestamptz NOT NULL,
  capacity_released_at timestamptz,
  FOREIGN KEY(business_id,product_line_id,batch_id) REFERENCES public.genuine_upload_batches(business_id,product_line_id,id) ON DELETE CASCADE,
  UNIQUE(business_id,request_id),
  UNIQUE(business_id,batch_id),
  CHECK ((object_bytes IS NULL)=(object_digest IS NULL)),
  CHECK ((lease_token IS NULL)=(lease_until IS NULL)),
  CHECK (insertion_cursor<=reserved_rows AND validation_cursor<=reserved_rows),
  CHECK (object_bytes IS NULL OR (validation_byte<=object_bytes AND insertion_byte<=object_bytes)),
  CHECK ((phase IN ('completed_cleanup','completed','failed'))=(capacity_released_at IS NOT NULL))
);
-- One leased mutation job per brand, including an expired lease that must be
-- reclaimed on that exact job before another brand-local job may run.
CREATE UNIQUE INDEX IF NOT EXISTS genuine_batch_one_lease_641 ON public.genuine_batch_jobs(business_id) WHERE lease_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS genuine_batch_jobs_ready_641 ON public.genuine_batch_jobs(phase,created_at,batch_id);

CREATE TABLE IF NOT EXISTS public.genuine_validation_rows (
  business_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  row_number integer NOT NULL CHECK (row_number BETWEEN 1 AND 5000000),
  item_hash text NOT NULL CHECK (item_hash ~ '^[0-9a-f]{64}$'),
  promo_hash text NOT NULL CHECK (promo_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY(batch_id,row_number),
  UNIQUE(batch_id,item_hash),
  CONSTRAINT genuine_validation_distinct_hashes_641 CHECK(item_hash<>promo_hash),
  FOREIGN KEY(business_id,batch_id) REFERENCES public.genuine_batch_jobs(business_id,batch_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.genuine_void_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  product_line_id uuid NOT NULL,
  batch_id uuid,
  cutoff_generation bigint,
  actor_id uuid NOT NULL,
  cursor_id uuid,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','completed')),
  lease_token uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  FOREIGN KEY(business_id,product_line_id) REFERENCES public.genuine_product_lines(business_id,id) ON DELETE CASCADE,
  FOREIGN KEY(business_id,product_line_id,batch_id) REFERENCES public.genuine_upload_batches(business_id,product_line_id,id) ON DELETE CASCADE,
  CHECK ((batch_id IS NULL)<>(cutoff_generation IS NULL)),
  CHECK (cutoff_generation IS NULL OR cutoff_generation>=0),
  CHECK ((lease_token IS NULL)=(lease_until IS NULL)),
  CHECK ((state='completed')=(completed_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS public.genuine_export_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  product_line_id uuid NOT NULL,
  batch_id uuid,
  request_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  owner_revision bigint NOT NULL CHECK (owner_revision>=0),
  completion_highwater bigint NOT NULL CHECK (completion_highwater>0),
  expected_rows bigint NOT NULL CHECK (expected_rows BETWEEN 1 AND 50000000),
  exported_rows bigint NOT NULL DEFAULT 0,
  cursor_id uuid,
  part_count integer NOT NULL DEFAULT 0 CHECK (part_count>=0),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','complete','failed','cleaned')),
  lease_token uuid,
  lease_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  artifact_digest text CHECK (artifact_digest ~ '^[0-9a-f]{64}$'),
  artifact_bytes bigint CHECK (artifact_bytes>0),
  artifact_deleted_at timestamptz,
  FOREIGN KEY(business_id,product_line_id) REFERENCES public.genuine_product_lines(business_id,id) ON DELETE CASCADE,
  FOREIGN KEY(business_id,product_line_id,batch_id) REFERENCES public.genuine_upload_batches(business_id,product_line_id,id) ON DELETE CASCADE,
  UNIQUE(business_id,request_id),
  UNIQUE(business_id,id),
  CHECK (exported_rows BETWEEN 0 AND expected_rows),
  CHECK ((lease_token IS NULL)=(lease_until IS NULL)),
  CHECK ((artifact_digest IS NULL)=(artifact_bytes IS NULL)),
  CHECK (state<>'complete' OR (artifact_digest IS NOT NULL AND exported_rows=expected_rows))
);
CREATE TABLE IF NOT EXISTS public.genuine_export_parts (
  business_id uuid NOT NULL,
  export_id uuid NOT NULL,
  part_number integer NOT NULL CHECK (part_number>0),
  end_cursor uuid NOT NULL,
  row_count integer NOT NULL CHECK (row_count BETWEEN 1 AND 1000),
  object_digest text NOT NULL CHECK (object_digest ~ '^[0-9a-f]{64}$'),
  object_bytes bigint NOT NULL CHECK (object_bytes>0),
  deleted_at timestamptz,
  PRIMARY KEY(export_id,part_number),
  FOREIGN KEY(business_id,export_id) REFERENCES public.genuine_export_jobs(business_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS public.genuine_export_link_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  export_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  row_count bigint NOT NULL CHECK (row_count>0),
  issued_at timestamptz NOT NULL,
  link_expires_at timestamptz NOT NULL,
  CHECK (link_expires_at>issued_at AND link_expires_at<=issued_at+interval '1 hour'),
  FOREIGN KEY(business_id,export_id) REFERENCES public.genuine_export_jobs(business_id,id) ON DELETE CASCADE
);
DO $m641_acl$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['genuine_brand_capacity','genuine_batch_jobs','genuine_validation_rows','genuine_void_jobs',
      'genuine_export_jobs','genuine_export_parts','genuine_export_link_audit'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC,anon,authenticated,service_role',t);
  END LOOP;
END $m641_acl$;

INSERT INTO storage.buckets(id,name,public) VALUES ('genuine-imports','genuine-imports',false),('genuine-exports','genuine-exports',false)
  ON CONFLICT(id) DO NOTHING;
DROP POLICY IF EXISTS "Service manages genuine job objects" ON storage.objects;
CREATE POLICY "Service manages genuine job objects" ON storage.objects FOR ALL TO service_role
  USING (bucket_id IN ('genuine-imports','genuine-exports')) WITH CHECK (bucket_id IN ('genuine-imports','genuine-exports'));
DROP POLICY IF EXISTS "Browser denies genuine job objects" ON storage.objects;
CREATE POLICY "Browser denies genuine job objects" ON storage.objects AS RESTRICTIVE FOR ALL TO anon,authenticated
  USING (bucket_id IS NULL OR bucket_id NOT IN ('genuine-imports','genuine-exports'))
  WITH CHECK (bucket_id IS NULL OR bucket_id NOT IN ('genuine-imports','genuine-exports'));
-- Artifact/file-size certification is a separate provider acceptance gate.
-- This migration does not claim that the actual Storage account supports it.

CREATE OR REPLACE FUNCTION private.genuine_rc_641()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'Verify job authority requires READ COMMITTED' USING ERRCODE='25001';
  END IF;
END; $$;

-- Match M300/M301 and M637 by locking the brand row first. Managed code writes
-- remain owner-only until the dual-domain check and compatible app are accepted.
CREATE OR REPLACE FUNCTION private.genuine_lock_brand_641(p_business_id uuid)
RETURNS public.businesses LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT * INTO b FROM public.businesses WHERE id=p_business_id FOR UPDATE;
  RETURN b;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_actor_641(p_business_id uuid,p_actor uuid,p_allow_manager boolean)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS(SELECT 1 FROM public.businesses b WHERE b.id=p_business_id AND b.status='active'
    AND (b.owner_id=p_actor OR EXISTS(SELECT 1 FROM public.business_members m WHERE m.business_id=b.id
      AND m.user_id=p_actor AND m.status='active' AND (m.role='admin' OR (p_allow_manager AND m.role='manager')))));
$$;

CREATE OR REPLACE FUNCTION private.genuine_grant_641(p_business_id uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT co.id FROM public.capability_overrides co
    JOIN public.business_capabilities bc ON bc.business_id=co.business_id AND bc.capability=co.capability
    JOIN public.businesses b ON b.id=co.business_id
    WHERE co.business_id=p_business_id AND co.capability='genuine_check' AND bc.is_enabled
      AND b.status='active' AND NULLIF(btrim(co.reason),'') IS NOT NULL;
$$;

-- Existing managed inventory never regains an old export authorization after
-- an ownership transfer, even if the original owner later returns. The UPDATE
-- of businesses already holds the same brand lock used by export authority.
-- Do not create capacity rows or otherwise affect businesses with no managed
-- inventory.
CREATE OR REPLACE FUNCTION private.genuine_export_owner_revision_641()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  UPDATE public.genuine_brand_capacity SET owner_revision=owner_revision+1 WHERE business_id=NEW.id;
  RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS genuine_export_owner_revision_641 ON public.businesses;
CREATE TRIGGER genuine_export_owner_revision_641 AFTER UPDATE OF owner_id ON public.businesses
  FOR EACH ROW WHEN (OLD.owner_id IS DISTINCT FROM NEW.owner_id)
  EXECUTE FUNCTION private.genuine_export_owner_revision_641();

-- Existing M627 legacy grants remain unchanged at this boundary. Protect only
-- newly managed rows/columns from direct app-role writes; the private owner
-- authority can update them. Business deletion still cascades through all
-- tenant-owned inventory and jobs as M627 intended.
CREATE OR REPLACE FUNCTION private.genuine_managed_rows_guard_641()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE managed boolean:=false; biz uuid;
BEGIN
  IF current_user NOT IN ('anon','authenticated','service_role') THEN
    IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
  END IF;
  IF TG_OP<>'DELETE' THEN biz:=NEW.business_id; ELSE biz:=OLD.business_id; END IF;
  IF TG_OP='DELETE' AND NOT EXISTS(SELECT 1 FROM public.businesses WHERE id=biz) THEN RETURN OLD; END IF;
  IF TG_TABLE_NAME='genuine_product_lines' THEN
    IF TG_OP<>'INSERT' THEN managed:=OLD.contract_admitted_at IS NOT NULL OR OLD.admission_generation<>0; END IF;
    IF TG_OP<>'DELETE' THEN managed:=managed OR NEW.contract_admitted_at IS NOT NULL OR NEW.admission_generation<>0; END IF;
  ELSIF TG_TABLE_NAME='genuine_upload_batches' THEN
    IF TG_OP<>'INSERT' THEN
      managed:=OLD.admitted_generation IS NOT NULL OR OLD.completion_sequence IS NOT NULL
       OR EXISTS(SELECT 1 FROM public.genuine_product_lines WHERE id=OLD.product_line_id AND contract_admitted_at IS NOT NULL);
    END IF;
    IF TG_OP<>'DELETE' THEN
      managed:=managed OR NEW.admitted_generation IS NOT NULL OR NEW.completion_sequence IS NOT NULL
       OR EXISTS(SELECT 1 FROM public.genuine_product_lines WHERE id=NEW.product_line_id AND contract_admitted_at IS NOT NULL);
    END IF;
  ELSE
    IF TG_OP<>'INSERT' THEN managed:=EXISTS(SELECT 1 FROM public.genuine_upload_batches WHERE id=OLD.batch_id AND admitted_generation IS NOT NULL); END IF;
    IF TG_OP<>'DELETE' THEN managed:=managed OR EXISTS(SELECT 1 FROM public.genuine_upload_batches WHERE id=NEW.batch_id AND admitted_generation IS NOT NULL); END IF;
  END IF;
  IF managed THEN RAISE EXCEPTION 'managed Verify inventory requires private authority' USING ERRCODE='42501'; END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS genuine_managed_line_641 ON public.genuine_product_lines;
CREATE TRIGGER genuine_managed_line_641 BEFORE INSERT OR UPDATE OR DELETE ON public.genuine_product_lines
  FOR EACH ROW EXECUTE FUNCTION private.genuine_managed_rows_guard_641();
DROP TRIGGER IF EXISTS genuine_managed_batch_641 ON public.genuine_upload_batches;
CREATE TRIGGER genuine_managed_batch_641 BEFORE INSERT OR UPDATE OR DELETE ON public.genuine_upload_batches
  FOR EACH ROW EXECUTE FUNCTION private.genuine_managed_rows_guard_641();
DROP TRIGGER IF EXISTS genuine_managed_item_641 ON public.genuine_item_codes;
CREATE TRIGGER genuine_managed_item_641 BEFORE INSERT OR UPDATE OR DELETE ON public.genuine_item_codes
  FOR EACH ROW EXECUTE FUNCTION private.genuine_managed_rows_guard_641();

CREATE OR REPLACE FUNCTION private.genuine_create_line_641(p_business_id uuid,p_actor uuid,p_name text,p_batch text,
  p_made_on date,p_made_at text,p_best_before date,p_precision text,p_note text,p_placement text,p_threshold integer,p_age boolean)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; v_id uuid;
BEGIN
  b:=private.genuine_lock_brand_641(p_business_id);
  IF b.id IS NULL OR NOT private.genuine_actor_641(p_business_id,p_actor,true) OR private.genuine_grant_641(p_business_id) IS NULL
     OR p_placement IS NULL OR p_placement NOT IN ('hidden','visible') OR p_age IS NULL THEN RETURN NULL; END IF;
  INSERT INTO public.genuine_product_lines(business_id,product_name,batch_label,made_on,made_at,best_before,best_before_precision,note,
      code_placement,flag_threshold,age_check,contract_admitted_at,contract_admitted_by)
    VALUES(p_business_id,p_name,p_batch,p_made_on,p_made_at,p_best_before,p_precision,p_note,p_placement,
      COALESCE(p_threshold,CASE p_placement WHEN 'hidden' THEN 2 ELSE 3 END),p_age,clock_timestamp(),p_actor)
    RETURNING id INTO v_id;
  RETURN v_id;
END; $$;

-- Existing authorized product-line edits follow manage_existing semantics;
-- preserve the existing threshold if no explicit replacement is provided.
CREATE OR REPLACE FUNCTION private.genuine_edit_line_641(p_business_id uuid,p_line_id uuid,p_actor uuid,p_name text,p_batch text,
  p_made_on date,p_made_at text,p_best_before date,p_precision text,p_note text,p_placement text,p_threshold integer,p_age boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; l public.genuine_product_lines%ROWTYPE;
BEGIN
  b:=private.genuine_lock_brand_641(p_business_id);
  IF b.id IS NULL OR NOT private.genuine_actor_641(p_business_id,p_actor,true)
     OR p_placement IS NULL OR p_placement NOT IN ('hidden','visible') OR p_age IS NULL THEN RETURN false; END IF;
  SELECT * INTO l FROM public.genuine_product_lines WHERE id=p_line_id AND business_id=p_business_id FOR UPDATE;
  IF NOT FOUND OR l.contract_admitted_at IS NULL OR l.status<>'active' THEN RETURN false; END IF;
  UPDATE public.genuine_product_lines SET product_name=p_name,batch_label=p_batch,made_on=p_made_on,made_at=p_made_at,
    best_before=p_best_before,best_before_precision=p_precision,note=p_note,code_placement=p_placement,
    flag_threshold=COALESCE(p_threshold,l.flag_threshold),age_check=p_age WHERE id=p_line_id;
  RETURN FOUND;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_admit_batch_641(p_business_id uuid,p_line_id uuid,p_actor uuid,p_request_id uuid,
  p_source text,p_reserved_rows integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; l public.genuine_product_lines%ROWTYPE;
  j public.genuine_batch_jobs%ROWTYPE; v_grant uuid; v_batch uuid; v_file text;
BEGIN
  b:=private.genuine_lock_brand_641(p_business_id);
  IF b.id IS NULL OR NOT private.genuine_actor_641(p_business_id,p_actor,false) THEN RETURN jsonb_build_object('error','not_authorized'); END IF;
  v_grant:=private.genuine_grant_641(p_business_id);
  IF v_grant IS NULL OR p_source IS NULL OR p_source NOT IN ('generated','uploaded')
     OR p_request_id IS NULL OR p_reserved_rows IS NULL OR p_reserved_rows NOT BETWEEN 1 AND 5000000 THEN
    RETURN jsonb_build_object('error','admission_refused');
  END IF;
  SELECT * INTO l FROM public.genuine_product_lines WHERE business_id=p_business_id AND id=p_line_id FOR UPDATE;
  IF NOT FOUND OR l.contract_admitted_at IS NULL OR l.status<>'active' THEN RETURN jsonb_build_object('error','line_unavailable'); END IF;
  SELECT * INTO j FROM public.genuine_batch_jobs WHERE business_id=p_business_id AND request_id=p_request_id;
  IF FOUND THEN
    IF j.product_line_id<>p_line_id OR j.admitted_by<>p_actor OR j.reserved_rows<>p_reserved_rows
       OR NOT EXISTS(SELECT 1 FROM public.genuine_upload_batches WHERE id=j.batch_id AND source=p_source) THEN
      RETURN jsonb_build_object('error','request_conflict');
    END IF;
    RETURN jsonb_build_object('batch_id',j.batch_id,'replay',true);
  END IF;
  INSERT INTO public.genuine_brand_capacity(business_id) VALUES(p_business_id) ON CONFLICT DO NOTHING;
  UPDATE public.genuine_brand_capacity SET reserved_rows=reserved_rows+p_reserved_rows WHERE business_id=p_business_id
    AND committed_rows+reserved_rows+p_reserved_rows<=50000000;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','brand_capacity'); END IF;
  INSERT INTO public.genuine_upload_batches(business_id,product_line_id,source,status,total_rows,admitted_generation)
    VALUES(p_business_id,p_line_id,p_source,CASE WHEN p_source='generated' THEN 'inserting' ELSE 'pending' END,
      p_reserved_rows,l.admission_generation) RETURNING id INTO v_batch;
  IF p_source='uploaded' THEN
    v_file:=p_business_id::text||'/'||v_batch::text||'/source.csv';
    UPDATE public.genuine_upload_batches SET file_path=v_file WHERE id=v_batch;
  END IF;
  INSERT INTO public.genuine_batch_jobs(batch_id,business_id,product_line_id,request_id,admitted_by,grant_id,phase,reserved_rows,deadline)
    VALUES(v_batch,p_business_id,p_line_id,p_request_id,p_actor,v_grant,
      CASE WHEN p_source='generated' THEN 'inserting' ELSE 'awaiting_upload' END,p_reserved_rows,clock_timestamp()+interval '7 days');
  RETURN jsonb_build_object('batch_id',v_batch,'file_path',v_file,'replay',false);
END; $$;

-- Discover only, then lock in brand -> line -> batch -> job order, and re-read.
CREATE OR REPLACE FUNCTION private.genuine_lock_batch_641(p_batch_id uuid)
RETURNS public.genuine_batch_jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; b public.businesses%ROWTYPE;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT * INTO j FROM public.genuine_batch_jobs WHERE batch_id=p_batch_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  b:=private.genuine_lock_brand_641(j.business_id);
  IF b.id IS NULL THEN RETURN NULL; END IF;
  PERFORM id FROM public.genuine_product_lines WHERE id=j.product_line_id AND business_id=j.business_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM id FROM public.genuine_upload_batches WHERE id=j.batch_id AND business_id=j.business_id AND product_line_id=j.product_line_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO j FROM public.genuine_batch_jobs WHERE batch_id=p_batch_id FOR UPDATE;
  RETURN j;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_job_current_641(j public.genuine_batch_jobs,p_token uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT j.batch_id IS NOT NULL AND j.lease_token=p_token AND j.lease_until>clock_timestamp();
$$;
CREATE OR REPLACE FUNCTION private.genuine_job_publishable_641(j public.genuine_batch_jobs)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT j.batch_id IS NOT NULL AND j.deadline>clock_timestamp()
    AND private.genuine_grant_641(j.business_id)=j.grant_id
    AND private.genuine_actor_641(j.business_id,j.admitted_by,false)
    AND EXISTS(SELECT 1 FROM public.genuine_upload_batches b JOIN public.genuine_product_lines l
      ON l.id=b.product_line_id AND l.business_id=b.business_id
      WHERE b.id=j.batch_id AND b.business_id=j.business_id AND l.status='active'
        AND b.admitted_generation=l.admission_generation AND b.status IN ('pending','validating','inserting'));
$$;

CREATE OR REPLACE FUNCTION private.genuine_finalize_upload_641(p_business_id uuid,p_batch_id uuid,p_actor uuid,p_bytes bigint,p_digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF j.batch_id IS NULL OR j.business_id IS DISTINCT FROM p_business_id OR j.admitted_by IS DISTINCT FROM p_actor
     OR NOT COALESCE(private.genuine_job_publishable_641(j),false) OR p_bytes IS NULL OR p_bytes<=0
     OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' THEN RETURN false; END IF;
  IF j.object_digest IS NOT NULL THEN RETURN j.object_digest=p_digest AND j.object_bytes=p_bytes; END IF;
  IF j.phase<>'awaiting_upload' THEN RETURN false; END IF;
  UPDATE public.genuine_batch_jobs SET object_bytes=p_bytes,object_digest=p_digest,phase='validating' WHERE batch_id=p_batch_id;
  UPDATE public.genuine_upload_batches SET status='validating' WHERE id=p_batch_id;
  RETURN true;
END; $$;

-- Job-only claim transaction: never acquire domain locks while holding a job
-- lock. A unique lease per brand resolves competing claims without ambiguity.
CREATE OR REPLACE FUNCTION private.genuine_claim_batch_641()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, extensions AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT x.* INTO j FROM public.genuine_batch_jobs x
    WHERE (x.phase IN ('validating','inserting','completed_cleanup','failed_cleanup')
       OR (x.phase='awaiting_upload' AND x.deadline<=clock_timestamp()))
      AND (x.lease_token IS NULL OR x.lease_until<=clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM public.genuine_batch_jobs y WHERE y.business_id=x.business_id AND y.batch_id<>x.batch_id AND y.lease_token IS NOT NULL)
    ORDER BY x.created_at,x.batch_id FOR UPDATE OF x SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  BEGIN
    UPDATE public.genuine_batch_jobs SET lease_token=pg_catalog.gen_random_uuid(),lease_until=clock_timestamp()+interval '2 minutes'
      WHERE batch_id=j.batch_id RETURNING * INTO j;
  EXCEPTION WHEN unique_violation THEN RETURN NULL;
  END;
  RETURN to_jsonb(j);
END; $$;

-- Scratch rows contain only two keyed hashes and their row ordinal. The worker
-- parses the immutable upload twice, in bounded chunks, outside transactions.
CREATE OR REPLACE FUNCTION private.genuine_validate_chunk_641(p_batch_id uuid,p_token uuid,p_expected_cursor integer,
  p_expected_byte bigint,p_next_byte bigint,p_rows jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; n integer;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR NOT COALESCE(private.genuine_job_publishable_641(j),false)
     OR j.phase<>'validating' OR j.validation_cursor IS DISTINCT FROM p_expected_cursor OR j.validation_byte IS DISTINCT FROM p_expected_byte
     OR p_next_byte IS NULL OR p_next_byte<=p_expected_byte OR p_next_byte>j.object_bytes
     OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  n:=jsonb_array_length(p_rows);
  IF n>1000 OR p_expected_cursor+n>j.reserved_rows THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_rows) WITH ORDINALITY x(v,i)
    WHERE jsonb_typeof(v) IS DISTINCT FROM 'object' OR NOT (v ?& ARRAY['row_number','item_hash','promo_hash'])
      OR (v-'row_number'-'item_hash'-'promo_hash')<>'{}'::jsonb
      OR jsonb_typeof(v->'row_number') IS DISTINCT FROM 'number'
      OR (v->>'row_number')::numeric<>p_expected_cursor+i
      OR COALESCE(v->>'item_hash','') !~ '^[0-9a-f]{64}$' OR COALESCE(v->>'promo_hash','') !~ '^[0-9a-f]{64}$') THEN
    RETURN false;
  END IF;
  INSERT INTO public.genuine_validation_rows(business_id,batch_id,row_number,item_hash,promo_hash)
    SELECT j.business_id,p_batch_id,(v->>'row_number')::integer,v->>'item_hash',v->>'promo_hash' FROM jsonb_array_elements(p_rows) v;
  UPDATE public.genuine_batch_jobs SET validation_cursor=validation_cursor+n,validation_byte=p_next_byte WHERE batch_id=p_batch_id;
  RETURN true;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_finish_validation_641(p_batch_id uuid,p_token uuid,p_digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR NOT COALESCE(private.genuine_job_publishable_641(j),false)
     OR j.phase<>'validating' OR j.object_digest IS DISTINCT FROM p_digest OR j.object_bytes IS DISTINCT FROM j.validation_byte
     OR j.validation_cursor<1 THEN RETURN false; END IF;
  -- Validate the complete first pass before any item is inserted.
  IF EXISTS(SELECT 1 FROM public.genuine_validation_rows s JOIN public.genuine_item_codes c
     ON c.business_id=s.business_id AND c.normalized_code_hash=s.item_hash WHERE s.batch_id=p_batch_id)
     OR EXISTS(SELECT 1 FROM public.genuine_validation_rows s JOIN public.promo_campaign_codes c
       ON c.business_id=s.business_id AND c.normalized_code_hash=s.promo_hash JOIN public.promo_campaigns p ON p.id=c.campaign_id AND p.business_id=c.business_id
       WHERE s.batch_id=p_batch_id AND p.status IN ('active','scheduled') AND c.status IN ('unused','claimed')) THEN RETURN false; END IF;
  UPDATE public.genuine_upload_batches SET total_rows=j.validation_cursor,status='inserting' WHERE id=p_batch_id;
  UPDATE public.genuine_batch_jobs SET phase='inserting' WHERE batch_id=p_batch_id;
  RETURN true;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_insert_chunk_641(p_batch_id uuid,p_token uuid,p_expected_cursor integer,
  p_expected_byte bigint,p_next_byte bigint,p_rows jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; b public.genuine_upload_batches%ROWTYPE; n integer;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR NOT COALESCE(private.genuine_job_publishable_641(j),false)
     OR j.phase<>'inserting' OR j.insertion_cursor IS DISTINCT FROM p_expected_cursor OR j.insertion_byte IS DISTINCT FROM p_expected_byte
     OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  SELECT * INTO b FROM public.genuine_upload_batches WHERE id=p_batch_id;
  n:=jsonb_array_length(p_rows);
  IF n>1000 OR p_expected_cursor+n>b.total_rows THEN RETURN false; END IF;
  IF b.source='uploaded' THEN
    IF p_next_byte IS NULL OR p_next_byte<=p_expected_byte OR p_next_byte>j.object_bytes THEN RETURN false; END IF;
  ELSIF n=0 OR p_expected_byte<>0 OR p_next_byte IS DISTINCT FROM 0 THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_rows) WITH ORDINALITY x(v,i)
    WHERE jsonb_typeof(v) IS DISTINCT FROM 'object' OR NOT (v ?& ARRAY['row_number','item_hash','promo_hash','encrypted_code','display_suffix'])
      OR (v-'row_number'-'item_hash'-'promo_hash'-'encrypted_code'-'display_suffix')<>'{}'::jsonb
      OR jsonb_typeof(v->'row_number') IS DISTINCT FROM 'number' OR (v->>'row_number')::numeric<>p_expected_cursor+i
      OR COALESCE(v->>'item_hash','') !~ '^[0-9a-f]{64}$' OR COALESCE(v->>'promo_hash','') !~ '^[0-9a-f]{64}$'
      OR jsonb_typeof(v->'encrypted_code') IS DISTINCT FROM 'string' OR length(v->>'encrypted_code') NOT BETWEEN 1 AND 512
      OR COALESCE(v->>'display_suffix','') !~ '^[A-Z0-9]{4}$') THEN RETURN false; END IF;
  IF b.source='uploaded' THEN
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_rows) v WHERE NOT EXISTS(SELECT 1 FROM public.genuine_validation_rows s
       WHERE s.batch_id=p_batch_id AND s.row_number=(v->>'row_number')::integer AND s.item_hash=v->>'item_hash' AND s.promo_hash=v->>'promo_hash')) THEN RETURN false; END IF;
  ELSE
    -- Generated candidates colliding with currently live promo hashes may be
    -- rerolled before any insertion or cursor advancement. Final publication
    -- still checks the complete live snapshot, including later promo changes.
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_rows) v JOIN public.promo_campaign_codes c
      ON c.business_id=j.business_id AND c.normalized_code_hash=v->>'promo_hash'
      JOIN public.promo_campaigns p ON p.id=c.campaign_id AND p.business_id=c.business_id
      WHERE p.status IN ('active','scheduled') AND c.status IN ('unused','claimed')) THEN RETURN false; END IF;
    INSERT INTO public.genuine_validation_rows(business_id,batch_id,row_number,item_hash,promo_hash)
      SELECT j.business_id,p_batch_id,(v->>'row_number')::integer,v->>'item_hash',v->>'promo_hash' FROM jsonb_array_elements(p_rows) v;
  END IF;
  INSERT INTO public.genuine_item_codes(business_id,product_line_id,batch_id,normalized_code_hash,encrypted_code,display_suffix)
    SELECT j.business_id,j.product_line_id,p_batch_id,v->>'item_hash',v->>'encrypted_code',v->>'display_suffix' FROM jsonb_array_elements(p_rows) v;
  UPDATE public.genuine_batch_jobs SET insertion_cursor=insertion_cursor+n,insertion_byte=p_next_byte WHERE batch_id=p_batch_id;
  UPDATE public.genuine_upload_batches SET inserted_rows=inserted_rows+n,cursor_row=cursor_row+n WHERE id=p_batch_id;
  RETURN true;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_complete_batch_641(p_batch_id uuid,p_token uuid,p_digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; b public.genuine_upload_batches%ROWTYPE; seq bigint;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR NOT COALESCE(private.genuine_job_publishable_641(j),false)
     OR j.phase<>'inserting' THEN RETURN false; END IF;
  SELECT * INTO b FROM public.genuine_upload_batches WHERE id=p_batch_id;
  IF j.insertion_cursor<>b.total_rows OR b.inserted_rows<>b.total_rows
     OR (b.source='uploaded' AND (j.object_digest IS DISTINCT FROM p_digest OR j.insertion_byte IS DISTINCT FROM j.object_bytes))
     OR (b.source='generated' AND p_digest IS NOT NULL) THEN RETURN false; END IF;
  -- Final live promo snapshot is the explicit admission linearization point.
  -- No promo import/writer change or cross-domain hash fallback.
  IF EXISTS(SELECT 1 FROM public.genuine_validation_rows s JOIN public.promo_campaign_codes c
      ON c.business_id=s.business_id AND c.normalized_code_hash=s.promo_hash JOIN public.promo_campaigns p
      ON p.id=c.campaign_id AND p.business_id=c.business_id
      WHERE s.batch_id=p_batch_id AND p.status IN ('active','scheduled') AND c.status IN ('unused','claimed')) THEN RETURN false; END IF;
  UPDATE public.genuine_brand_capacity SET reserved_rows=reserved_rows-j.reserved_rows,committed_rows=committed_rows+b.total_rows,
    completion_highwater=completion_highwater+1 WHERE business_id=j.business_id AND reserved_rows>=j.reserved_rows
    RETURNING completion_highwater INTO seq;
  IF NOT FOUND THEN RAISE EXCEPTION 'Verify reservation missing'; END IF;
  UPDATE public.genuine_upload_batches SET status='completed',completed_at=clock_timestamp(),completion_sequence=seq WHERE id=p_batch_id;
  UPDATE public.genuine_batch_jobs SET phase='completed_cleanup',capacity_released_at=clock_timestamp() WHERE batch_id=p_batch_id;
  RETURN true;
END; $$;

-- Failure first makes the batch uncheckable. Cleanup is separate resumable
-- work; no reservation returns until its invisible items and scratch are gone.
CREATE OR REPLACE FUNCTION private.genuine_fail_batch_641(p_batch_id uuid,p_token uuid,p_reason text,p_error_count integer,p_errors jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR j.phase NOT IN ('awaiting_upload','validating','inserting')
     OR p_reason IS NULL OR p_reason !~ '^[a-z_]{1,60}$' OR p_error_count IS NULL OR p_error_count<0 THEN RETURN false; END IF;
  IF p_errors IS NOT NULL AND (jsonb_typeof(p_errors) IS DISTINCT FROM 'array' OR p_error_count<jsonb_array_length(p_errors)) THEN RETURN false; END IF;
  UPDATE public.genuine_upload_batches SET status='failed',failure_reason=p_reason,error_count=p_error_count,error_rows=p_errors WHERE id=p_batch_id;
  UPDATE public.genuine_batch_jobs SET phase='failed_cleanup' WHERE batch_id=p_batch_id;
  RETURN true;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_cleanup_batch_641(p_batch_id uuid,p_token uuid,p_object_deleted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; b public.genuine_upload_batches%ROWTYPE; n integer;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR j.phase NOT IN ('completed_cleanup','failed_cleanup') THEN
    RETURN jsonb_build_object('error','stale_cleanup');
  END IF;
  SELECT * INTO b FROM public.genuine_upload_batches WHERE id=p_batch_id;
  IF j.phase='failed_cleanup' THEN
    DELETE FROM public.genuine_item_codes WHERE id IN (SELECT id FROM public.genuine_item_codes WHERE batch_id=p_batch_id ORDER BY id LIMIT 1000);
    GET DIAGNOSTICS n=ROW_COUNT;
    IF n>0 THEN
      UPDATE public.genuine_upload_batches SET inserted_rows=greatest(0,inserted_rows-n) WHERE id=p_batch_id;
      RETURN jsonb_build_object('done',false,'removed_items',n);
    END IF;
  END IF;
  DELETE FROM public.genuine_validation_rows WHERE batch_id=p_batch_id AND row_number IN
    (SELECT row_number FROM public.genuine_validation_rows WHERE batch_id=p_batch_id ORDER BY row_number LIMIT 1000);
  GET DIAGNOSTICS n=ROW_COUNT;
  IF n>0 THEN RETURN jsonb_build_object('done',false,'removed_scratch',n); END IF;
  IF b.source='uploaded' AND j.object_deleted_at IS NULL THEN
    IF p_object_deleted IS NOT TRUE THEN RETURN jsonb_build_object('done',false,'storage_cleanup_pending',true); END IF;
    UPDATE public.genuine_batch_jobs SET object_deleted_at=clock_timestamp() WHERE batch_id=p_batch_id;
  END IF;
  IF j.phase='failed_cleanup' THEN
    UPDATE public.genuine_brand_capacity SET reserved_rows=reserved_rows-j.reserved_rows
      WHERE business_id=j.business_id AND reserved_rows>=j.reserved_rows;
    IF NOT FOUND THEN RAISE EXCEPTION 'Verify cleanup reservation missing'; END IF;
    UPDATE public.genuine_batch_jobs SET phase='failed',capacity_released_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE batch_id=p_batch_id;
  ELSE
    UPDATE public.genuine_batch_jobs SET phase='completed',lease_token=NULL,lease_until=NULL WHERE batch_id=p_batch_id;
  END IF;
  RETURN jsonb_build_object('done',true);
END; $$;


-- A line-wide cutoff is O(1); completed prior generations are logically void
-- immediately in M642, and incomplete prior generations cannot publish.
CREATE OR REPLACE FUNCTION private.genuine_void_line_641(p_business_id uuid,p_line_id uuid,p_actor uuid,p_expected_generation bigint,p_archive boolean)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; l public.genuine_product_lines%ROWTYPE; v_job uuid;
BEGIN
  b:=private.genuine_lock_brand_641(p_business_id);
  IF b.id IS NULL OR NOT private.genuine_actor_641(p_business_id,p_actor,true) OR p_archive IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO l FROM public.genuine_product_lines WHERE id=p_line_id AND business_id=p_business_id FOR UPDATE;
  IF NOT FOUND OR l.contract_admitted_at IS NULL OR l.status<>'active' OR l.admission_generation IS DISTINCT FROM p_expected_generation THEN RETURN NULL; END IF;
  UPDATE public.genuine_product_lines SET admission_generation=admission_generation+1,
    status=CASE WHEN p_archive THEN 'archived' ELSE status END WHERE id=p_line_id;
  INSERT INTO public.genuine_void_jobs(business_id,product_line_id,cutoff_generation,actor_id)
    VALUES(p_business_id,p_line_id,l.admission_generation,p_actor) RETURNING id INTO v_job;
  RETURN v_job;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_void_batch_641(p_business_id uuid,p_line_id uuid,p_batch_id uuid,p_actor uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; x public.genuine_upload_batches%ROWTYPE; v_job uuid;
BEGIN
  b:=private.genuine_lock_brand_641(p_business_id);
  IF b.id IS NULL OR NOT private.genuine_actor_641(p_business_id,p_actor,true) THEN RETURN NULL; END IF;
  PERFORM id FROM public.genuine_product_lines WHERE id=p_line_id AND business_id=p_business_id AND contract_admitted_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO x FROM public.genuine_upload_batches WHERE id=p_batch_id AND product_line_id=p_line_id AND business_id=p_business_id FOR UPDATE;
  IF NOT FOUND OR x.status<>'completed' OR x.admitted_generation IS NULL THEN RETURN NULL; END IF;
  IF x.voided_at IS NOT NULL THEN
    SELECT id INTO v_job FROM public.genuine_void_jobs WHERE batch_id=p_batch_id ORDER BY created_at LIMIT 1;
    RETURN v_job;
  END IF;
  UPDATE public.genuine_upload_batches SET voided_at=clock_timestamp() WHERE id=p_batch_id;
  INSERT INTO public.genuine_void_jobs(business_id,product_line_id,batch_id,actor_id)
    VALUES(p_business_id,p_line_id,p_batch_id,p_actor) RETURNING id INTO v_job;
  RETURN v_job;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_void_item_641(p_business_id uuid,p_line_id uuid,p_batch_id uuid,p_item_id uuid,p_actor uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; c public.genuine_item_codes%ROWTYPE; v_now timestamptz;
BEGIN
  b:=private.genuine_lock_brand_641(p_business_id);
  IF b.id IS NULL OR NOT private.genuine_actor_641(p_business_id,p_actor,true) THEN RETURN false; END IF;
  PERFORM id FROM public.genuine_product_lines WHERE id=p_line_id AND business_id=p_business_id AND contract_admitted_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM id FROM public.genuine_upload_batches WHERE id=p_batch_id AND business_id=p_business_id AND product_line_id=p_line_id
    AND status='completed' AND admitted_generation IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO c FROM public.genuine_item_codes WHERE id=p_item_id AND business_id=p_business_id AND product_line_id=p_line_id AND batch_id=p_batch_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF c.status='void' THEN RETURN true; END IF;
  v_now:=clock_timestamp();
  IF c.state_changed_at IS NOT NULL AND c.state_changed_at>=v_now THEN RETURN false; END IF;
  UPDATE public.genuine_item_codes SET status='void',voided_at=v_now WHERE id=p_item_id;
  RETURN true;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_claim_void_641()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, extensions AS $$
DECLARE j public.genuine_void_jobs%ROWTYPE;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT * INTO j FROM public.genuine_void_jobs WHERE state='queued' AND (lease_token IS NULL OR lease_until<=clock_timestamp())
    ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.genuine_void_jobs SET lease_token=pg_catalog.gen_random_uuid(),lease_until=clock_timestamp()+interval '2 minutes'
    WHERE id=j.id RETURNING * INTO j;
  RETURN to_jsonb(j);
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_void_chunk_641(p_job_id uuid,p_token uuid,p_expected_cursor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_void_jobs%ROWTYPE; b public.businesses%ROWTYPE; n integer; v_last uuid; v_now timestamptz;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT * INTO j FROM public.genuine_void_jobs WHERE id=p_job_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','not_found'); END IF;
  b:=private.genuine_lock_brand_641(j.business_id);
  PERFORM id FROM public.genuine_product_lines WHERE id=j.product_line_id AND business_id=j.business_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','not_found'); END IF;
  SELECT * INTO j FROM public.genuine_void_jobs WHERE id=p_job_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','not_found'); END IF;
  IF j.batch_id IS NOT NULL THEN
    PERFORM id FROM public.genuine_upload_batches WHERE id=j.batch_id AND business_id=j.business_id FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','not_found'); END IF;
  ELSE
    -- Lock just the batches touched by this bounded line-wide page, in stable
    -- order. The brand and line locks keep the page membership fixed.
    PERFORM x.id FROM public.genuine_upload_batches x
    WHERE x.business_id=j.business_id AND x.id IN (
      SELECT q.batch_id FROM (
        SELECT c.batch_id FROM public.genuine_item_codes c JOIN public.genuine_upload_batches y
          ON y.id=c.batch_id AND y.business_id=c.business_id
        WHERE c.business_id=j.business_id AND c.product_line_id=j.product_line_id AND y.status='completed'
          AND c.status='active' AND y.admitted_generation<=j.cutoff_generation
          AND (j.cursor_id IS NULL OR c.id>j.cursor_id)
        ORDER BY c.id LIMIT 1000
      ) q
    ) ORDER BY x.id FOR UPDATE;
  END IF;
  SELECT * INTO j FROM public.genuine_void_jobs WHERE id=p_job_id FOR UPDATE;
  IF NOT FOUND OR j.state<>'queued' OR j.lease_token IS DISTINCT FROM p_token OR p_token IS NULL
    OR j.lease_until<=clock_timestamp() OR j.cursor_id IS DISTINCT FROM p_expected_cursor THEN RETURN jsonb_build_object('error','stale_worker'); END IF;
  v_now:=clock_timestamp();
  -- Brand/line held; completed batch membership is immutable. Any future stamp
  -- refuses the whole chunk, rather than regressing C6 or stamping in the future.
  WITH chosen AS (
    SELECT c.id,c.state_changed_at FROM public.genuine_item_codes c JOIN public.genuine_upload_batches x
      ON x.id=c.batch_id AND x.business_id=c.business_id
    WHERE c.business_id=j.business_id AND c.product_line_id=j.product_line_id AND x.status='completed'
      AND c.status='active' AND (j.cursor_id IS NULL OR c.id>j.cursor_id)
      AND ((j.batch_id IS NOT NULL AND x.id=j.batch_id) OR (j.cutoff_generation IS NOT NULL AND x.admitted_generation<=j.cutoff_generation))
    ORDER BY c.id LIMIT 1000 FOR UPDATE OF c
  ), changed AS (
    UPDATE public.genuine_item_codes c SET status='void',voided_at=v_now FROM chosen
      WHERE c.id=chosen.id AND NOT EXISTS(SELECT 1 FROM chosen WHERE state_changed_at>=v_now) RETURNING c.id
  )
  SELECT count(*)::int,(SELECT id FROM changed ORDER BY id DESC LIMIT 1) INTO n,v_last FROM changed;
  IF n=0 THEN
    IF EXISTS(SELECT 1 FROM public.genuine_item_codes c JOIN public.genuine_upload_batches x ON x.id=c.batch_id AND x.business_id=c.business_id
      WHERE c.business_id=j.business_id AND c.product_line_id=j.product_line_id AND x.status='completed' AND c.status='active'
        AND (j.cursor_id IS NULL OR c.id>j.cursor_id)
        AND ((j.batch_id IS NOT NULL AND x.id=j.batch_id) OR (j.cutoff_generation IS NOT NULL AND x.admitted_generation<=j.cutoff_generation))) THEN
      RETURN jsonb_build_object('error','stamp_not_ready');
    END IF;
    UPDATE public.genuine_void_jobs SET state='completed',completed_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE id=p_job_id;
    RETURN jsonb_build_object('done',true);
  END IF;
  UPDATE public.genuine_void_jobs SET cursor_id=v_last WHERE id=p_job_id;
  RETURN jsonb_build_object('done',false,'cursor',v_last,'changed',n);
END; $$;

-- Historical raw export requires actual current owner and completed inventory
-- with managed admission provenance; contract revocation, void and archive do
-- not erase this distinct authority. No normal read returns plaintext.
CREATE OR REPLACE FUNCTION private.genuine_request_export_641(p_business_id uuid,p_line_id uuid,p_batch_id uuid,p_actor uuid,p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; l public.genuine_product_lines%ROWTYPE; j public.genuine_export_jobs%ROWTYPE;
  v_seq bigint; v_owner_revision bigint; v_count bigint;
BEGIN
  b:=private.genuine_lock_brand_641(p_business_id);
  IF b.id IS NULL OR b.status<>'active' OR b.owner_id IS DISTINCT FROM p_actor OR p_actor IS NULL OR p_request_id IS NULL THEN
    RETURN jsonb_build_object('error','not_authorized');
  END IF;
  SELECT * INTO l FROM public.genuine_product_lines WHERE id=p_line_id AND business_id=p_business_id FOR UPDATE;
  IF NOT FOUND OR l.contract_admitted_at IS NULL THEN RETURN jsonb_build_object('error','line_unavailable'); END IF;
  IF p_batch_id IS NOT NULL THEN
    PERFORM id FROM public.genuine_upload_batches WHERE id=p_batch_id AND business_id=p_business_id AND product_line_id=p_line_id
      AND status='completed' AND completion_sequence IS NOT NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','batch_unavailable'); END IF;
  END IF;
  SELECT completion_highwater,owner_revision INTO v_seq,v_owner_revision FROM public.genuine_brand_capacity WHERE business_id=p_business_id;
  SELECT * INTO j FROM public.genuine_export_jobs WHERE business_id=p_business_id AND request_id=p_request_id;
  IF FOUND THEN
    IF j.owner_id<>p_actor OR j.owner_revision IS DISTINCT FROM v_owner_revision
       OR j.product_line_id<>p_line_id OR j.batch_id IS DISTINCT FROM p_batch_id THEN RETURN jsonb_build_object('error','request_conflict'); END IF;
    RETURN jsonb_build_object('export_id',j.id,'replay',true);
  END IF;
  SELECT COALESCE(sum(total_rows),0) INTO v_count FROM public.genuine_upload_batches
    WHERE business_id=p_business_id AND product_line_id=p_line_id AND status='completed' AND completion_sequence<=v_seq
      AND (p_batch_id IS NULL OR id=p_batch_id);
  IF v_count=0 THEN RETURN jsonb_build_object('error','no_completed_inventory'); END IF;
  INSERT INTO public.genuine_export_jobs(business_id,product_line_id,batch_id,request_id,owner_id,owner_revision,completion_highwater,expected_rows,expires_at)
    VALUES(p_business_id,p_line_id,p_batch_id,p_request_id,p_actor,v_owner_revision,v_seq,v_count,clock_timestamp()+interval '24 hours')
    RETURNING * INTO j;
  RETURN jsonb_build_object('export_id',j.id,'expected_rows',v_count,'replay',false);
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_lock_export_641(p_export_id uuid)
RETURNS public.genuine_export_jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; b public.businesses%ROWTYPE;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT * INTO j FROM public.genuine_export_jobs WHERE id=p_export_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  b:=private.genuine_lock_brand_641(j.business_id);
  IF b.id IS NULL THEN RETURN NULL; END IF;
  PERFORM id FROM public.genuine_product_lines WHERE id=j.product_line_id AND business_id=j.business_id FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF j.batch_id IS NOT NULL THEN
    PERFORM id FROM public.genuine_upload_batches WHERE id=j.batch_id AND business_id=j.business_id AND product_line_id=j.product_line_id FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  SELECT * INTO j FROM public.genuine_export_jobs WHERE id=p_export_id FOR UPDATE;
  RETURN j;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_export_owner_641(j public.genuine_export_jobs)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS(SELECT 1 FROM public.businesses b JOIN public.genuine_brand_capacity c ON c.business_id=b.id
    WHERE b.id=j.business_id AND b.status='active' AND b.owner_id=j.owner_id AND c.owner_revision=j.owner_revision);
$$;

CREATE OR REPLACE FUNCTION private.genuine_claim_export_641()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog, extensions AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT x.* INTO j FROM public.genuine_export_jobs x WHERE x.state IN ('queued','failed','complete')
    AND (x.state<>'complete' OR x.expires_at<=clock_timestamp() OR NOT private.genuine_export_owner_641(x))
    AND (x.lease_token IS NULL OR x.lease_until<=clock_timestamp())
    ORDER BY x.created_at,x.id FOR UPDATE OF x SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.genuine_export_jobs SET lease_token=pg_catalog.gen_random_uuid(),lease_until=clock_timestamp()+interval '2 minutes'
    WHERE id=j.id RETURNING * INTO j;
  -- Claim only owns the job row. A stale owner can claim for failure/cleanup
  -- without access to contents; actual preparation rechecks under brand lock.
  RETURN to_jsonb(j)||jsonb_build_object('owner_current',private.genuine_export_owner_641(j));
END; $$;

-- Immutable membership via completion highwater and stable keyset. SQL emits
-- encrypted code only to the private export worker; decryption stays outside DB.
CREATE OR REPLACE FUNCTION private.genuine_export_members_641(j public.genuine_export_jobs)
RETURNS TABLE(item_id uuid,item_hash text,encrypted_code text,display_suffix text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT c.id,c.normalized_code_hash,c.encrypted_code,c.display_suffix FROM public.genuine_item_codes c
    JOIN public.genuine_upload_batches b ON b.id=c.batch_id AND b.business_id=c.business_id
    WHERE c.business_id=j.business_id AND c.product_line_id=j.product_line_id AND b.status='completed'
      AND private.genuine_export_owner_641(j) AND b.completion_sequence<=j.completion_highwater AND (j.batch_id IS NULL OR b.id=j.batch_id)
      AND (j.cursor_id IS NULL OR c.id>j.cursor_id)
    ORDER BY c.id LIMIT 1000;
$$;
CREATE OR REPLACE FUNCTION private.genuine_export_page_641(p_export_id uuid,p_token uuid,p_expected_cursor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; v_rows jsonb;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF j.id IS NULL OR j.state<>'queued' OR NOT private.genuine_export_owner_641(j) OR j.expires_at<=clock_timestamp()
    OR p_token IS NULL OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until<=clock_timestamp()
    OR j.cursor_id IS DISTINCT FROM p_expected_cursor THEN RETURN jsonb_build_object('error','stale_export'); END IF;
  SELECT COALESCE(jsonb_agg(to_jsonb(m) ORDER BY item_id),'[]'::jsonb) INTO v_rows FROM private.genuine_export_members_641(j) m;
  RETURN jsonb_build_object('rows',v_rows,'bot_code',(SELECT bot_code FROM public.businesses WHERE id=j.business_id));
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_export_commit_part_641(p_export_id uuid,p_token uuid,p_expected_cursor uuid,
  p_end_cursor uuid,p_count integer,p_digest text,p_bytes bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; n integer; v_last uuid;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF j.id IS NULL OR j.state<>'queued' OR NOT private.genuine_export_owner_641(j) OR j.expires_at<=clock_timestamp()
    OR p_token IS NULL OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until<=clock_timestamp()
    OR j.cursor_id IS DISTINCT FROM p_expected_cursor OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$'
    OR p_bytes IS NULL OR p_bytes<=0 THEN RETURN false; END IF;
  WITH m AS (SELECT * FROM private.genuine_export_members_641(j))
    SELECT count(*)::int,(SELECT item_id FROM m ORDER BY item_id DESC LIMIT 1) INTO n,v_last FROM m;
  IF n=0 OR n IS DISTINCT FROM p_count OR v_last IS DISTINCT FROM p_end_cursor OR j.exported_rows+n>j.expected_rows THEN RETURN false; END IF;
  INSERT INTO public.genuine_export_parts(business_id,export_id,part_number,end_cursor,row_count,object_digest,object_bytes)
    VALUES(j.business_id,j.id,j.part_count+1,v_last,n,p_digest,p_bytes);
  UPDATE public.genuine_export_jobs SET cursor_id=v_last,exported_rows=exported_rows+n,part_count=part_count+1 WHERE id=j.id;
  RETURN true;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_export_complete_641(p_export_id uuid,p_token uuid,p_digest text,p_bytes bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF j.id IS NULL OR j.state<>'queued' OR NOT private.genuine_export_owner_641(j) OR j.expires_at<=clock_timestamp()
    OR p_token IS NULL OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until<=clock_timestamp()
    OR j.exported_rows<>j.expected_rows OR EXISTS(SELECT 1 FROM private.genuine_export_members_641(j))
    OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' OR p_bytes IS NULL OR p_bytes<=0 THEN RETURN false; END IF;
  UPDATE public.genuine_export_jobs SET state='complete',artifact_digest=p_digest,artifact_bytes=p_bytes,lease_token=NULL,lease_until=NULL WHERE id=j.id;
  RETURN true;
END; $$;

-- Audit must commit before compatible app signs/releases the private URL;
-- later current-owner/membership recheck before release remains mandatory.
CREATE OR REPLACE FUNCTION private.genuine_export_audit_link_641(p_business_id uuid,p_export_id uuid,p_actor uuid,p_expires_at timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; v_now timestamptz; v_audit uuid;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  v_now:=clock_timestamp();
  IF j.id IS NULL OR j.business_id IS DISTINCT FROM p_business_id OR j.owner_id IS DISTINCT FROM p_actor
    OR NOT private.genuine_export_owner_641(j) OR j.state<>'complete' OR j.artifact_deleted_at IS NOT NULL
    OR p_expires_at IS NULL OR p_expires_at<=v_now OR p_expires_at>least(j.expires_at,v_now+interval '1 hour') THEN
    RETURN jsonb_build_object('error','export_unavailable');
  END IF;
  INSERT INTO public.genuine_export_link_audit(business_id,export_id,owner_id,row_count,issued_at,link_expires_at)
    VALUES(j.business_id,j.id,j.owner_id,j.expected_rows,v_now,p_expires_at) RETURNING id INTO v_audit;
  RETURN jsonb_build_object('audit_id',v_audit,'object_path',j.business_id::text||'/'||j.id::text||'/codes.csv',
    'expires_at',p_expires_at,'count',j.expected_rows);
END; $$;

-- Failure or lost ownership suppresses publication. Cleanup records only actual
-- provider deletion acknowledgements; the app must reconcile orphan parts too.
CREATE OR REPLACE FUNCTION private.genuine_export_fail_641(p_export_id uuid,p_token uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF j.id IS NULL OR j.state<>'queued' OR p_token IS NULL OR j.lease_token IS DISTINCT FROM p_token
    OR j.lease_until<=clock_timestamp() THEN RETURN false; END IF;
  UPDATE public.genuine_export_jobs SET state='failed' WHERE id=j.id;
  RETURN true;
END; $$;
CREATE OR REPLACE FUNCTION private.genuine_export_cleanup_641(p_export_id uuid,p_token uuid,p_part integer,p_artifact_deleted boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF j.id IS NULL OR p_token IS NULL OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until<=clock_timestamp()
    OR (j.state<>'failed' AND (j.state<>'complete' OR
      (j.expires_at>clock_timestamp() AND private.genuine_export_owner_641(j)))) THEN RETURN false; END IF;
  IF p_part IS NOT NULL THEN
    UPDATE public.genuine_export_parts SET deleted_at=COALESCE(deleted_at,clock_timestamp()) WHERE export_id=j.id AND part_number=p_part;
    RETURN FOUND;
  END IF;
  IF p_artifact_deleted IS NOT TRUE OR EXISTS(SELECT 1 FROM public.genuine_export_parts WHERE export_id=j.id AND deleted_at IS NULL) THEN RETURN false; END IF;
  UPDATE public.genuine_export_jobs SET state='cleaned',artifact_deleted_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE id=j.id;
  RETURN true;
END; $$;


-- All new functions are owner-only; no public RPC and no service EXECUTE.
ALTER FUNCTION private.genuine_rc_641() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_rc_641() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_lock_brand_641(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_lock_brand_641(uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_actor_641(uuid,uuid,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_actor_641(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_grant_641(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_grant_641(uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_owner_revision_641() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_owner_revision_641() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_managed_rows_guard_641() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_managed_rows_guard_641() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_create_line_641(uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_create_line_641(uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_edit_line_641(uuid,uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_edit_line_641(uuid,uuid,uuid,text,text,date,text,date,text,text,text,integer,boolean) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_admit_batch_641(uuid,uuid,uuid,uuid,text,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_admit_batch_641(uuid,uuid,uuid,uuid,text,integer) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_lock_batch_641(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_lock_batch_641(uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_job_current_641(public.genuine_batch_jobs,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_job_current_641(public.genuine_batch_jobs,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_job_publishable_641(public.genuine_batch_jobs) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_job_publishable_641(public.genuine_batch_jobs) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_finalize_upload_641(uuid,uuid,uuid,bigint,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_finalize_upload_641(uuid,uuid,uuid,bigint,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_claim_batch_641() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_claim_batch_641() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_validate_chunk_641(uuid,uuid,integer,bigint,bigint,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_validate_chunk_641(uuid,uuid,integer,bigint,bigint,jsonb) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_finish_validation_641(uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_finish_validation_641(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_insert_chunk_641(uuid,uuid,integer,bigint,bigint,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_insert_chunk_641(uuid,uuid,integer,bigint,bigint,jsonb) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_complete_batch_641(uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_complete_batch_641(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_fail_batch_641(uuid,uuid,text,integer,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_fail_batch_641(uuid,uuid,text,integer,jsonb) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_cleanup_batch_641(uuid,uuid,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_cleanup_batch_641(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_void_line_641(uuid,uuid,uuid,bigint,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_void_line_641(uuid,uuid,uuid,bigint,boolean) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_void_batch_641(uuid,uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_void_batch_641(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_void_item_641(uuid,uuid,uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_void_item_641(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_claim_void_641() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_claim_void_641() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_void_chunk_641(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_void_chunk_641(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_request_export_641(uuid,uuid,uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_request_export_641(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_lock_export_641(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_lock_export_641(uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_owner_641(public.genuine_export_jobs) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_owner_641(public.genuine_export_jobs) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_claim_export_641() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_claim_export_641() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_members_641(public.genuine_export_jobs) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_members_641(public.genuine_export_jobs) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_page_641(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_page_641(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_commit_part_641(uuid,uuid,uuid,uuid,integer,text,bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_commit_part_641(uuid,uuid,uuid,uuid,integer,text,bigint) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_complete_641(uuid,uuid,text,bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_complete_641(uuid,uuid,text,bigint) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_audit_link_641(uuid,uuid,uuid,timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_audit_link_641(uuid,uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_fail_641(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_fail_641(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_cleanup_641(uuid,uuid,integer,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_cleanup_641(uuid,uuid,integer,boolean) FROM PUBLIC,anon,authenticated,service_role;

DO $m641_verify$
DECLARE p record; t text; expected text[];
BEGIN
  IF has_schema_privilege('anon','extensions','CREATE') OR has_schema_privilege('authenticated','extensions','CREATE')
    OR has_schema_privilege('service_role','extensions','CREATE')
    OR EXISTS(SELECT 1 FROM pg_namespace n,LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) a
      WHERE n.nspname='extensions' AND a.grantee=0 AND a.privilege_type='CREATE') THEN
    RAISE EXCEPTION 'M641 trusted extensions schema must not be app-writable';
  END IF;
  FOR p IN SELECT f.oid,f.proname,f.proowner,f.prosecdef,f.proconfig FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
    WHERE n.nspname='private' AND f.proname LIKE 'genuine_%_641' LOOP
    expected:=CASE WHEN p.proname IN ('genuine_claim_batch_641','genuine_claim_void_641','genuine_claim_export_641')
      THEN ARRAY['search_path=pg_catalog, extensions']::text[] ELSE ARRAY['search_path=""']::text[] END;
    IF p.proowner<>'postgres'::regrole OR p.proconfig IS DISTINCT FROM expected
      OR p.prosecdef IS DISTINCT FROM (p.proname<>'genuine_managed_rows_guard_641')
      OR has_function_privilege('anon',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE')
      OR has_function_privilege('service_role',p.oid,'EXECUTE') THEN RAISE EXCEPTION 'M641 unexpected function authority: %',p.proname; END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['genuine_brand_capacity','genuine_batch_jobs','genuine_validation_rows','genuine_void_jobs',
      'genuine_export_jobs','genuine_export_parts','genuine_export_link_audit'] LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid=format('public.%I',t)::regclass AND relrowsecurity)
      OR EXISTS(SELECT 1 FROM pg_policy WHERE polrelid=format('public.%I',t)::regclass)
      OR has_table_privilege('anon',format('public.%I',t),'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_table_privilege('authenticated',format('public.%I',t),'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_table_privilege('service_role',format('public.%I',t),'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION 'M641 unexpected table authority: %',t;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM storage.buckets WHERE id IN ('genuine-imports','genuine-exports') AND NOT public)<>2 THEN
    RAISE EXCEPTION 'M641 private buckets missing or public';
  END IF;
END $m641_verify$;
COMMIT;
