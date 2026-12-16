-- ═══════════════════════════════════════════════════════
-- Migration 634: private-uploads storage bucket (chat voice notes and public
-- form file uploads)
--
-- A new PRIVATE bucket. Objects are stored as <business_id>/<kind>/<name>
-- (kind: chat-audio or form-uploads) and are served only through short-lived
-- signed URLs that the app creates with the service role after its own access
-- check. There is no public URL for this bucket.
--
-- Policies on storage.objects for this bucket:
--   * default deny (RLS on storage.objects; no policy for anon or PUBLIC);
--   * a business owner can read and write its own folder only
--     ((storage.foldername(name))[1] = a business it owns), the shape of the
--     M133 "Business owners manage own documents" policy;
--   * the service role has full access.
--
-- Logos, product, service, staff and seating images, catalog imports and
-- verification documents are not touched: they stay where they are.
-- Bucket limits (where Supabase Storage has the columns, as in M546/M605):
-- 16 MB per object (voice notes up to WhatsApp's 16 MB; form files are held
-- to 10 MB by the app) and only the content types the app writes, without
-- parameters (the app normalises them): the form photo and PDF types and the
-- chat voice-note types.
-- No function, grant, table or other bucket changes. Applies twice with the
-- same result.
-- Rollback: docs/ops/634-private-uploads-bucket-rollback.sql
-- ═══════════════════════════════════════════════════════

INSERT INTO storage.buckets (id, name, public)
VALUES ('private-uploads', 'private-uploads', false)
ON CONFLICT (id) DO UPDATE SET public = false;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'file_size_limit')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'allowed_mime_types') THEN
    EXECUTE $q$UPDATE storage.buckets SET file_size_limit = 16777216,
      allowed_mime_types = ARRAY['image/jpeg','image/png','image/webp','image/heic','image/heif','application/pdf',
        'audio/ogg','audio/webm','audio/mp4','audio/mpeg','audio/aac','audio/amr']
      WHERE id = 'private-uploads'$q$;
  END IF;
END $$;

DROP POLICY IF EXISTS "Business owners manage own private uploads" ON storage.objects;
CREATE POLICY "Business owners manage own private uploads" ON storage.objects
FOR ALL TO authenticated
USING (
  bucket_id = 'private-uploads'
  AND (storage.foldername(name))[1] IN
    (SELECT id::text FROM public.businesses WHERE owner_id = (SELECT auth.uid()))
)
WITH CHECK (
  bucket_id = 'private-uploads'
  AND (storage.foldername(name))[1] IN
    (SELECT id::text FROM public.businesses WHERE owner_id = (SELECT auth.uid()))
);

DROP POLICY IF EXISTS "Service role full access private uploads" ON storage.objects;
CREATE POLICY "Service role full access private uploads" ON storage.objects
FOR ALL TO service_role
USING (bucket_id = 'private-uploads')
WITH CHECK (bucket_id = 'private-uploads');

DO $$
DECLARE
  p text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'private-uploads' AND public IS FALSE) THEN
    RAISE EXCEPTION 'M634: private-uploads must exist and be private';
  END IF;
  -- Exactly the two policies above reach this bucket.
  SELECT string_agg(policyname, ', ' ORDER BY policyname) INTO p
  FROM pg_policies
  WHERE schemaname = 'storage' AND tablename = 'objects'
    AND (coalesce(qual, '') || coalesce(with_check, '')) LIKE '%private-uploads%'
    AND policyname NOT IN ('Business owners manage own private uploads', 'Service role full access private uploads');
  IF p IS NOT NULL THEN
    RAISE EXCEPTION 'M634: unexpected policies reach private-uploads: %', p;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
                 AND policyname = 'Business owners manage own private uploads'
                 AND cmd = 'ALL' AND roles = ARRAY['authenticated']::name[]) THEN
    RAISE EXCEPTION 'M634: the owner policy for private-uploads is missing or wrong';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
                 AND policyname = 'Service role full access private uploads'
                 AND cmd = 'ALL' AND roles = ARRAY['service_role']::name[]) THEN
    RAISE EXCEPTION 'M634: the service role policy for private-uploads is missing or wrong';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'file_size_limit')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'allowed_mime_types') THEN
    EXECUTE $q$SELECT count(*) FROM storage.buckets WHERE id = 'private-uploads' AND file_size_limit = 16777216
      AND allowed_mime_types = ARRAY['image/jpeg','image/png','image/webp','image/heic','image/heif','application/pdf',
        'audio/ogg','audio/webm','audio/mp4','audio/mpeg','audio/aac','audio/amr']$q$ INTO p;
    IF p <> '1' THEN
      RAISE EXCEPTION 'M634: private-uploads size or type limits are missing or wrong';
    END IF;
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'storage.objects'::regclass) THEN
    RAISE EXCEPTION 'M634: row level security is off on storage.objects';
  END IF;
END $$;
