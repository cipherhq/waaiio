-- Migration 701: a shop can confirm a bank transfer for a sale that has a tax record
--
-- Confirming one always failed and recorded nothing. private.record_direct_tax_payment_980
-- moves its payment from pre_dispatch straight to provider_confirmed, and the rule on
-- public.payments (guard_fee_policy_immutability, last declared by M644) allows only
-- pre_dispatch, then dispatched, then provider_confirmed.
--
-- This re-declares the function (last declared by M532) with one added line: after the
-- fee is bound, the payment steps to dispatched. The existing update then completes it.
-- Both happen in the same transaction, so nobody else sees the step in between.
--
-- The rule itself is not changed: it protects every payment on every route. A sale with
-- an unfinished online payment is still refused, as before. The tax split, the 0% fee and
-- everything else stay as they were, and no existing row is changed.
-- Rollback: docs/ops/701-taxed-bank-transfer-confirm-rollback.sql

-- Drift guard: replace only the exact M532 definition.
DO $$ BEGIN
  IF md5(pg_get_functiondef('private.record_direct_tax_payment_980(jsonb)'::regprocedure))
     IS DISTINCT FROM '360ff3aee3a722f36246b072203bb4ed' THEN
    RAISE EXCEPTION 'M701 record_direct_tax_payment_980 source drift';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION private.record_direct_tax_payment_980(p jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE source jsonb; existing record; result jsonb; payment_id uuid;
BEGIN
  IF p->>'gateway' IS DISTINCT FROM 'direct' OR p->>'payment_method' IS DISTINCT FROM 'bank_transfer'
    OR p->'metadata'->>'_direct_transfer' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'direct_tax_payment_required'; END IF;
  PERFORM accounting_private.accounting_business_lock((p->>'business_id')::uuid);
  source:=private.tax_980_source(p,true);
  IF source IS NULL THEN RAISE EXCEPTION 'direct_tax_source_required'; END IF;
  FOR existing IN SELECT pay.id,pay.provider_init_state FROM public.merchant_tax_payment_ledger l
    JOIN public.payments pay ON pay.id=l.payment_id
    WHERE l.business_id=(p->>'business_id')::uuid AND l.entity_kind=source->>'kind' AND l.entity_id=(source->>'id')::uuid
      AND l.released_at IS NULL AND pay.status NOT IN ('success','refunded')
  LOOP
    -- An actually undispatched online intent can be superseded by confirmed bank
    -- evidence. Ambiguous/dispatched intents retain their reservation for review.
    IF existing.provider_init_state IS DISTINCT FROM 'pre_dispatch' THEN RAISE EXCEPTION 'tax_payment_dispatch_uncertain'; END IF;
    PERFORM public.release_merchant_tax_payment_980(existing.id,'not_dispatched');
  END LOOP;
  result:=public.reserve_merchant_tax_payment_980(p);
  payment_id:=(result->'payment'->>'id')::uuid;
  PERFORM public.bind_merchant_tax_fee_980(payment_id);
  UPDATE public.payments SET provider_init_state='dispatched' WHERE id=payment_id; -- M701
  UPDATE public.payments SET status='success',gateway_status='merchant_confirmed',gateway_fee=0,
    paid_at=now(),provider_init_state='provider_confirmed',
    finalization_completed_at=CASE WHEN p->>'finalization_completed_at' IS NOT NULL THEN now() ELSE NULL END
    WHERE id=payment_id;
  RETURN payment_id;
END $function$;

REVOKE ALL ON FUNCTION private.record_direct_tax_payment_980(jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- Verify final state.
DO $$ DECLARE
  sig constant text := 'private.record_direct_tax_payment_980(jsonb)';
BEGIN
  IF md5(pg_get_functiondef(sig::regprocedure)) IS DISTINCT FROM '83ccd3e052c7f7bcc4d340e754a98b3f' THEN
    RAISE EXCEPTION 'M701 definition mismatch';
  END IF;
  IF NOT (SELECT prosecdef AND proconfig = ARRAY['search_path=""'] AND pg_get_userbyid(proowner) = 'postgres'
          FROM pg_proc WHERE oid = sig::regprocedure) THEN
    RAISE EXCEPTION 'M701 security attributes changed';
  END IF;
  IF has_function_privilege('service_role', sig, 'EXECUTE')
     OR has_function_privilege('anon', sig, 'EXECUTE')
     OR has_function_privilege('authenticated', sig, 'EXECUTE') THEN
    RAISE EXCEPTION 'M701 ACL mismatch';
  END IF;
END $$;
