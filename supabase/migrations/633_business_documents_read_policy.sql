-- ═══════════════════════════════════════════════════════
-- Migration 633: tighten the storage read policy for the business-documents
-- bucket (remove broad list access; public file URLs unchanged)
--
-- M033 created "Allow public reads", a SELECT policy on storage.objects for
-- every role and every row of the bucket. The bucket is public, so its files
-- are served through /storage/v1/object/public/... URLs, which Storage serves
-- without any SELECT policy. Listing the bucket is what needs one.
--
-- After this migration:
--   * public file URLs keep working (the bucket stays public = true);
--   * a business owner keeps full access to its own folder
--     ("Business owners manage own documents", M133);
--   * the service role keeps full access ("Service role full access
--     documents", M133);
--   * the verification upload guards (M492) are unchanged.
--
-- No replacement broad policy is created. No function, grant, table or other
-- bucket changes. Applies twice with the same result.
-- Rollback: docs/ops/633-business-documents-read-policy-rollback.sql
-- ═══════════════════════════════════════════════════════

DROP POLICY IF EXISTS "Allow public reads" ON storage.objects;

DO $$
DECLARE
  p text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
             AND policyname = 'Allow public reads') THEN
    RAISE EXCEPTION 'M633: "Allow public reads" is still present on storage.objects';
  END IF;
  -- No other SELECT-capable policy may cover the whole bucket for browser roles.
  SELECT string_agg(policyname, ', ') INTO p
  FROM pg_policies
  WHERE schemaname = 'storage' AND tablename = 'objects'
    AND permissive = 'PERMISSIVE'
    AND cmd IN ('SELECT', 'ALL')
    AND roles && ARRAY['public', 'anon', 'authenticated']::name[]
    AND qual = '(bucket_id = ''business-documents''::text)';
  IF p IS NOT NULL THEN
    RAISE EXCEPTION 'M633: a bucket-wide read policy for browser roles remains: %', p;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
                 AND policyname = 'Business owners manage own documents') THEN
    RAISE EXCEPTION 'M633: the owner policy for business-documents is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
                 AND policyname = 'Service role full access documents') THEN
    RAISE EXCEPTION 'M633: the service role policy for business-documents is missing';
  END IF;
  IF EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'business-documents' AND public IS NOT TRUE) THEN
    RAISE EXCEPTION 'M633: business-documents must stay public (file URLs)';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'storage.objects'::regclass) THEN
    RAISE EXCEPTION 'M633: row level security is off on storage.objects';
  END IF;
END $$;
