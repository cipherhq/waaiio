-- Rollback of M633 (business-documents storage read policy). NOT a migration: copy into a new, reviewed
-- migration with its own number, catalog delta and Owner approval. Tested by
-- lib/__tests__/storage-read-policy-633.pg.test.ts.
--
-- READ FIRST: this puts back the bucket-wide read policy that M633 removed, exactly as M033 created it.
-- Public file URLs do not need it, so use this only if something that lists the bucket broke, and
-- re-apply M633 as soon as the cause is fixed.
BEGIN;
DROP POLICY IF EXISTS "Allow public reads" ON storage.objects;
CREATE POLICY "Allow public reads"
ON storage.objects FOR SELECT TO public
USING (bucket_id = 'business-documents');
COMMIT;
