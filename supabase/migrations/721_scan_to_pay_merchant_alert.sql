-- M721 — Scan to Pay shop WhatsApp alert (#1760 r6 S16b, Owner-approved 2027-01-01).
--
-- One in-place rewrite of public.capture_merchant_notification() (M511, not redefined since). It
-- adds one case and changes nothing else: a payment that passes the existing first-finalization gate
-- and has no linked booking, order, reservation, invoice or campaign gets the existing 'payment'
-- alert when its metadata.payment_link_id names a payment link of the same business as the payment
-- row. The id is checked to be a well-formed UUID before it is cast, so the lookup can never fail;
-- a malformed id, a missing link or another business's link means no alert, and the payment write
-- always succeeds. The M562 classifier already gives such a payment the key new:payments:<id>.
--
-- CREATE OR REPLACE keeps the owner, the ACL (M511 revoked EXECUTE from PUBLIC, anon,
-- authenticated and service_role) and the four triggers. The REVOKE is restated anyway.
-- Rollback: docs/ops/721-scan-to-pay-merchant-alert-rollback.sql restores the M511 body exactly.
BEGIN;

SELECT set_config('m721.owner',(SELECT p.proowner::regrole::text FROM pg_proc p WHERE p.oid=to_regprocedure('public.capture_merchant_notification()')),true);

CREATE OR REPLACE FUNCTION public.capture_merchant_notification() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,extensions AS $$
DECLARE n jsonb:=to_jsonb(NEW); o jsonb; biz uuid; linked uuid; kind text; source text; key text; target text; title text; detail text; is_class boolean; link_text text;
BEGIN
 IF TG_OP='UPDATE' THEN o:=to_jsonb(OLD); ELSE o:='{}'::jsonb; END IF;
 IF TG_TABLE_NAME='payments' THEN
  IF n->>'status'<>'success' OR n->>'finalization_completed_at' IS NULL OR o->>'finalization_completed_at' IS NOT NULL THEN RETURN NEW; END IF;
  -- Canonical foreign keys only. Conflicting source tenant bindings fail closed for alerts.
  FOREACH source IN ARRAY ARRAY['booking','order','reservation','invoice','campaign'] LOOP
   key:=source||'_id'; target:=source||'s';
   IF n->>key IS NOT NULL THEN
    EXECUTE format('SELECT business_id FROM public.%I WHERE id=$1',target) INTO linked USING (n->>key)::uuid;
    IF linked IS NULL OR (biz IS NOT NULL AND biz<>linked) THEN RETURN NEW; END IF;
    biz:=linked;
   END IF;
  END LOOP;
  -- M721 (#1760 S16b): a Scan to Pay payment has no linked entity. Its shop is the payment's own
  -- business, and only when its payment link belongs to that same business. This lookup can never
  -- fail: the id is checked to be a well-formed UUID before the cast, and anything else means no alert.
  IF biz IS NULL AND n->'metadata'->>'order_id' IS NULL THEN
   link_text:=n->'metadata'->>'payment_link_id';
   IF link_text IS NOT NULL AND n->>'business_id' IS NOT NULL
      AND link_text ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
    SELECT l.business_id INTO linked FROM public.payment_links l WHERE l.id=link_text::uuid;
    IF linked IS NOT NULL AND linked=(n->>'business_id')::uuid THEN biz:=linked; END IF;
   END IF;
  END IF;
  IF biz IS NULL THEN RETURN NEW; END IF;
  kind:='payment'; title:='Payment received'; detail:='Payment confirmed. View your dashboard for details.';
 ELSE
  biz:=(n->>'business_id')::uuid;
  IF TG_TABLE_NAME='orders' THEN
   IF n->>'status' NOT IN ('confirmed','paid_pending_approval') OR o->>'status' IN ('confirmed','paid_pending_approval') THEN RETURN NEW; END IF;
   kind:='sale'; title:='Order received'; detail:=CASE WHEN n->>'status'='paid_pending_approval' THEN 'Merchant approval required. Review this order in your dashboard.' ELSE 'A new order is ready to review. Check payment status in your dashboard.' END;
  ELSE
   IF n->>'status'<>'confirmed' OR o->>'status'='confirmed' THEN RETURN NEW; END IF;
   IF TG_TABLE_NAME='bookings' AND n->>'flow_type'='payment' THEN RETURN NEW; END IF;
   IF TG_TABLE_NAME='bookings' THEN SELECT s.is_class INTO is_class FROM public.services s WHERE s.id=(n->>'service_id')::uuid AND s.business_id=biz; END IF;
   kind:=CASE WHEN TG_TABLE_NAME='bookings' AND COALESCE(n->>'flow_type','scheduling')='scheduling' AND NOT COALESCE(is_class,false) THEN 'appointment' ELSE 'booking' END;
   title:=CASE WHEN kind='appointment' THEN 'Appointment confirmed' ELSE 'Booking confirmed' END;
   detail:='View your dashboard for the schedule and customer details.';
  END IF;
 END IF;
 -- No eligible recipient: nothing to capture, and no subtransaction for the common case.
 IF NOT EXISTS(SELECT 1 FROM public.merchant_notification_recipients r WHERE r.business_id=biz AND r.enabled AND r.revoked_at IS NULL AND r.verified_at IS NOT NULL AND r.consent_version='merchant-alerts-v1' AND kind=ANY(r.events)) THEN RETURN NEW; END IF;
 -- Owner decision 2026-11-05: the merchant's write always succeeds. If an alert cannot be captured, it is skipped with a warning.
 BEGIN
  INSERT INTO public.merchant_notification_deliveries(business_id,recipient_id,channel,address,whatsapp_channel_id,consent_verified_at,event,source_table,source_id,payload)
  SELECT biz,r.id,r.channel,r.address,r.whatsapp_channel_id,r.verified_at,kind,TG_TABLE_NAME,(n->>'id')::uuid,jsonb_build_object('title',title,'reference',COALESCE(n->>'reference_code',n->>'gateway_reference',n->>'id'),'detail',detail)
  FROM public.merchant_notification_recipients r WHERE r.business_id=biz AND r.enabled AND r.revoked_at IS NULL AND r.verified_at IS NOT NULL AND r.consent_version='merchant-alerts-v1' AND kind=ANY(r.events)
  ON CONFLICT DO NOTHING;
 EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'merchant notification capture skipped for %.%: %',TG_TABLE_NAME,n->>'id',SQLSTATE;
 END;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.capture_merchant_notification() FROM PUBLIC,anon,authenticated,service_role;

-- Verify the final catalog state before committing (RELEASE_GATE_V2 §2; #1760 S16b (a)-(d)).
DO $verify_m721$
DECLARE f oid:=to_regprocedure('public.capture_merchant_notification()'); d record; trig text; src text;
BEGIN
 IF f IS NULL THEN RAISE EXCEPTION 'M721 verification FAILED: capture_merchant_notification() missing'; END IF;
 SELECT p.prosecdef,p.proconfig,p.proacl,p.proowner,p.prosrc INTO d FROM pg_proc p WHERE p.oid=f;
 IF NOT d.prosecdef OR d.proconfig IS DISTINCT FROM ARRAY['search_path=public, extensions']::text[] THEN
  RAISE EXCEPTION 'M721 verification FAILED: SECURITY DEFINER / search_path';
 END IF;
 IF d.proowner::regrole::text IS DISTINCT FROM current_setting('m721.owner',true) THEN
  RAISE EXCEPTION 'M721 verification FAILED: owner changed';
 END IF;
 IF EXISTS(SELECT 1 FROM aclexplode(COALESCE(d.proacl,acldefault('f',d.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
  OR has_function_privilege('anon',f,'EXECUTE') OR has_function_privilege('authenticated',f,'EXECUTE')
  OR has_function_privilege('service_role',f,'EXECUTE') THEN
  RAISE EXCEPTION 'M721 verification FAILED: EXECUTE granted beyond the owner';
 END IF;
 FOREACH trig IN ARRAY ARRAY['orders:merchant_order_alert','bookings:merchant_booking_alert','reservations:merchant_reservation_alert','payments:merchant_payment_alert'] LOOP
  IF NOT EXISTS(SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace ns ON ns.oid=c.relnamespace
    WHERE ns.nspname='public' AND c.relname=split_part(trig,':',1) AND t.tgname=split_part(trig,':',2)
      AND t.tgfoid=f AND t.tgenabled='O' AND NOT t.tgisinternal) THEN
   RAISE EXCEPTION 'M721 verification FAILED: trigger % missing, disabled or repointed',trig;
  END IF;
 END LOOP;
 src:=d.prosrc;
 IF position('IF n->>''status''<>''success'' OR n->>''finalization_completed_at'' IS NULL OR o->>''finalization_completed_at'' IS NOT NULL THEN RETURN NEW; END IF;' IN src)=0
  OR position('public.payment_links' IN src)=0 THEN
  RAISE EXCEPTION 'M721 verification FAILED: body is not the M721 rewrite';
 END IF;
END $verify_m721$;
COMMIT;
