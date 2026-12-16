-- Rollback of M634 (private-uploads bucket). NOT a migration: copy into a new, reviewed migration with its
-- own number, catalog delta and Owner approval. Tested by lib/__tests__/private-uploads-634.pg.test.ts.
--
-- READ FIRST: revert the app first (chat voice notes and form file uploads write to this bucket). This
-- removes the two policies, so only the service role can still reach the bucket's objects. The bucket row
-- and its objects are kept (Supabase refuses to delete a bucket that holds objects; empty and delete it
-- through the Storage API if that is really wanted).
BEGIN;
DROP POLICY IF EXISTS "Business owners manage own private uploads" ON storage.objects;
DROP POLICY IF EXISTS "Service role full access private uploads" ON storage.objects;
COMMIT;
