-- M681: Waaiio Verify enterprise group, link, member, add-on switch, audit and notice tables (#1385 ES1, ES8, ES21, ES22, A6.4).
-- Storage only. No authority function, no route, no activation, and no change to any phase 1 or promotion object.
-- The tables live in `private` with every privilege revoked, including from service_role, so they are reachable
-- only through the versioned authority functions later addendum migrations install (the M645/M654/M655 pattern).
BEGIN;
SET LOCAL lock_timeout='5s';
DO $dependency$
DECLARE enabled_now boolean;
BEGIN
  SELECT s.enabled INTO enabled_now FROM private.genuine_rollout_state_649 s WHERE singleton FOR SHARE;
  IF NOT FOUND OR enabled_now IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'M681 requires disabled Verify rollout';
  END IF;
  IF to_regprocedure('public.svc_genuine_report_status_654(uuid,uuid,text)') IS NULL
     OR to_regprocedure('private.genuine_dashboard_access_655(uuid,uuid,boolean)') IS NULL THEN
    RAISE EXCEPTION 'M681 requires M654 report and M655 dashboard authority';
  END IF;
  IF has_table_privilege('service_role','public.genuine_reports','SELECT') THEN
    RAISE EXCEPTION 'M681 requires the scoped Verify table privileges of M645/M654';
  END IF;
END;
$dependency$;

-- ── 1. Group: one enterprise contract, created and closed by a Waaiio admin (EF1, ES1) ──
CREATE TABLE private.genuine_groups_681 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK(length(btrim(name)) BETWEEN 1 AND 120 AND name !~ '[[:cntrl:]]'),
  contract_ref text NOT NULL CHECK(length(btrim(contract_ref)) BETWEEN 1 AND 80 AND contract_ref !~ '[[:cntrl:]]'),
  status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','closed')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(isfinite(created_at)),
  closed_by uuid,
  closed_at timestamptz CHECK(isfinite(closed_at)),
  CHECK((status='closed')=(closed_at IS NOT NULL)),
  CHECK((closed_at IS NULL)=(closed_by IS NULL)),
  CHECK(closed_at IS NULL OR closed_at>=created_at)
);
COMMENT ON TABLE private.genuine_groups_681 IS
  'M681: one Waaiio Verify enterprise group per contract (#1385 EF1). Closed groups are kept for the ES24 retention window.';

-- ── 2. Contract list: the businesses the contract covers, before any link is requested (EF1) ──
CREATE TABLE private.genuine_group_contracts_681 (
  group_id uuid NOT NULL REFERENCES private.genuine_groups_681(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  added_by uuid NOT NULL,
  added_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(isfinite(added_at)),
  PRIMARY KEY (group_id,business_id)
);
CREATE INDEX genuine_group_contracts_business_681 ON private.genuine_group_contracts_681(business_id);
COMMENT ON TABLE private.genuine_group_contracts_681 IS
  'M681: businesses a Waaiio admin may send a link request to (#1385 EF1, EF2). Being listed grants no access by itself.';

-- ── 3. Group members: group staff, invited by email, with the EQ3 A roles (EF5, ES3) ──
CREATE TABLE private.genuine_group_members_681 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES private.genuine_groups_681(id) ON DELETE CASCADE,
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  invited_email text NOT NULL CHECK(
    invited_email=lower(invited_email) AND length(invited_email) BETWEEN 6 AND 254
    AND invited_email ~ '^[^[:space:][:cntrl:]@]+@[^[:space:][:cntrl:]@]+\.[^[:space:][:cntrl:]@]+$'
    AND invited_email !~ '@phone\.waaiio\.com$'),
  role text NOT NULL CHECK(role IN ('group_admin','analyst','viewer')),
  status text NOT NULL DEFAULT 'invited' CHECK(status IN ('invited','active','suspended','removed')),
  invite_token_hash text CHECK(invite_token_hash ~ '^[0-9a-f]{64}$'),
  invite_expires_at timestamptz CHECK(isfinite(invite_expires_at)),
  invited_by uuid NOT NULL,
  invited_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(isfinite(invited_at)),
  accepted_at timestamptz CHECK(isfinite(accepted_at)),
  state_changed_by uuid,
  state_changed_at timestamptz CHECK(isfinite(state_changed_at)),
  -- A live invitation always carries its single-use token and expiry; any later state has consumed or dropped it.
  CHECK((status='invited')=(invite_token_hash IS NOT NULL)),
  CHECK((invite_token_hash IS NULL)=(invite_expires_at IS NULL)),
  CHECK(status<>'active' OR accepted_at IS NOT NULL),
  CHECK(accepted_at IS NULL OR accepted_at>=invited_at),
  -- user_id is deliberately not tied to status: deleting the account sets it NULL (ES3) and the
  -- retention job then marks the row removed, so an active row must survive that moment.
  CHECK((state_changed_at IS NULL)=(state_changed_by IS NULL))
);
CREATE UNIQUE INDEX genuine_group_members_email_681 ON private.genuine_group_members_681(group_id,invited_email)
  WHERE status<>'removed';
CREATE UNIQUE INDEX genuine_group_members_user_681 ON private.genuine_group_members_681(group_id,user_id)
  WHERE status<>'removed' AND user_id IS NOT NULL;
CREATE UNIQUE INDEX genuine_group_members_token_681 ON private.genuine_group_members_681(invite_token_hash)
  WHERE invite_token_hash IS NOT NULL;
CREATE INDEX genuine_group_members_lookup_681 ON private.genuine_group_members_681(user_id,status)
  WHERE user_id IS NOT NULL;
COMMENT ON TABLE private.genuine_group_members_681 IS
  'M681: Waaiio Verify group staff (#1385 EF5, ES3, EQ3 A). Group membership never grants business membership or ownership.';

-- ── 4. Links: a brand joins a group only when its own owner approves (EF2, EF3, EQ1 A, EQ17 A) ──
CREATE TABLE private.genuine_group_links_681 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES private.genuine_groups_681(id) ON DELETE CASCADE,
  business_id uuid REFERENCES public.businesses(id) ON DELETE SET NULL,
  business_name text NOT NULL CHECK(length(btrim(business_name)) BETWEEN 1 AND 200 AND business_name !~ '[[:cntrl:]]'),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','active','declined','expired','removed')),
  -- EQ17 A: the moment of approval. Reads, files, charts, capture and payloads never go behind it.
  visible_from timestamptz CHECK(isfinite(visible_from)),
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(isfinite(requested_at)),
  expires_at timestamptz NOT NULL CHECK(isfinite(expires_at)),
  decided_by uuid,
  decided_at timestamptz CHECK(isfinite(decided_at)),
  removed_by uuid,
  removed_at timestamptz CHECK(isfinite(removed_at)),
  reason text CHECK(length(btrim(reason)) BETWEEN 1 AND 200 AND reason !~ '[[:cntrl:]]'),
  CHECK(expires_at>requested_at),
  CHECK(status<>'active' OR visible_from IS NOT NULL),
  CHECK(visible_from IS NULL OR status IN ('active','removed')),
  CHECK(visible_from IS NULL OR visible_from>=requested_at),
  CHECK(status NOT IN ('active','declined') OR decided_at IS NOT NULL),
  CHECK((decided_at IS NULL)=(decided_by IS NULL)),
  CHECK(decided_at IS NULL OR decided_at>=requested_at),
  CHECK((status='removed')=(removed_at IS NOT NULL)),
  CHECK((removed_at IS NULL)=(removed_by IS NULL)),
  CHECK(removed_at IS NULL OR removed_at>=requested_at)
);
-- EF2: a business is in at most one group at a time, and has at most one live request.
CREATE UNIQUE INDEX genuine_group_links_live_681 ON private.genuine_group_links_681(business_id)
  WHERE status IN ('pending','active') AND business_id IS NOT NULL;
CREATE INDEX genuine_group_links_group_681 ON private.genuine_group_links_681(group_id,status);
-- EQ22: a declined request may not be re-sent within 30 days; the re-send check reads this index.
CREATE INDEX genuine_group_links_decided_681 ON private.genuine_group_links_681(business_id,decided_at)
  WHERE business_id IS NOT NULL AND decided_at IS NOT NULL;
COMMENT ON TABLE private.genuine_group_links_681 IS
  'M681: a brand''s own approval of a group (#1385 EF2-EF4, EQ1 A, EQ17 A). business_name is a snapshot so a deleted business is never re-identified.';

-- ── 5. Add-on switches, set by a Waaiio admin only (EF24, ES8, EQ13 A) ──
CREATE TABLE private.genuine_group_addons_681 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Exactly one scope per switch, each tied to its own row: deleting the group or the business
  -- clears its switches, so a switch can never outlive what it applied to.
  group_id uuid REFERENCES private.genuine_groups_681(id) ON DELETE CASCADE,
  business_id uuid REFERENCES public.businesses(id) ON DELETE CASCADE,
  addon text NOT NULL CHECK(addon IN ('group_view','exports','feed','map')),
  enabled boolean NOT NULL DEFAULT false,
  set_by uuid NOT NULL,
  set_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(isfinite(set_at)),
  CHECK(num_nonnulls(group_id,business_id)=1),
  -- ES8: G is a group add-on only; X, H and M exist for a group and for a single brand.
  CHECK(group_id IS NOT NULL OR addon<>'group_view')
);
CREATE UNIQUE INDEX genuine_group_addons_group_681 ON private.genuine_group_addons_681(group_id,addon)
  WHERE group_id IS NOT NULL;
CREATE UNIQUE INDEX genuine_group_addons_business_681 ON private.genuine_group_addons_681(business_id,addon)
  WHERE business_id IS NOT NULL;
COMMENT ON TABLE private.genuine_group_addons_681 IS
  'M681: one switch per scope and add-on (#1385 EF24, ES8). A group switch covers every actively linked brand; a brand switch covers only that brand''s own use.';

-- ── 6. Global results-feed switch, a Waaiio admin kill switch (ES5, ES8, ES16) ──
CREATE TABLE private.genuine_feed_global_681 (
  singleton boolean PRIMARY KEY CHECK(singleton),
  enabled boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0),
  changed_by uuid,
  changed_at timestamptz CHECK(isfinite(changed_at)),
  CHECK((revision=0)=(changed_at IS NULL) AND (revision=0)=(changed_by IS NULL))
);
INSERT INTO private.genuine_feed_global_681(singleton,enabled) VALUES(true,false) ON CONFLICT(singleton) DO NOTHING;
COMMENT ON TABLE private.genuine_feed_global_681 IS
  'M681: the global results-feed switch (#1385 ES5, ES16). Off stops capture and sending for every scope, independently of the M649 rollout.';

-- ── 7. Group audit: every cross-business action, with the businesses it touched (ES22) ──
CREATE TABLE private.genuine_group_audit_681 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid REFERENCES private.genuine_groups_681(id) ON DELETE CASCADE,
  actor_kind text NOT NULL CHECK(actor_kind IN ('group_member','business_owner','business_admin','platform_admin','system')),
  actor_id uuid,
  action text NOT NULL CHECK(action IN (
    'group_created','group_closed','contract_added','contract_removed',
    'link_requested','link_approved','link_declined','link_expired','link_removed',
    'member_invited','member_accepted','member_role_changed','member_suspended','member_removed',
    'file_downloaded','file_backfilled',
    'endpoint_created','endpoint_rotated','endpoint_paused','endpoint_resumed','endpoint_disabled',
    'endpoint_deleted','endpoint_tested','delivery_redelivered',
    'switch_changed','feed_global_changed')),
  target_id uuid,
  business_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  created_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(isfinite(created_at)),
  CHECK((actor_kind='system')=(actor_id IS NULL)),
  CHECK(array_ndims(business_ids)<=1 AND array_position(business_ids,NULL) IS NULL AND cardinality(business_ids)<=500)
);
CREATE INDEX genuine_group_audit_group_681 ON private.genuine_group_audit_681(group_id,created_at,id);
COMMENT ON TABLE private.genuine_group_audit_681 IS
  'M681: the group-side audit trail (#1385 ES22). The brand-side rows go to public.audit_log, one per business, naming no other brand.';

-- ── 8. Group notices, shown in the group area by role (ES21, A6.2) ──
CREATE TABLE private.genuine_group_notices_681 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES private.genuine_groups_681(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN (
    'file_ready','file_failed','endpoint_paused','endpoint_disabled','delivery_backlog',
    'link_requested','link_approved','link_declined','link_expired','link_removed',
    'addon_switched_on','group_closed','member_invited','member_suspended','member_removed')),
  -- A6.2: file notices reach group admins and analysts; every other kind reaches group admins only.
  audience text NOT NULL CHECK(audience IN ('group_admin','group_admin_and_analyst')),
  business_id uuid REFERENCES public.businesses(id) ON DELETE SET NULL,
  business_name text CHECK(length(btrim(business_name)) BETWEEN 1 AND 200 AND business_name !~ '[[:cntrl:]]'),
  dataset text CHECK(dataset IN ('checks','reports','flagged_codes','promotion_attempts','promotion_claims')),
  local_date date,
  addon text CHECK(addon IN ('group_view','exports','feed','map')),
  endpoint_host text CHECK(length(btrim(endpoint_host)) BETWEEN 1 AND 253 AND endpoint_host !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK(isfinite(created_at)),
  CHECK((kind IN ('file_ready','file_failed'))=(audience='group_admin_and_analyst')),
  CHECK(kind NOT IN ('file_ready','file_failed') OR (dataset IS NOT NULL AND local_date IS NOT NULL)),
  CHECK(kind<>'addon_switched_on' OR addon IN ('exports','feed'))
);
CREATE INDEX genuine_group_notices_group_681 ON private.genuine_group_notices_681(group_id,created_at,id);
COMMENT ON TABLE private.genuine_group_notices_681 IS
  'M681: notice rows for the group area (#1385 ES21). Wording is rendered by the app from the approved Appendix W6 strings, never stored here.';

-- ── 9. No privilege for any client role, and none for service_role either: every read and write
--       goes through the versioned authority functions of later addendum migrations (A6.4). ──
DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['genuine_groups_681','genuine_group_contracts_681','genuine_group_members_681',
    'genuine_group_links_681','genuine_group_addons_681','genuine_feed_global_681','genuine_group_audit_681',
    'genuine_group_notices_681'] LOOP
    EXECUTE format('ALTER TABLE private.%I OWNER TO postgres',t);
    EXECUTE format('ALTER TABLE private.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON TABLE private.%I FROM PUBLIC,anon,authenticated,service_role',t);
  END LOOP;
END;
$tables$;
COMMIT;
