-- M681 rollback is permitted only while no enterprise group data exists.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $guard$
DECLARE enabled boolean;
BEGIN
 SELECT s.enabled INTO enabled FROM private.genuine_rollout_state_649 s WHERE singleton FOR UPDATE;
 IF NOT FOUND OR enabled IS DISTINCT FROM false THEN RAISE EXCEPTION 'M681 rollback requires disabled Verify rollout'; END IF;
END; $guard$;
LOCK TABLE private.genuine_groups_681,private.genuine_group_contracts_681,private.genuine_group_members_681,
  private.genuine_group_links_681,private.genuine_group_addons_681,private.genuine_feed_global_681,
  private.genuine_group_audit_681,private.genuine_group_notices_681 IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
 IF EXISTS(SELECT 1 FROM private.genuine_groups_681)
    OR EXISTS(SELECT 1 FROM private.genuine_group_members_681)
    OR EXISTS(SELECT 1 FROM private.genuine_group_links_681)
    OR EXISTS(SELECT 1 FROM private.genuine_group_addons_681)
    OR EXISTS(SELECT 1 FROM private.genuine_group_audit_681)
    OR EXISTS(SELECT 1 FROM private.genuine_feed_global_681 WHERE enabled OR revision<>0) THEN
   RAISE EXCEPTION 'M681 rollback requires unused enterprise group storage';
 END IF;
END; $guard$;
DROP TABLE private.genuine_group_notices_681,private.genuine_group_audit_681,private.genuine_feed_global_681,
  private.genuine_group_addons_681,private.genuine_group_links_681,private.genuine_group_members_681,
  private.genuine_group_contracts_681,private.genuine_groups_681;
COMMIT;
