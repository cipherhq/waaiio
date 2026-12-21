-- Pristine-only rollback. A used dispatch fence is permanent send history.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.delivery_outbox IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.delivery_outbox WHERE customer_dispatch_attempt_id IS NOT NULL
     OR (kind='customer_on_the_way' AND done_at IS NULL AND claimed_until > pg_catalog.clock_timestamp())) THEN
    RAISE EXCEPTION 'customer_dispatch_active_or_used';
  END IF;
END $$;
DROP TRIGGER delivery_customer_dispatch_protect_674 ON public.delivery_outbox;
DROP FUNCTION public.svc_dispatch_customer_on_way_expired(text,integer);
DROP FUNCTION public.svc_dispatch_customer_on_way_finish(jsonb,jsonb,uuid,timestamptz,text,text);
DROP FUNCTION public.svc_dispatch_customer_on_way_begin(jsonb,jsonb,uuid);
DROP FUNCTION public.svc_dispatch_customer_on_way_settle_unfenced(bigint,uuid,uuid,uuid,text,text,integer,timestamptz,text,text);
DROP FUNCTION private.delivery_customer_dispatch_finish_674(jsonb,jsonb,uuid,timestamptz,text,text);
DROP FUNCTION private.delivery_customer_dispatch_begin_674(jsonb,jsonb,uuid);
DROP FUNCTION private.delivery_customer_dispatch_settle_674(bigint,uuid,uuid,uuid,text,text,integer,timestamptz,text,text);
DROP FUNCTION private.delivery_customer_dispatch_digest_674(public.delivery_outbox,public.message_send_attempts,jsonb);
DROP FUNCTION private.delivery_customer_dispatch_protect_674();
ALTER TABLE public.delivery_outbox DROP CONSTRAINT delivery_outbox_customer_dispatch_pair,
  DROP COLUMN customer_dispatch_attempt_id, DROP COLUMN customer_dispatch_scope_sha256;
COMMIT;
