-- M658 rollback: only an unused, inactive receipt foundation may be removed.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE private.dva_rollout_657 IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.virtual_account_transfers IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled)
    OR EXISTS (SELECT 1 FROM public.virtual_account_transfers) THEN
    RAISE EXCEPTION 'M658 rollback requires inactive unused receipt foundation';
  END IF;
END;
$guard$;
DROP FUNCTION public.svc_dva_record_verified_transfer(text,uuid,text,bigint,bigint,text,text,text,bigint,bigint,timestamptz);
DROP TABLE public.virtual_account_transfers;
COMMIT;
