-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for Migration 719 — robot alert state (#1666 slice 1).
--
-- 719 is PURELY ADDITIVE (two tables in the existing `private` schema, three functions and three
-- public wrappers; no existing object is changed), so the rollback drops them in
-- reverse dependency order. Nothing to restore.
--
-- Deploy an app version without the robot-alert route and the "stopped" cron
-- step before or with this rollback. The heartbeat and send history are lost;
-- they are only bookkeeping for the robot alerts.
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;

DROP FUNCTION IF EXISTS public.claim_robot_stopped_warning(text);
DROP FUNCTION IF EXISTS public.record_robot_heartbeat(text);
DROP FUNCTION IF EXISTS public.admit_robot_alert(text, text);
DROP FUNCTION IF EXISTS private.claim_robot_stopped_warning(text);
DROP FUNCTION IF EXISTS private.record_robot_heartbeat(text);
DROP FUNCTION IF EXISTS private.admit_robot_alert(text, text);
DROP TABLE IF EXISTS private.robot_alert_sends;
DROP TABLE IF EXISTS private.robot_heartbeats;

COMMIT;
