-- Waaiio Verify enterprise addendum, slice A2 (#1385 r6, build plan 7978032885, corrected 7991797933).
-- The authority layer over M681's storage, plus the SEC-005 step-up actions (ES5).
--
-- No feature is activated. Every function here refuses while the M649 rollout is off, so nothing
-- in this layer can run before the Owner switches Waaiio Verify on. The M681 tables keep every
-- privilege revoked from every role: only the svc_ wrappers below are granted, and only to
-- service_role, exactly as M645/M654/M655 do for phase 1.
--
-- No trigger is created (CQ1 = C). No phase 1 or promotion function is changed.
BEGIN;
SET LOCAL lock_timeout='5s';

-- ── 0. Dependencies: M681's storage, phase 1's authority helpers, and the step-up constraint
--       in the exact final state this migration restates (M617's drift-guard pattern). ──
DO $dependency$
DECLARE enabled_now boolean; missing text;
BEGIN
  SELECT enabled INTO enabled_now FROM private.genuine_rollout_state_649 WHERE singleton FOR SHARE;
  IF NOT FOUND OR enabled_now IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'M682 requires disabled Verify rollout';
  END IF;
  SELECT string_agg(t,', ') INTO missing FROM unnest(ARRAY[
    'genuine_groups_681','genuine_group_contracts_681','genuine_group_members_681',
    'genuine_group_links_681','genuine_group_addons_681','genuine_feed_global_681',
    'genuine_group_audit_681','genuine_group_notices_681']) AS t
   WHERE to_regclass('private.'||t) IS NULL;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'M682 requires the M681 enterprise group storage (missing: %)', missing;
  END IF;
  IF to_regprocedure('private.genuine_rc_641()') IS NULL
     OR to_regprocedure('private.genuine_rollout_locked_649()') IS NULL
     OR to_regprocedure('private.genuine_lock_brand_641(uuid)') IS NULL
     OR to_regprocedure('private.genuine_dashboard_admin_655(uuid)') IS NULL THEN
    RAISE EXCEPTION 'M682 requires the M641/M649/M655 Verify authority helpers';
  END IF;
  IF has_table_privilege('service_role','private.genuine_groups_681','SELECT') THEN
    RAISE EXCEPTION 'M682 requires the fully revoked M681 table privileges';
  END IF;
END;
$dependency$;

-- ── 1. SEC-005 step-up: the admin actions that grant or end access across businesses (ES5).
--       Restated from its final state with M617's md5 drift guard, so no other PR's values are
--       dropped. EQ1 A removed the third action of r6's prose: a Waaiio admin cannot activate a
--       link directly, only the brand's own owner approves one, so no action gates that route. ──
DO $step_up$
BEGIN
  IF md5((SELECT pg_get_constraintdef(oid) FROM pg_constraint
          WHERE conrelid='public.admin_step_up_authorizations'::regclass
            AND conname='admin_step_up_authorizations_action_type_check'))
     IS DISTINCT FROM '0c9efa7656168d41bb5d6370c61e771a' THEN
    RAISE EXCEPTION 'M682 step-up action constraint drift';
  END IF;
END $step_up$;
ALTER TABLE public.admin_step_up_authorizations DROP CONSTRAINT admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations ADD CONSTRAINT admin_step_up_authorizations_action_type_check CHECK (action_type IN (
    'payout_approve','payout_reject','payout_generate','payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject','reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension','business_status','channel_change_execute',
    'passkey_approve','passkey_remove','customer_suspension','admin_broadcast','subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout','payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve','refund_request_decide',
    'reply_topup','reply_rate_set','reply_rate_remove','delivery_tariff_create','delivery_setting_change','delivery_rider_bank_approve',
    'delivery_rider_adjust','delivery_rider_approve','delivery_refund','delivery_desk_action','late_payment_hand_close','late_payment_reclassify','late_payment_custody_correct',
    'titan_dva_test_configure','titan_dva_shop_enrollment','titan_dva_test_rollout','titan_dva_refund_reserve','titan_dva_test_authorize_held_recovery','titan_dva_test_reconcile_held','titan_dva_test_repair_confirmation',
    'genuine_group_member_invite','genuine_group_close'));

-- ── 2. Internal helpers. None is granted to any role: they run only inside the definers below,
--       which are owned by postgres. ──

-- ES22: the group-side audit row. Written inside the action that it records, never separately.
CREATE FUNCTION private.genuine_group_audit_682(p_group uuid,p_actor_kind text,p_actor uuid,p_action text,p_target uuid,p_business_ids uuid[])
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
  INSERT INTO private.genuine_group_audit_681(group_id,actor_kind,actor_id,action,target_id,business_ids)
  VALUES(p_group,p_actor_kind,p_actor,p_action,p_target,COALESCE(p_business_ids,'{}'::uuid[]))
$$;

-- ES21 / A6.2: a notice row for the group area. Wording is rendered by the app from Appendix W6.
CREATE FUNCTION private.genuine_group_notice_682(p_group uuid,p_kind text,p_business uuid,p_business_name text,p_addon text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
  INSERT INTO private.genuine_group_notices_681(group_id,kind,audience,business_id,business_name,addon)
  VALUES(p_group,p_kind,
    CASE WHEN p_kind IN ('file_ready','file_failed') THEN 'group_admin_and_analyst' ELSE 'group_admin' END,
    p_business,p_business_name,p_addon)
$$;

-- The actor's standing in one group. 'platform_admin' is returned for the admin surface only:
-- ES5 is explicit that /group never grants access because a user is a Waaiio admin, so the group
-- area's own resolver (genuine_group_scope_682) reads membership and ignores this value.
CREATE FUNCTION private.genuine_group_actor_682(p_group uuid,p_actor uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE member_role text;
BEGIN
  IF p_group IS NULL OR p_actor IS NULL THEN RETURN NULL; END IF;
  IF private.genuine_dashboard_admin_655(p_actor) THEN RETURN 'platform_admin'; END IF;
  SELECT m.role INTO member_role FROM private.genuine_group_members_681 m
    WHERE m.group_id=p_group AND m.user_id=p_actor AND m.status='active' FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN member_role;
END; $$;

-- EF5: the last active group admin may be suspended, removed or demoted only by a Waaiio admin.
CREATE FUNCTION private.genuine_group_last_admin_682(p_group uuid,p_member uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT NOT EXISTS(SELECT 1 FROM private.genuine_group_members_681 m
    WHERE m.group_id=p_group AND m.id<>p_member AND m.role='group_admin' AND m.status='active')
$$;

-- A group an action may still change: it exists and has not been closed.
CREATE FUNCTION private.genuine_group_open_682(p_group uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE group_status text;
BEGIN
  SELECT g.status INTO group_status FROM private.genuine_groups_681 g WHERE g.id=p_group FOR UPDATE;
  RETURN FOUND AND group_status='active';
END; $$;

-- ── 3. Waaiio admin actions (A6.3, role `admin` only; `support`, `finance` and `operations` have
--       no write path at all because genuine_dashboard_admin_655 admits only role `admin`). ──

-- EF1: create a group.
CREATE FUNCTION private.genuine_group_create_682(p_actor uuid,p_name text,p_contract_ref text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE new_id uuid;
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR NOT private.genuine_dashboard_admin_655(p_actor) THEN RETURN NULL; END IF;
  IF p_name IS NULL OR length(btrim(p_name)) NOT BETWEEN 1 AND 120 OR p_name ~ '[[:cntrl:]]'
     OR p_contract_ref IS NULL OR length(btrim(p_contract_ref)) NOT BETWEEN 1 AND 80 OR p_contract_ref ~ '[[:cntrl:]]' THEN
    RETURN NULL;
  END IF;
  INSERT INTO private.genuine_groups_681(name,contract_ref,created_by)
    VALUES(btrim(p_name),btrim(p_contract_ref),p_actor) RETURNING id INTO new_id;
  PERFORM private.genuine_group_audit_682(new_id,'platform_admin',p_actor,'group_created',new_id,'{}'::uuid[]);
  RETURN new_id;
END; $$;
CREATE FUNCTION public.svc_genuine_group_create_682(p_actor uuid,p_name text,p_contract_ref text)
RETURNS uuid LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_group_create_682(p_actor,p_name,p_contract_ref)
$$;

-- EF1: the contract list. A business on it has not been asked anything yet; a live link holds it.
CREATE FUNCTION private.genuine_group_contract_set_682(p_actor uuid,p_group uuid,p_business uuid,p_present boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; live_link boolean;
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR NOT private.genuine_dashboard_admin_655(p_actor)
     OR p_business IS NULL OR p_present IS NULL OR NOT private.genuine_group_open_682(p_group) THEN
    RETURN 'unavailable';
  END IF;
  b:=private.genuine_lock_brand_641(p_business);
  IF b.id IS NULL OR b.status<>'active' THEN RETURN 'unavailable'; END IF;
  IF p_present THEN
    INSERT INTO private.genuine_group_contracts_681(group_id,business_id,added_by)
      VALUES(p_group,p_business,p_actor) ON CONFLICT (group_id,business_id) DO NOTHING;
    IF NOT FOUND THEN RETURN 'already'; END IF;
    PERFORM private.genuine_group_audit_682(p_group,'platform_admin',p_actor,'contract_added',NULL,ARRAY[p_business]);
    RETURN 'added';
  END IF;
  SELECT EXISTS(SELECT 1 FROM private.genuine_group_links_681 l
    WHERE l.group_id=p_group AND l.business_id=p_business AND l.status IN ('pending','active')) INTO live_link;
  IF live_link THEN RETURN 'linked'; END IF;
  DELETE FROM private.genuine_group_contracts_681 WHERE group_id=p_group AND business_id=p_business;
  IF NOT FOUND THEN RETURN 'absent'; END IF;
  PERFORM private.genuine_group_audit_682(p_group,'platform_admin',p_actor,'contract_removed',NULL,ARRAY[p_business]);
  RETURN 'removed';
END; $$;
CREATE FUNCTION public.svc_genuine_group_contract_set_682(p_actor uuid,p_group uuid,p_business uuid,p_present boolean)
RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_group_contract_set_682(p_actor,p_group,p_business,p_present)
$$;

-- EF2 / EQ22 A: a link request lasts 14 days; a business is in at most one group at a time and has
-- at most one live request; after a decline no request may be sent to that business for 30 days.
CREATE FUNCTION private.genuine_group_link_request_682(p_actor uuid,p_group uuid,p_business uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; on_contract boolean; live_link boolean; recent_decline boolean; now_at timestamptz;
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR NOT private.genuine_dashboard_admin_655(p_actor)
     OR p_business IS NULL OR NOT private.genuine_group_open_682(p_group) THEN
    RETURN 'unavailable';
  END IF;
  b:=private.genuine_lock_brand_641(p_business);
  IF b.id IS NULL OR b.status<>'active' THEN RETURN 'unavailable'; END IF;
  SELECT EXISTS(SELECT 1 FROM private.genuine_group_contracts_681 c
    WHERE c.group_id=p_group AND c.business_id=p_business FOR SHARE) INTO on_contract;
  IF NOT on_contract THEN RETURN 'not_on_contract'; END IF;
  now_at:=clock_timestamp();
  SELECT EXISTS(SELECT 1 FROM private.genuine_group_links_681 l
    WHERE l.business_id=p_business AND l.status IN ('pending','active') FOR SHARE) INTO live_link;
  IF live_link THEN RETURN 'already'; END IF;
  SELECT EXISTS(SELECT 1 FROM private.genuine_group_links_681 l
    WHERE l.business_id=p_business AND l.status='declined' AND l.decided_at>now_at-interval '30 days' FOR SHARE) INTO recent_decline;
  IF recent_decline THEN RETURN 'declined_recently'; END IF;
  INSERT INTO private.genuine_group_links_681(group_id,business_id,business_name,requested_by,requested_at,expires_at)
    VALUES(p_group,p_business,left(btrim(COALESCE(NULLIF(btrim(b.name),''),'Business')),200),p_actor,now_at,now_at+interval '14 days');
  PERFORM private.genuine_group_audit_682(p_group,'platform_admin',p_actor,'link_requested',NULL,ARRAY[p_business]);
  PERFORM private.genuine_group_notice_682(p_group,'link_requested',p_business,left(btrim(COALESCE(NULLIF(btrim(b.name),''),'Business')),200),NULL);
  RETURN 'requested';
END; $$;
CREATE FUNCTION public.svc_genuine_group_link_request_682(p_actor uuid,p_group uuid,p_business uuid)
RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_group_link_request_682(p_actor,p_group,p_business)
$$;

-- EF1 / ES6: close a group. Live links are ended, so nothing keeps being shared after closure.
CREATE FUNCTION private.genuine_group_close_682(p_actor uuid,p_group uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE now_at timestamptz; ended uuid[];
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR NOT private.genuine_dashboard_admin_655(p_actor)
     OR NOT private.genuine_group_open_682(p_group) THEN
    RETURN 'unavailable';
  END IF;
  now_at:=clock_timestamp();
  WITH removed AS (
    UPDATE private.genuine_group_links_681 SET status='removed',removed_by=p_actor,removed_at=now_at
     WHERE group_id=p_group AND status IN ('pending','active') RETURNING business_id)
  SELECT COALESCE(array_agg(business_id) FILTER (WHERE business_id IS NOT NULL),'{}'::uuid[]) INTO ended FROM removed;
  UPDATE private.genuine_groups_681 SET status='closed',closed_by=p_actor,closed_at=now_at WHERE id=p_group;
  PERFORM private.genuine_group_audit_682(p_group,'platform_admin',p_actor,'group_closed',p_group,ended);
  PERFORM private.genuine_group_notice_682(p_group,'group_closed',NULL,NULL,NULL);
  RETURN 'closed';
END; $$;
CREATE FUNCTION public.svc_genuine_group_close_682(p_actor uuid,p_group uuid)
RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_group_close_682(p_actor,p_group)
$$;

-- ES8 / EQ13 A: one switch row per (group or brand, add-on), set by a Waaiio admin only. G is a
-- group add-on; X, H and M exist for a group and for a single brand (the M681 CHECKs hold both).
CREATE FUNCTION private.genuine_group_addon_set_682(p_actor uuid,p_group uuid,p_business uuid,p_addon text,p_enabled boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; was_enabled boolean;
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR NOT private.genuine_dashboard_admin_655(p_actor)
     OR p_enabled IS NULL OR p_addon IS NULL OR p_addon NOT IN ('group_view','exports','feed','map')
     OR (p_group IS NULL)=(p_business IS NULL)
     OR (p_group IS NULL AND p_addon='group_view') THEN
    RETURN 'unavailable';
  END IF;
  IF p_group IS NOT NULL AND NOT private.genuine_group_open_682(p_group) THEN RETURN 'unavailable'; END IF;
  IF p_business IS NOT NULL THEN
    b:=private.genuine_lock_brand_641(p_business);
    IF b.id IS NULL OR b.status<>'active' THEN RETURN 'unavailable'; END IF;
  END IF;
  SELECT a.enabled INTO was_enabled FROM private.genuine_group_addons_681 a
    WHERE a.addon=p_addon AND a.group_id IS NOT DISTINCT FROM p_group AND a.business_id IS NOT DISTINCT FROM p_business FOR UPDATE;
  IF FOUND THEN
    IF was_enabled=p_enabled THEN RETURN 'already'; END IF;
    UPDATE private.genuine_group_addons_681 SET enabled=p_enabled,set_by=p_actor,set_at=clock_timestamp()
      WHERE addon=p_addon AND group_id IS NOT DISTINCT FROM p_group AND business_id IS NOT DISTINCT FROM p_business;
  ELSE
    IF NOT p_enabled THEN RETURN 'already'; END IF;
    INSERT INTO private.genuine_group_addons_681(group_id,business_id,addon,enabled,set_by)
      VALUES(p_group,p_business,p_addon,true,p_actor);
  END IF;
  PERFORM private.genuine_group_audit_682(p_group,'platform_admin',p_actor,'switch_changed',NULL,
    CASE WHEN p_business IS NULL THEN '{}'::uuid[] ELSE ARRAY[p_business] END);
  -- EQ23 A: the group is told when its own files or feed start. The brand's own email is sent by
  -- the app from this same action's result; no brand notice row exists in the group's notice table.
  IF p_enabled AND p_group IS NOT NULL AND p_addon IN ('exports','feed') THEN
    PERFORM private.genuine_group_notice_682(p_group,'addon_switched_on',NULL,NULL,p_addon);
  END IF;
  RETURN CASE WHEN p_enabled THEN 'enabled' ELSE 'disabled' END;
END; $$;
CREATE FUNCTION public.svc_genuine_group_addon_set_682(p_actor uuid,p_group uuid,p_business uuid,p_addon text,p_enabled boolean)
RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_group_addon_set_682(p_actor,p_group,p_business,p_addon,p_enabled)
$$;

-- ES5 / ES16: the global results-feed switch. Off stops capture and sending for every scope.
CREATE FUNCTION private.genuine_feed_global_set_682(p_actor uuid,p_enabled boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE was_enabled boolean;
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR NOT private.genuine_dashboard_admin_655(p_actor) OR p_enabled IS NULL THEN
    RETURN 'unavailable';
  END IF;
  SELECT enabled INTO was_enabled FROM private.genuine_feed_global_681 WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN RETURN 'unavailable'; END IF;
  IF was_enabled=p_enabled THEN RETURN 'already'; END IF;
  UPDATE private.genuine_feed_global_681
     SET enabled=p_enabled,revision=revision+1,changed_by=p_actor,changed_at=clock_timestamp() WHERE singleton;
  PERFORM private.genuine_group_audit_682(NULL,'platform_admin',p_actor,'feed_global_changed',NULL,'{}'::uuid[]);
  RETURN CASE WHEN p_enabled THEN 'enabled' ELSE 'disabled' END;
END; $$;
CREATE FUNCTION public.svc_genuine_feed_global_set_682(p_actor uuid,p_enabled boolean)
RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_feed_global_set_682(p_actor,p_enabled)
$$;

-- ── 4. Group staff (EF1, EF5). A Waaiio admin invites the first group admin; a group admin
--       invites everyone else. The token itself is generated and hashed in Node (A6.4). ──
CREATE FUNCTION private.genuine_group_member_invite_682(p_actor uuid,p_group uuid,p_email text,p_role text,p_token_hash text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor_kind text; existing private.genuine_group_members_681%ROWTYPE; now_at timestamptz; lowered text;
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR p_email IS NULL OR p_token_hash IS NULL
     OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_role IS NULL OR p_role NOT IN ('group_admin','analyst','viewer')
     OR NOT private.genuine_group_open_682(p_group) THEN
    RETURN 'unavailable';
  END IF;
  actor_kind:=private.genuine_group_actor_682(p_group,p_actor);
  IF actor_kind IS NULL OR actor_kind NOT IN ('platform_admin','group_admin') THEN RETURN 'unavailable'; END IF;
  lowered:=lower(btrim(p_email));
  IF length(lowered) NOT BETWEEN 6 AND 254
     OR lowered !~ '^[^[:space:][:cntrl:]@]+@[^[:space:][:cntrl:]@]+\.[^[:space:][:cntrl:]@]+$'
     OR lowered ~ '@phone\.waaiio\.com$' THEN
    RETURN 'unavailable';
  END IF;
  now_at:=clock_timestamp();
  SELECT * INTO existing FROM private.genuine_group_members_681
    WHERE group_id=p_group AND invited_email=lowered AND status<>'removed' FOR UPDATE;
  IF FOUND THEN
    IF existing.status<>'invited' THEN RETURN 'already'; END IF;
    -- EF5: re-invite. A fresh single-use token replaces the old one and the clock starts again.
    UPDATE private.genuine_group_members_681
       SET role=p_role,invite_token_hash=p_token_hash,invite_expires_at=now_at+interval '7 days',
           invited_by=p_actor,invited_at=now_at,state_changed_by=p_actor,state_changed_at=now_at
     WHERE id=existing.id;
    PERFORM private.genuine_group_audit_682(p_group,
      CASE WHEN actor_kind='platform_admin' THEN 'platform_admin' ELSE 'group_member' END,
      p_actor,'member_invited',existing.id,'{}'::uuid[]);
    RETURN 're_invited';
  END IF;
  INSERT INTO private.genuine_group_members_681(group_id,invited_email,role,invite_token_hash,invite_expires_at,invited_by,invited_at)
    VALUES(p_group,lowered,p_role,p_token_hash,now_at+interval '7 days',p_actor,now_at)
    RETURNING * INTO existing;
  PERFORM private.genuine_group_audit_682(p_group,
    CASE WHEN actor_kind='platform_admin' THEN 'platform_admin' ELSE 'group_member' END,
    p_actor,'member_invited',existing.id,'{}'::uuid[]);
  PERFORM private.genuine_group_notice_682(p_group,'member_invited',NULL,NULL,NULL);
  RETURN 'invited';
END; $$;
CREATE FUNCTION public.svc_genuine_group_member_invite_682(p_actor uuid,p_group uuid,p_email text,p_role text,p_token_hash text)
RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_group_member_invite_682(p_actor,p_group,p_email,p_role,p_token_hash)
$$;

-- EF5: change a role, suspend, remove, or lift a suspension. The last active group admin may be
-- demoted, suspended or removed only by a Waaiio admin.
CREATE FUNCTION private.genuine_group_member_set_682(p_actor uuid,p_member uuid,p_role text,p_status text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE actor_kind text; m private.genuine_group_members_681%ROWTYPE; next_role text; next_status text; now_at timestamptz;
        loses_admin boolean; target_group uuid;
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR p_member IS NULL
     OR (p_role IS NULL AND p_status IS NULL)
     OR (p_role IS NOT NULL AND p_role NOT IN ('group_admin','analyst','viewer'))
     OR (p_status IS NOT NULL AND p_status NOT IN ('active','suspended','removed')) THEN
    RETURN 'unavailable';
  END IF;
  -- Lock order is group, then the member row: member_invite and close open the group and then write
  -- member rows, so locking the member first here would cycle with them.
  SELECT i.group_id INTO target_group FROM private.genuine_group_members_681 i WHERE i.id=p_member;
  IF NOT FOUND OR NOT private.genuine_group_open_682(target_group) THEN RETURN 'unavailable'; END IF;
  SELECT * INTO m FROM private.genuine_group_members_681 WHERE id=p_member FOR UPDATE;
  IF NOT FOUND OR m.status='removed' OR m.group_id<>target_group THEN RETURN 'unavailable'; END IF;
  actor_kind:=private.genuine_group_actor_682(m.group_id,p_actor);
  IF actor_kind IS NULL OR actor_kind NOT IN ('platform_admin','group_admin') THEN RETURN 'unavailable'; END IF;
  next_role:=COALESCE(p_role,m.role);
  next_status:=COALESCE(p_status,m.status);
  -- A pending invitation is withdrawn, never activated or suspended, from here.
  IF m.status='invited' AND next_status<>'removed' THEN RETURN 'unavailable'; END IF;
  loses_admin:=(m.role='group_admin' AND m.status='active' AND (next_role<>'group_admin' OR next_status<>'active'));
  IF loses_admin AND actor_kind<>'platform_admin' AND private.genuine_group_last_admin_682(m.group_id,m.id) THEN
    RETURN 'last_group_admin';
  END IF;
  IF next_role=m.role AND next_status=m.status THEN RETURN 'already'; END IF;
  now_at:=clock_timestamp();
  UPDATE private.genuine_group_members_681
     SET role=next_role,status=next_status,state_changed_by=p_actor,state_changed_at=now_at,
         invite_token_hash=CASE WHEN next_status='invited' THEN invite_token_hash ELSE NULL END,
         invite_expires_at=CASE WHEN next_status='invited' THEN invite_expires_at ELSE NULL END
   WHERE id=m.id;
  PERFORM private.genuine_group_audit_682(m.group_id,
    CASE WHEN actor_kind='platform_admin' THEN 'platform_admin' ELSE 'group_member' END,p_actor,
    CASE WHEN next_status='removed' THEN 'member_removed'
         WHEN next_status='suspended' THEN 'member_suspended'
         ELSE 'member_role_changed' END,m.id,'{}'::uuid[]);
  IF next_status IN ('removed','suspended') THEN
    PERFORM private.genuine_group_notice_682(m.group_id,
      CASE WHEN next_status='removed' THEN 'member_removed' ELSE 'member_suspended' END,NULL,NULL,NULL);
  END IF;
  RETURN next_status;
END; $$;
CREATE FUNCTION public.svc_genuine_group_member_set_682(p_actor uuid,p_member uuid,p_role text,p_status text)
RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_group_member_set_682(p_actor,p_member,p_role,p_status)
$$;

-- ES3: accepting an invitation. The token is single-use, the email must be the invited one, and
-- the group must still be open. Group membership never grants business membership or ownership.
CREATE FUNCTION private.genuine_group_invite_accept_682(p_token_hash text,p_user uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE m private.genuine_group_members_681%ROWTYPE; now_at timestamptz; taken boolean;
        target_group uuid; acct_email text;
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR p_user IS NULL
     OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN 'unavailable';
  END IF;
  -- Lock order is group, then the member or link row, then the brand, in every action: the group the
  -- invitation belongs to is read unlocked and opened before the member row is locked. group_id is
  -- never updated on a member row, so the unlocked read cannot go stale.
  SELECT i.group_id INTO target_group FROM private.genuine_group_members_681 i
   WHERE i.invite_token_hash=p_token_hash;
  IF NOT FOUND OR NOT private.genuine_group_open_682(target_group) THEN RETURN 'unavailable'; END IF;
  SELECT * INTO m FROM private.genuine_group_members_681 WHERE invite_token_hash=p_token_hash FOR UPDATE;
  IF NOT FOUND OR m.status<>'invited' OR m.group_id<>target_group THEN RETURN 'unavailable'; END IF;
  now_at:=clock_timestamp();
  IF m.invite_expires_at IS NULL OR m.invite_expires_at<=now_at THEN RETURN 'expired'; END IF;
  -- The signed-in account's OWN confirmed address must equal the invited address, case-folded. The
  -- caller is trusted for the account id and nothing else: following private.web_tender_place, this
  -- matches the auth user's own confirmed identity rather than any value passed in beside it.
  SELECT lower(btrim(u.email)) INTO acct_email FROM auth.users u
   WHERE u.id=p_user AND NULLIF(btrim(u.email),'') IS NOT NULL AND u.email_confirmed_at IS NOT NULL
   FOR SHARE;
  IF NOT FOUND THEN RETURN 'unavailable'; END IF;
  IF acct_email<>m.invited_email THEN RETURN 'wrong_email'; END IF;
  SELECT EXISTS(SELECT 1 FROM private.genuine_group_members_681 o
    WHERE o.group_id=m.group_id AND o.user_id=p_user AND o.status<>'removed' AND o.id<>m.id) INTO taken;
  IF taken THEN RETURN 'already'; END IF;
  UPDATE private.genuine_group_members_681
     SET user_id=p_user,status='active',accepted_at=now_at,invite_token_hash=NULL,invite_expires_at=NULL,
         state_changed_by=p_user,state_changed_at=now_at
   WHERE id=m.id;
  PERFORM private.genuine_group_audit_682(m.group_id,'group_member',p_user,'member_accepted',m.id,'{}'::uuid[]);
  RETURN 'accepted';
END; $$;
CREATE FUNCTION public.svc_genuine_group_invite_accept_682(p_token_hash text,p_user uuid)
RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_group_invite_accept_682(p_token_hash,p_user)
$$;

-- ── 5. The brand's own decisions (EF3, EF4). Only the brand's owner approves or declines, and the
--       owner may remove an active link at any time. genuine_dashboard_access_655 is deliberately
--       NOT reused here: its contract-or-history gate is about the genuine-check capability, and a
--       brand may be in a group for its Instant Win results alone (EF9). ──
CREATE FUNCTION private.genuine_group_link_decide_682(p_actor uuid,p_link uuid,p_approve boolean,p_reason text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE l private.genuine_group_links_681%ROWTYPE; b public.businesses%ROWTYPE; now_at timestamptz; clean_reason text;
        target_group uuid;
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR p_actor IS NULL OR p_link IS NULL OR p_approve IS NULL THEN
    RETURN 'unavailable';
  END IF;
  -- Lock order is group, then the link row, then the brand, as in every other action. Taking the
  -- link first here would cycle with a concurrent close or contract change, which open the group
  -- and then write link rows. group_id is never updated on a link, so reading it unlocked is sound.
  SELECT l2.group_id INTO target_group FROM private.genuine_group_links_681 l2 WHERE l2.id=p_link;
  IF NOT FOUND OR NOT private.genuine_group_open_682(target_group) THEN RETURN 'unavailable'; END IF;
  SELECT * INTO l FROM private.genuine_group_links_681 WHERE id=p_link FOR UPDATE;
  IF NOT FOUND OR l.status<>'pending' OR l.business_id IS NULL OR l.group_id<>target_group THEN
    RETURN 'unavailable';
  END IF;
  b:=private.genuine_lock_brand_641(l.business_id);
  IF b.id IS NULL OR b.status<>'active' OR b.owner_id IS DISTINCT FROM p_actor THEN RETURN 'unavailable'; END IF;
  now_at:=clock_timestamp();
  IF l.expires_at<=now_at THEN RETURN 'expired'; END IF;
  clean_reason:=NULLIF(btrim(COALESCE(p_reason,'')),'');
  IF clean_reason IS NOT NULL AND (length(clean_reason)>200 OR clean_reason ~ '[[:cntrl:]]') THEN RETURN 'unavailable'; END IF;
  IF p_approve THEN
    -- EQ17 A: visible-from is the moment of approval. Nothing before it is ever shown or counted.
    UPDATE private.genuine_group_links_681
       SET status='active',visible_from=now_at,decided_by=p_actor,decided_at=now_at,reason=clean_reason
     WHERE id=l.id;
  ELSE
    UPDATE private.genuine_group_links_681
       SET status='declined',decided_by=p_actor,decided_at=now_at,reason=clean_reason WHERE id=l.id;
  END IF;
  PERFORM private.genuine_group_audit_682(l.group_id,'business_owner',p_actor,
    CASE WHEN p_approve THEN 'link_approved' ELSE 'link_declined' END,l.id,ARRAY[l.business_id]);
  PERFORM private.genuine_group_notice_682(l.group_id,
    CASE WHEN p_approve THEN 'link_approved' ELSE 'link_declined' END,l.business_id,l.business_name,NULL);
  RETURN CASE WHEN p_approve THEN 'approved' ELSE 'declined' END;
END; $$;
CREATE FUNCTION public.svc_genuine_group_link_decide_682(p_actor uuid,p_link uuid,p_approve boolean,p_reason text)
RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_group_link_decide_682(p_actor,p_link,p_approve,p_reason)
$$;

-- EF4: the brand's owner, a group admin or a Waaiio admin removes an active link.
CREATE FUNCTION private.genuine_group_link_remove_682(p_actor uuid,p_link uuid,p_reason text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE l private.genuine_group_links_681%ROWTYPE; b public.businesses%ROWTYPE; actor_kind text; now_at timestamptz; clean_reason text;
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR p_actor IS NULL OR p_link IS NULL THEN RETURN 'unavailable'; END IF;
  SELECT * INTO l FROM private.genuine_group_links_681 WHERE id=p_link FOR UPDATE;
  IF NOT FOUND OR l.status NOT IN ('pending','active') THEN RETURN 'unavailable'; END IF;
  actor_kind:=private.genuine_group_actor_682(l.group_id,p_actor);
  IF actor_kind IS NOT NULL AND actor_kind NOT IN ('platform_admin','group_admin') THEN actor_kind:=NULL; END IF;
  IF actor_kind IS NULL AND l.business_id IS NOT NULL THEN
    b:=private.genuine_lock_brand_641(l.business_id);
    IF b.id IS NOT NULL AND b.status='active' AND b.owner_id=p_actor THEN actor_kind:='business_owner'; END IF;
  END IF;
  IF actor_kind IS NULL THEN RETURN 'unavailable'; END IF;
  clean_reason:=NULLIF(btrim(COALESCE(p_reason,'')),'');
  IF clean_reason IS NOT NULL AND (length(clean_reason)>200 OR clean_reason ~ '[[:cntrl:]]') THEN RETURN 'unavailable'; END IF;
  now_at:=clock_timestamp();
  UPDATE private.genuine_group_links_681
     SET status='removed',removed_by=p_actor,removed_at=now_at,reason=COALESCE(clean_reason,reason) WHERE id=l.id;
  PERFORM private.genuine_group_audit_682(l.group_id,
    CASE WHEN actor_kind='group_admin' THEN 'group_member' ELSE actor_kind END,p_actor,'link_removed',l.id,
    CASE WHEN l.business_id IS NULL THEN '{}'::uuid[] ELSE ARRAY[l.business_id] END);
  PERFORM private.genuine_group_notice_682(l.group_id,'link_removed',l.business_id,l.business_name,NULL);
  RETURN 'removed';
END; $$;
CREATE FUNCTION public.svc_genuine_group_link_remove_682(p_actor uuid,p_link uuid,p_reason text)
RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_group_link_remove_682(p_actor,p_link,p_reason)
$$;

-- ── 6. System work and the group area's scope resolver. ──

-- EF2: a request nobody answered within 14 days expires. Run by a worker, not a trigger (CQ1 = C).
CREATE FUNCTION private.genuine_group_link_expire_682(p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE expired_row record; counted integer:=0;
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN RETURN 0; END IF;
  FOR expired_row IN
    UPDATE private.genuine_group_links_681 SET status='expired'
     WHERE id IN (SELECT id FROM private.genuine_group_links_681
                   WHERE status='pending' AND expires_at<=clock_timestamp()
                   ORDER BY expires_at,id FOR UPDATE SKIP LOCKED LIMIT p_limit)
    RETURNING id,group_id,business_id,business_name
  LOOP
    PERFORM private.genuine_group_audit_682(expired_row.group_id,'system',NULL,'link_expired',expired_row.id,
      CASE WHEN expired_row.business_id IS NULL THEN '{}'::uuid[] ELSE ARRAY[expired_row.business_id] END);
    PERFORM private.genuine_group_notice_682(expired_row.group_id,'link_expired',expired_row.business_id,expired_row.business_name,NULL);
    counted:=counted+1;
  END LOOP;
  RETURN counted;
END; $$;
CREATE FUNCTION public.svc_genuine_group_link_expire_682(p_limit integer)
RETURNS integer LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_group_link_expire_682(p_limit)
$$;

-- ES2: the one scope resolver. It returns the caller's group role and exactly the businesses they
-- may read, each with its visible-from time, and nothing else. A Waaiio admin is NOT a group user
-- (ES5), a closed group resolves to its own closed state, and an unknown group is indistinguishable
-- from one the caller cannot see: both return NULL, so a route answers 404 rather than 403.
CREATE FUNCTION private.genuine_group_scope_682(p_user uuid,p_group uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE member_role text; group_status text; brands jsonb;
BEGIN
  PERFORM private.genuine_rc_641();
  IF NOT private.genuine_rollout_locked_649() OR p_user IS NULL OR p_group IS NULL THEN RETURN NULL; END IF;
  SELECT g.status INTO group_status FROM private.genuine_groups_681 g WHERE g.id=p_group FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT m.role INTO member_role FROM private.genuine_group_members_681 m
    WHERE m.group_id=p_group AND m.user_id=p_user AND m.status='active' FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('business_id',l.business_id,'visible_from',l.visible_from)
                            ORDER BY l.visible_from,l.business_id),'[]'::jsonb) INTO brands
    FROM private.genuine_group_links_681 l
   WHERE l.group_id=p_group AND l.status='active' AND l.business_id IS NOT NULL AND l.visible_from IS NOT NULL;
  RETURN jsonb_build_object('group_id',p_group,'role',member_role,'group_status',group_status,
    'businesses',CASE WHEN group_status='active' THEN brands ELSE '[]'::jsonb END);
END; $$;
CREATE FUNCTION public.svc_genuine_group_scope_682(p_user uuid,p_group uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_group_scope_682(p_user,p_group)
$$;

-- ── 7. Ownership and privileges (A6.4, DB-001, DB-002). The helpers are granted to nobody: they
--       run only inside the definers, which are owned by postgres. Each action definer and its
--       public wrapper are revoked from everyone and then granted to service_role alone, so the
--       app reaches them only through the service client, exactly as phase 1 does. ──
DO $privileges$
DECLARE sig text;
BEGIN
  FOREACH sig IN ARRAY ARRAY[
    'private.genuine_group_audit_682(uuid,text,uuid,text,uuid,uuid[])',
    'private.genuine_group_notice_682(uuid,text,uuid,text,text)',
    'private.genuine_group_actor_682(uuid,uuid)',
    'private.genuine_group_last_admin_682(uuid,uuid)',
    'private.genuine_group_open_682(uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO postgres',sig);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role',sig);
  END LOOP;
  FOREACH sig IN ARRAY ARRAY[
    'genuine_group_create_682(uuid,text,text)',
    'genuine_group_contract_set_682(uuid,uuid,uuid,boolean)',
    'genuine_group_link_request_682(uuid,uuid,uuid)',
    'genuine_group_close_682(uuid,uuid)',
    'genuine_group_addon_set_682(uuid,uuid,uuid,text,boolean)',
    'genuine_feed_global_set_682(uuid,boolean)',
    'genuine_group_member_invite_682(uuid,uuid,text,text,text)',
    'genuine_group_member_set_682(uuid,uuid,text,text)',
    'genuine_group_invite_accept_682(text,uuid)',
    'genuine_group_link_decide_682(uuid,uuid,boolean,text)',
    'genuine_group_link_remove_682(uuid,uuid,text)',
    'genuine_group_link_expire_682(integer)',
    'genuine_group_scope_682(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION private.%s OWNER TO postgres',sig);
    EXECUTE format('REVOKE ALL ON FUNCTION private.%s FROM PUBLIC,anon,authenticated,service_role',sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION private.%s TO service_role',sig);
    EXECUTE format('ALTER FUNCTION public.svc_%s OWNER TO postgres',sig);
    EXECUTE format('REVOKE ALL ON FUNCTION public.svc_%s FROM PUBLIC,anon,authenticated,service_role',sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.svc_%s TO service_role',sig);
  END LOOP;
END;
$privileges$;

COMMIT;
