-- One durable identity per deliberate draft creation. Existing M533 tax/save
-- authority, legacy callers and invoice lifecycle are unchanged.
BEGIN;
CREATE TABLE private.invoice_draft_create_receipts_676 (
  business_id uuid NOT NULL,
  request_id uuid NOT NULL,
  body_digest bytea NOT NULL CHECK (pg_catalog.octet_length(body_digest)=32),
  invoice_id uuid,
  reference_code text,
  outcome text NOT NULL CHECK (outcome IN ('created','validation_rejected')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (business_id,request_id),
  CHECK ((outcome='created' AND invoice_id IS NOT NULL AND reference_code IS NOT NULL)
    OR (outcome='validation_rejected' AND invoice_id IS NULL AND reference_code IS NULL))
);
-- Minimal non-PII tombstones retain prior identity even if an invoice/business
-- is removed. No FK restricts the existing deletion lifecycle.
ALTER TABLE private.invoice_draft_create_receipts_676 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.invoice_draft_create_receipts_676 FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.save_invoice_draft_once_676(
  p_business_id uuid, p_request_id uuid, p_body jsonb, p_replay_only boolean
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  receipt private.invoice_draft_create_receipts_676%ROWTYPE;
  inv public.invoices%ROWTYPE;
  digest bytea;
  result jsonb;
  validation_message text;
BEGIN
  IF auth.uid() IS NULL OR p_business_id IS NULL OR p_request_id IS NULL OR p_replay_only IS NULL THEN
    RAISE EXCEPTION 'invoice_creation_forbidden' USING ERRCODE='42501';
  END IF;
  -- Same stable business SHARE lock as M533's tax context. Scope stays current
  -- across the operation lock, receipt read, canonical save and result.
  PERFORM 1 FROM public.businesses WHERE id=p_business_id AND owner_id=auth.uid() FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'invoice_creation_forbidden' USING ERRCODE='42501'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('invoice-draft-create:'||p_business_id::text||':'||p_request_id::text,0));
  IF p_body IS NOT NULL THEN
    IF pg_catalog.jsonb_typeof(p_body) IS DISTINCT FROM 'object' OR p_body->>'business_id' IS DISTINCT FROM p_business_id::text THEN
      RAISE EXCEPTION 'invoice_creation_invalid_body';
    END IF;
    digest:=pg_catalog.sha256(pg_catalog.convert_to(p_body::text,'UTF8'));
  ELSIF NOT p_replay_only THEN RAISE EXCEPTION 'invoice_creation_invalid_body'; END IF;

  SELECT * INTO receipt FROM private.invoice_draft_create_receipts_676
    WHERE business_id=p_business_id AND request_id=p_request_id;
  IF FOUND THEN
    IF p_body IS NOT NULL AND receipt.body_digest IS DISTINCT FROM digest THEN
      RETURN pg_catalog.jsonb_build_object('outcome','conflict','request_id',p_request_id);
    END IF;
    IF receipt.outcome='validation_rejected' THEN
      RETURN pg_catalog.jsonb_build_object('outcome','validation_rejected','request_id',p_request_id);
    END IF;
    SELECT * INTO inv FROM public.invoices WHERE id=receipt.invoice_id AND business_id=p_business_id
      AND reference_code=receipt.reference_code FOR SHARE;
    IF NOT FOUND THEN RETURN pg_catalog.jsonb_build_object('outcome','missing','request_id',p_request_id); END IF;
    IF p_body IS NULL THEN
      -- Lookup only returns safe current identity, not invoice customer data.
      result:=pg_catalog.jsonb_build_object('id',inv.id,'business_id',inv.business_id,'reference_code',inv.reference_code,'status',inv.status);
    ELSE
      -- The creation lane never exposes a subsequently generated payment token.
      result:=(pg_catalog.to_jsonb(inv)-ARRAY['token','token_expires_at'])||pg_catalog.jsonb_build_object('invoice_items',
        (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(i) ORDER BY i.sort_order) FROM public.invoice_items i WHERE i.invoice_id=inv.id));
    END IF;
    RETURN pg_catalog.jsonb_build_object('outcome','created','request_id',p_request_id,'invoice',result,'replayed',true);
  END IF;
  IF p_replay_only THEN RETURN pg_catalog.jsonb_build_object('outcome','unresolved','request_id',p_request_id); END IF;

  -- A known deterministic M533 validation error rolls back the save in this
  -- subtransaction. Only the exact allowlist can durably fence a rejected
  -- intent. All other errors abort entirely, leaving outcome unresolved.
  BEGIN
    result:=public.save_invoice_tax_980(p_business_id,NULL,p_body);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS validation_message=MESSAGE_TEXT;
    IF validation_message NOT IN ('customer_name_required','invoice_items_required','invalid_invoice_quantity',
      'invalid_invoice_tax_rate','ambiguous_invoice_tax_rule','invalid_invoice_tax_config','invalid_invoice_discount') THEN RAISE; END IF;
    INSERT INTO private.invoice_draft_create_receipts_676(business_id,request_id,body_digest,outcome)
      VALUES(p_business_id,p_request_id,digest,'validation_rejected');
    RETURN pg_catalog.jsonb_build_object('outcome','validation_rejected','request_id',p_request_id);
  END;
  IF result->>'business_id' IS DISTINCT FROM p_business_id::text OR result->>'id' IS NULL OR result->>'reference_code' IS NULL THEN
    RAISE EXCEPTION 'invoice_creation_result_unavailable';
  END IF;
  INSERT INTO private.invoice_draft_create_receipts_676(business_id,request_id,body_digest,invoice_id,reference_code,outcome)
    VALUES(p_business_id,p_request_id,digest,(result->>'id')::uuid,result->>'reference_code','created');
  RETURN pg_catalog.jsonb_build_object('outcome','created','request_id',p_request_id,'invoice',result,'replayed',false);
END;
$$;
REVOKE ALL ON FUNCTION public.save_invoice_draft_once_676(uuid,uuid,jsonb,boolean) FROM PUBLIC,anon,service_role;
GRANT EXECUTE ON FUNCTION public.save_invoice_draft_once_676(uuid,uuid,jsonb,boolean) TO authenticated;
COMMIT;
