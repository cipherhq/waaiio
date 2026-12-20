-- M663: durable, service-only DVA notice authority. Installation remains inert.
-- Customer email is the only currently implementable delivery channel. DVA
-- WhatsApp templates and merchant alert preference authority remain unapproved.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $guard$
BEGIN
  IF to_regclass('public.dva_late_notices') IS NULL
    OR to_regclass('public.virtual_account_refunds') IS NULL
    OR EXISTS (SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled)
  THEN RAISE EXCEPTION 'M663 requires inactive M660/M662'; END IF;
END
$guard$;

ALTER TABLE public.dva_late_notices
  DROP CONSTRAINT dva_late_notices_w11a_outcome_check,
  ADD CONSTRAINT dva_late_notices_w11a_outcome_check CHECK (
    w11a_outcome IN ('sent','not_due','resolved_first','expired','not_told')
  ),
  ADD COLUMN w11b_outcome text CHECK (w11b_outcome IN ('sent','expired','not_told')),
  ADD COLUMN w22b_alert_id uuid,
  ADD CONSTRAINT dva_notice_dashboard_once_663 UNIQUE (w22b_alert_id);

CREATE TABLE private.dva_notice_claims_663 (
  late_payment_id uuid NOT NULL REFERENCES public.dva_late_notices(late_payment_id) ON DELETE RESTRICT,
  notice text NOT NULL CHECK (notice IN ('w11a','w11b')),
  channel text NOT NULL DEFAULT 'email' CHECK (channel='email'),
  attempt smallint NOT NULL CHECK (attempt BETWEEN 1 AND 2),
  claim_token uuid NOT NULL UNIQUE,
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  dispatched_at timestamptz,
  stamped_at timestamptz,
  PRIMARY KEY (late_payment_id,notice,channel,attempt),
  CHECK (dispatched_at IS NULL OR dispatched_at >= claimed_at),
  CHECK (stamped_at IS NULL OR (dispatched_at IS NOT NULL AND stamped_at >= dispatched_at))
);
ALTER TABLE private.dva_notice_claims_663 OWNER TO postgres;
ALTER TABLE private.dva_notice_claims_663 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.dva_notice_claims_663 FROM PUBLIC,anon,authenticated,service_role;

-- W30 is a durable entry in the admin list, never an external admin email.
CREATE FUNCTION private.dva_notice_seed_663() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  NEW.w30_created_at := COALESCE(NEW.w30_created_at,clock_timestamp());
  RETURN NEW;
END;
$$;
CREATE TRIGGER dva_notice_seed_663 BEFORE INSERT ON public.dva_late_notices
  FOR EACH ROW EXECUTE FUNCTION private.dva_notice_seed_663();
UPDATE public.dva_late_notices SET w30_created_at=clock_timestamp() WHERE w30_created_at IS NULL;

-- Set W11b due only from a verified, full late refund. This does not send
-- or move money and preserves the source provider's confirmed completion time.
CREATE FUNCTION private.dva_notice_verified_return_663() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE rec public.late_payments%ROWTYPE;
BEGIN
  IF NEW.state<>'returned' OR NEW.returned_at IS NULL OR NEW.purpose<>'late'
    OR NEW.refund_id IS NULL OR NEW.charge_bearer NOT IN ('shop','waaiio') THEN RETURN NEW; END IF;
  SELECT * INTO rec FROM public.late_payments WHERE dva_transfer_id=NEW.transfer_id
    AND business_id=NEW.business_id AND refund_id=NEW.refund_id FOR UPDATE;
  IF NOT FOUND OR rec.kind<>'late' OR rec.customer_notice_route<>'dva'
    OR rec.custody<>'waaiio_held' OR rec.currency<>'NGN' OR rec.amount*100<>NEW.amount_kobo THEN RETURN NEW; END IF;
  UPDATE public.dva_late_notices SET w11b_due_at=COALESCE(w11b_due_at,NEW.returned_at)
    WHERE late_payment_id=rec.id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER dva_notice_verified_return_663 AFTER INSERT OR UPDATE OF state,returned_at
  ON public.virtual_account_refunds FOR EACH ROW EXECUTE FUNCTION private.dva_notice_verified_return_663();

-- A verified return may already be recorded by the predecessor on a
-- disposable database. Preserve the same ordering and original completion.
UPDATE public.dva_late_notices n SET w11b_due_at=COALESCE(n.w11b_due_at,f.returned_at)
 FROM public.late_payments l JOIN public.virtual_account_refunds f
  ON f.transfer_id=l.dva_transfer_id AND f.business_id=l.business_id AND f.refund_id=l.refund_id
 WHERE n.late_payment_id=l.id AND l.kind='late' AND l.customer_notice_route='dva'
   AND l.custody='waaiio_held' AND l.currency='NGN' AND l.amount*100=f.amount_kobo
   AND f.state='returned' AND f.returned_at IS NOT NULL AND f.purpose='late'
   AND f.charge_bearer IN ('shop','waaiio');

-- The existing merchant dashboard alert mechanism. Database insertion and
-- receipt stamp are atomic, with one durable alert per late record; nothing
-- is enqueued to an uncertified WhatsApp template or charged to the shop.
CREATE FUNCTION public.svc_dva_notice_dashboard(p_record_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE rec public.late_payments%ROWTYPE; n public.dva_late_notices%ROWTYPE;
  t public.virtual_account_transfers%ROWTYPE; ref text; customer_name text; body text; alert_id uuid; contact_phone text;
BEGIN
  SELECT * INTO rec FROM public.late_payments WHERE id=p_record_id FOR UPDATE;
  IF NOT FOUND OR rec.dva_transfer_id IS NULL THEN RETURN jsonb_build_object('status','not_eligible'); END IF;
  SELECT * INTO n FROM public.dva_late_notices WHERE late_payment_id=rec.id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','invalid'); END IF;
  IF n.w22b_sent_at IS NOT NULL THEN RETURN jsonb_build_object('status','told_dashboard','alert_id',n.w22b_alert_id); END IF;
  IF rec.kind<>'late' OR n.w22b_due_at IS NULL OR rec.state NOT IN ('open','refund_started')
    OR rec.custody<>'waaiio_held' OR rec.currency<>'NGN' THEN RETURN jsonb_build_object('status','not_eligible'); END IF;
  SELECT * INTO t FROM public.virtual_account_transfers WHERE id=rec.dva_transfer_id AND business_id=rec.business_id;
  SELECT o.reference_code, nullif(btrim(concat_ws(' ',p.first_name,p.last_name)),'') INTO ref,customer_name
    FROM public.orders o JOIN public.profiles p ON p.id=o.user_id
    WHERE o.id=rec.order_id AND o.business_id=rec.business_id AND o.user_id=t.customer_id;
  IF t.id IS NULL OR ref IS NULL THEN RETURN jsonb_build_object('status','invalid'); END IF;
  IF rec.customer_notice_route='dva' THEN
    body := format('%s sent ₦%s for order %s, which was already closed. Don''t send the goods. Waaiio is holding the money and will return it. Paystack''s charge of ₦%s comes off your next payout.',
      COALESCE(customer_name,'Customer'),to_char(rec.amount,'FM999999999999999990.00'),ref,
      to_char(t.gateway_fee_kobo::numeric/100,'FM999999999999999990.00'));
    SELECT verified_phone INTO contact_phone FROM private.virtual_account_seed_snapshots WHERE account_id=t.account_id;
    IF contact_phone IS NOT NULL AND (
      EXISTS(SELECT 1 FROM public.messaging_opt_outs x WHERE x.phone IN (contact_phone,ltrim(contact_phone,'+'))
        AND (x.business_id=rec.business_id OR x.business_id IS NULL) AND x.channel='whatsapp'
        AND x.opt_out_type='all' AND x.resubscribed_at IS NULL)
      OR EXISTS(SELECT 1 FROM public.launch_subscribers x WHERE x.wa_number IN (contact_phone,ltrim(contact_phone,'+'))
        AND x.opt_in_status='opted_out')
    ) THEN body:=body||' This customer asked not to get WhatsApp messages, so please contact them directly.'; END IF;
  ELSE
    -- The unapproved stranger message is never substituted. The dashboard
    -- still presents the held transfer and its monetary facts.
    body := format('Held transfer for order %s. Amount: ₦%s. Paystack charge: ₦%s.',
      ref,to_char(rec.amount,'FM999999999999999990.00'),to_char(t.gateway_fee_kobo::numeric/100,'FM999999999999999990.00'));
  END IF;
  INSERT INTO public.alerts(business_id,type,severity,title,message,metadata)
    VALUES(rec.business_id,'late_payment','critical','Account-number payment held',body,
      jsonb_build_object('dva_late_id',rec.id,'kind',rec.kind)) RETURNING id INTO alert_id;
  UPDATE public.dva_late_notices SET w22b_claimed_at=clock_timestamp(),w22b_attempts=1,
    w22b_sent_at=clock_timestamp(),w22b_alert_id=alert_id WHERE late_payment_id=rec.id;
  RETURN jsonb_build_object('status','told_dashboard','alert_id',alert_id,'whatsapp','unavailable');
END;
$$;

-- Claims and stamps always lock the late record before its notice row.
-- Claim expiry is evaluated after an active unstamped attempt so an email
-- already in flight cannot be superseded by W11b.
CREATE FUNCTION public.svc_dva_notice_claim(
  p_record_id uuid,p_which text,p_provider_domain text,p_provider_integration_id bigint,p_email_enabled boolean
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE rec public.late_payments%ROWTYPE; n public.dva_late_notices%ROWTYPE;
  t public.virtual_account_transfers%ROWTYPE; r private.dva_rollout_657%ROWTYPE;
  due timestamptz; claimed timestamptz; sent timestamptz; tries smallint; outcome text;
  next_token uuid; now_at timestamptz:=clock_timestamp();
BEGIN
  IF p_which NOT IN ('w11a','w11b') OR p_which IS NULL THEN RETURN jsonb_build_object('status','invalid'); END IF;
  SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton FOR SHARE;
  SELECT * INTO rec FROM public.late_payments WHERE id=p_record_id FOR UPDATE;
  IF NOT FOUND OR rec.dva_transfer_id IS NULL OR rec.kind<>'late' OR rec.customer_notice_route<>'dva'
    OR rec.custody<>'waaiio_held' OR rec.currency<>'NGN' THEN RETURN jsonb_build_object('status','not_eligible'); END IF;
  SELECT * INTO n FROM public.dva_late_notices WHERE late_payment_id=rec.id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','invalid'); END IF;
  IF p_which='w11a' THEN
    due:=n.w11a_due_at; claimed:=n.w11a_claimed_at; sent:=n.w11a_sent_at; tries:=n.w11a_attempts; outcome:=n.w11a_outcome;
  ELSE
    IF n.w11b_due_at IS NULL THEN RETURN jsonb_build_object('status','not_eligible'); END IF;
    IF n.w11a_outcome IS NULL THEN RETURN jsonb_build_object('status','in_progress'); END IF;
    due:=n.w11b_due_at; claimed:=n.w11b_claimed_at; sent:=n.w11b_sent_at; tries:=n.w11b_attempts; outcome:=n.w11b_outcome;
  END IF;
  IF sent IS NOT NULL THEN RETURN jsonb_build_object('status','already_sent'); END IF;
  IF due IS NULL THEN RETURN jsonb_build_object('status','not_eligible'); END IF;
  IF outcome IS NOT NULL THEN RETURN jsonb_build_object('status',outcome); END IF;
  IF claimed IS NOT NULL AND claimed>now_at-interval '1 hour' THEN RETURN jsonb_build_object('status','in_progress'); END IF;
  IF p_which='w11a' AND rec.state NOT IN ('open','refund_started') THEN
    UPDATE public.dva_late_notices SET w11a_outcome='resolved_first' WHERE late_payment_id=rec.id;
    RETURN jsonb_build_object('status','resolved_first');
  END IF;
  IF due<now_at-interval '24 hours' OR tries>=2 THEN
    outcome:=CASE WHEN due<now_at-interval '24 hours' THEN 'expired' ELSE 'not_told' END;
    IF p_which='w11a' THEN UPDATE public.dva_late_notices SET w11a_outcome=outcome WHERE late_payment_id=rec.id;
    ELSE UPDATE public.dva_late_notices SET w11b_outcome=outcome WHERE late_payment_id=rec.id; END IF;
    RETURN jsonb_build_object('status',outcome);
  END IF;
  SELECT * INTO t FROM public.virtual_account_transfers WHERE id=rec.dva_transfer_id AND business_id=rec.business_id;
  IF t.id IS NULL OR NOT COALESCE(p_email_enabled,false) OR NOT COALESCE(r.enabled AND r.provider_certified,false)
    OR r.provider_domain IS DISTINCT FROM p_provider_domain OR r.provider_integration_id IS DISTINCT FROM p_provider_integration_id
    OR t.provider_domain IS DISTINCT FROM p_provider_domain OR t.provider_integration_id IS DISTINCT FROM p_provider_integration_id
    OR p_provider_domain IS DISTINCT FROM 'test' THEN RETURN jsonb_build_object('status','unavailable'); END IF;
  IF p_which='w11a' AND (n.w22b_sent_at IS NULL OR n.w30_created_at IS NULL) THEN RETURN jsonb_build_object('status','unavailable'); END IF;
  next_token:=gen_random_uuid();
  INSERT INTO private.dva_notice_claims_663(late_payment_id,notice,attempt,claim_token,claimed_at)
    VALUES(rec.id,p_which,tries+1,next_token,now_at);
  IF p_which='w11a' THEN
    UPDATE public.dva_late_notices SET w11a_attempts=tries+1,w11a_claimed_at=now_at WHERE late_payment_id=rec.id;
  ELSE
    UPDATE public.dva_late_notices SET w11b_attempts=tries+1,w11b_claimed_at=now_at WHERE late_payment_id=rec.id;
  END IF;
  RETURN jsonb_build_object('status','claimed','token',next_token,'attempt',tries+1);
END;
$$;

-- One final transactional fence before the email API. Contact is the exact
-- verified email frozen for the account allocation; no guessing or raw phone.
CREATE FUNCTION public.svc_dva_notice_dispatch(p_record_id uuid,p_which text,p_token uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE rec public.late_payments%ROWTYPE; n public.dva_late_notices%ROWTYPE;
  t public.virtual_account_transfers%ROWTYPE; r private.dva_rollout_657%ROWTYPE;
  c private.dva_notice_claims_663%ROWTYPE; contact text; shop text; ref text; now_at timestamptz:=clock_timestamp();
BEGIN
  SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton FOR SHARE;
  SELECT * INTO rec FROM public.late_payments WHERE id=p_record_id FOR UPDATE;
  IF NOT FOUND OR rec.kind<>'late' OR rec.customer_notice_route<>'dva' OR rec.custody<>'waaiio_held' THEN
    RETURN jsonb_build_object('status','unavailable');
  END IF;
  SELECT * INTO n FROM public.dva_late_notices WHERE late_payment_id=rec.id FOR UPDATE;
  IF NOT FOUND OR NOT COALESCE(r.enabled AND r.provider_certified,false) THEN RETURN jsonb_build_object('status','unavailable'); END IF;
  SELECT * INTO c FROM private.dva_notice_claims_663 WHERE late_payment_id=rec.id
    AND notice=p_which AND claim_token=p_token FOR UPDATE;
  IF NOT FOUND OR c.dispatched_at IS NOT NULL OR c.claimed_at<=now_at-interval '1 hour'
    OR (p_which='w11a' AND (c.attempt<>n.w11a_attempts OR n.w11a_outcome IS NOT NULL OR rec.state NOT IN ('open','refund_started')))
    OR (p_which='w11b' AND (c.attempt<>n.w11b_attempts OR n.w11b_outcome IS NOT NULL OR n.w11a_outcome IS NULL))
  THEN RETURN jsonb_build_object('status','unavailable'); END IF;
  SELECT * INTO t FROM public.virtual_account_transfers WHERE id=rec.dva_transfer_id AND business_id=rec.business_id;
  IF t.id IS NULL OR rec.amount*100<>t.amount_kobo OR t.provider_domain<>'test' OR t.provider_domain IS DISTINCT FROM r.provider_domain
    OR t.provider_integration_id IS DISTINCT FROM r.provider_integration_id THEN RETURN jsonb_build_object('status','unavailable'); END IF;
  SELECT a.verified_email,b.name,o.reference_code INTO contact,shop,ref
    FROM private.dva_customer_allocations_657 a JOIN public.businesses b ON b.id=a.business_id
    JOIN public.orders o ON o.id=rec.order_id AND o.business_id=a.business_id AND o.user_id=a.customer_id
    JOIN public.customer_virtual_accounts v ON v.id=t.account_id AND v.business_id=a.business_id AND v.customer_id=a.customer_id
    WHERE a.business_id=rec.business_id AND a.customer_id=t.customer_id;
  IF contact IS NULL OR shop IS NULL OR ref IS NULL THEN RETURN jsonb_build_object('status','unavailable'); END IF;
  UPDATE private.dva_notice_claims_663 SET dispatched_at=now_at WHERE claim_token=p_token;
  RETURN jsonb_build_object('status','authorized','email',contact,'shop',shop,'order_ref',ref,'amount_kobo',t.amount_kobo);
END;
$$;

-- First accepted stamp wins. A late confirmation of a still-authenticated
-- token may replace a final non-sent outcome, without issuing another send.
CREATE FUNCTION public.svc_dva_notice_stamp(p_record_id uuid,p_which text,p_token uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE rec public.late_payments%ROWTYPE; n public.dva_late_notices%ROWTYPE; c private.dva_notice_claims_663%ROWTYPE;
BEGIN
  SELECT * INTO rec FROM public.late_payments WHERE id=p_record_id FOR UPDATE;
  IF NOT FOUND OR rec.dva_transfer_id IS NULL OR rec.customer_notice_route<>'dva' THEN RETURN false; END IF;
  SELECT * INTO n FROM public.dva_late_notices WHERE late_payment_id=rec.id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO c FROM private.dva_notice_claims_663 WHERE late_payment_id=rec.id
    AND notice=p_which AND claim_token=p_token FOR UPDATE;
  IF NOT FOUND OR c.dispatched_at IS NULL THEN RETURN false; END IF;
  UPDATE private.dva_notice_claims_663 SET stamped_at=COALESCE(stamped_at,clock_timestamp()) WHERE claim_token=p_token;
  IF p_which='w11a' THEN
    UPDATE public.dva_late_notices SET w11a_sent_at=COALESCE(w11a_sent_at,clock_timestamp()),w11a_outcome='sent' WHERE late_payment_id=rec.id;
  ELSIF p_which='w11b' THEN
    UPDATE public.dva_late_notices SET w11b_sent_at=COALESCE(w11b_sent_at,clock_timestamp()),w11b_outcome='sent' WHERE late_payment_id=rec.id;
  ELSE RETURN false;
  END IF;
  RETURN true;
END;
$$;

CREATE FUNCTION public.svc_dva_notice_candidates(p_limit integer,p_email_enabled boolean) RETURNS TABLE(late_payment_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT n.late_payment_id FROM public.dva_late_notices n JOIN public.late_payments l ON l.id=n.late_payment_id
  WHERE l.kind='late' AND (
    (n.w22b_due_at IS NOT NULL AND n.w22b_sent_at IS NULL AND l.state IN ('open','refund_started'))
    OR (n.w11a_due_at IS NOT NULL AND n.w11a_outcome IS NULL AND
       (n.w11a_claimed_at IS NULL OR n.w11a_claimed_at<=now()-interval '1 hour')
       AND (p_email_enabled OR l.state NOT IN ('open','refund_started') OR n.w11a_attempts>=2 OR n.w11a_due_at<now()-interval '24 hours'))
    OR (n.w11b_due_at IS NOT NULL AND n.w11b_outcome IS NULL AND n.w11a_outcome IS NOT NULL AND
       (n.w11b_claimed_at IS NULL OR n.w11b_claimed_at<=now()-interval '1 hour')
       AND (p_email_enabled OR n.w11b_attempts>=2 OR n.w11b_due_at<now()-interval '24 hours'))
  ) ORDER BY CASE WHEN n.w22b_due_at IS NOT NULL AND n.w22b_sent_at IS NULL AND l.state IN ('open','refund_started') THEN 0 ELSE 1 END,
    COALESCE(n.w11b_due_at,n.w11a_due_at,n.w22b_due_at),n.late_payment_id
  LIMIT greatest(0,least(coalesce(p_limit,0),100));
$$;

-- Admin-only service authority; no sender details, seed names or contact.
CREATE FUNCTION public.svc_dva_w30_list(p_limit integer) RETURNS TABLE(
  transfer_id uuid,business_id uuid,amount_kobo bigint,reference text,reason text,created_at timestamptz
) LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT w.transfer_id,t.business_id,t.amount_kobo,t.provider_reference,w.reason,w.created_at
    FROM private.dva_w30_659 w JOIN public.virtual_account_transfers t ON t.id=w.transfer_id
   ORDER BY w.created_at DESC,w.transfer_id LIMIT greatest(0,least(coalesce(p_limit,0),100));
$$;

ALTER FUNCTION private.dva_notice_seed_663() OWNER TO postgres;
ALTER FUNCTION private.dva_notice_verified_return_663() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_notice_seed_663(),private.dva_notice_verified_return_663() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION public.svc_dva_notice_dashboard(uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_notice_claim(uuid,text,text,bigint,boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_notice_dispatch(uuid,text,uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_notice_stamp(uuid,text,uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_notice_candidates(integer,boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_w30_list(integer) OWNER TO postgres;

REVOKE ALL ON FUNCTION public.svc_dva_notice_dashboard(uuid),public.svc_dva_notice_claim(uuid,text,text,bigint,boolean),
  public.svc_dva_notice_dispatch(uuid,text,uuid),public.svc_dva_notice_stamp(uuid,text,uuid),
  public.svc_dva_notice_candidates(integer,boolean),public.svc_dva_w30_list(integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_notice_dashboard(uuid),public.svc_dva_notice_claim(uuid,text,text,bigint,boolean),
  public.svc_dva_notice_dispatch(uuid,text,uuid),public.svc_dva_notice_stamp(uuid,text,uuid),
  public.svc_dva_notice_candidates(integer,boolean),public.svc_dva_w30_list(integer) TO service_role;

COMMIT;
