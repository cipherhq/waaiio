-- ════════════════════════════════════════════════════════════════════════════
-- Migration 719: robot alert state (#1666 r5, live app robot, slice 1).
--
-- Requirements: S1 (production bookkeeping for the shared robot-alert route only,
-- in private tables: one heartbeat row per robot, one row per alert sent, robot
-- names limited by CHECK, send rows older than 30 days purged, inert until the
-- route ships), S2 (RLS on, no policies, no anon/authenticated grants: service
-- role only), S3 (no SECURITY DEFINER), S11 (d) send cap of 3 per robot per
-- rolling 24 hours that holds across separate serverless calls, (e) the
-- "stopped" warning is claimed once per silent gap, live robot only.
-- CTO C1 = B (2026-12-29): private table, not platform_settings.
-- Build note 1 (r5 review): admission locks the robot's row before it counts,
-- so concurrent calls cannot both pass the cap.
--
-- PURELY ADDITIVE and INERT: two tables, three functions and their
-- service_role-only public wrappers. No existing object is changed. Nothing calls
-- these functions until the alert route (slice 2) is deployed.
--
-- §1 Schema check: existing `private` (service_role USAGE only).
-- §2 robot_heartbeats: one row per robot (seeded), last_heartbeat_at, stopped_warned_for.
-- §3 robot_alert_sends: one row per admitted send (robot, kind, sent_at).
-- §4 admit_robot_alert(robot, kind): lock, purge >30 days, count 24 h, insert if < 3.
-- §5 record_robot_heartbeat(robot): live-robot only.
-- §6 claim_robot_stopped_warning(robot): once per gap, > 30 h silent, live-robot only.
-- §7 Public SECURITY INVOKER wrappers for .rpc(), service_role only.
-- §8 Contract verification (DB-002: SECURITY INVOKER + search_path=''; DB-003: RLS).
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Schema: the existing app schema `private` (USAGE for service_role only,
--     not exposed to PostgREST, and read by the Release V3 catalog gate). A new
--     schema would sit outside that gate's schema list, so none is created.
-- ════════════════════════════════════════════════════════════════════════════
DO $$
BEGIN
  IF has_schema_privilege('anon', 'private', 'USAGE')
     OR has_schema_privilege('authenticated', 'private', 'USAGE')
     OR NOT has_schema_privilege('service_role', 'private', 'USAGE') THEN
    RAISE EXCEPTION 'M719 requires schema private with USAGE for service_role only';
  END IF;
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §2. Heartbeat: one row per robot. The row is also the lock that serializes
--     each robot's send admissions (§4). stopped_warned_for holds the heartbeat
--     value a "stopped" warning was already sent for (§6).
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE private.robot_heartbeats (
  robot              text PRIMARY KEY CHECK (robot IN ('live-robot', 'convo-tester')),
  last_heartbeat_at  timestamptz CHECK (last_heartbeat_at IS NULL OR pg_catalog.isfinite(last_heartbeat_at)),
  stopped_warned_for timestamptz,
  -- A warning is only ever recorded for a heartbeat that existed, never a later one.
  CONSTRAINT robot_heartbeats_warned_not_ahead
    CHECK (stopped_warned_for IS NULL OR (last_heartbeat_at IS NOT NULL AND stopped_warned_for <= last_heartbeat_at)),
  -- The conversation tester sends no heartbeat (#1665 runs only after releases).
  CONSTRAINT robot_heartbeats_live_robot_only
    CHECK (robot = 'live-robot' OR (last_heartbeat_at IS NULL AND stopped_warned_for IS NULL))
);

INSERT INTO private.robot_heartbeats (robot) VALUES ('live-robot'), ('convo-tester');

ALTER TABLE private.robot_heartbeats ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.robot_heartbeats FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, UPDATE ON TABLE private.robot_heartbeats TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §3. Send log: one row per admitted WhatsApp alert. No phone number, no text.
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE private.robot_alert_sends (
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  robot   text NOT NULL REFERENCES private.robot_heartbeats(robot),
  kind    text NOT NULL CHECK (kind IN ('failed', 'stopped')),
  sent_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp() CHECK (pg_catalog.isfinite(sent_at)),
  CONSTRAINT robot_alert_sends_stopped_live_only CHECK (kind = 'failed' OR robot = 'live-robot')
);
CREATE INDEX robot_alert_sends_robot_sent_at ON private.robot_alert_sends (robot, sent_at);

ALTER TABLE private.robot_alert_sends ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.robot_alert_sends FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON TABLE private.robot_alert_sends TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §4. Admission. Locks the robot's heartbeat row, purges that robot's send rows
--     older than 30 days, then admits only while fewer than 3 sends were made in
--     the last 24 hours. true = send now (row recorded); false = capped.
--     Under READ COMMITTED each statement after the lock sees the previous lock
--     holder's committed insert, so the cap holds for concurrent callers.
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION private.admit_robot_alert(p_robot text, p_kind text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_robot IS NULL OR p_robot NOT IN ('live-robot', 'convo-tester')
     OR p_kind IS NULL OR p_kind <> 'failed' THEN
    RAISE EXCEPTION 'Invalid robot alert admission' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM private.robot_heartbeats WHERE robot = p_robot FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown robot' USING ERRCODE = '22023';
  END IF;

  DELETE FROM private.robot_alert_sends
   WHERE robot = p_robot AND sent_at < pg_catalog.clock_timestamp() - interval '30 days';

  SELECT pg_catalog.count(*) INTO v_count
    FROM private.robot_alert_sends
   WHERE robot = p_robot AND sent_at > pg_catalog.clock_timestamp() - interval '24 hours';

  IF v_count >= 3 THEN
    RETURN false;
  END IF;

  INSERT INTO private.robot_alert_sends (robot, kind) VALUES (p_robot, p_kind);
  RETURN true;
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §5. Heartbeat: live robot only. The time is the database's, never the caller's.
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION private.record_robot_heartbeat(p_robot text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF p_robot IS NULL OR p_robot <> 'live-robot' THEN
    RAISE EXCEPTION 'Heartbeat is accepted for the live robot only' USING ERRCODE = '22023';
  END IF;

  UPDATE private.robot_heartbeats
     SET last_heartbeat_at = pg_catalog.clock_timestamp()
   WHERE robot = p_robot;

  RETURN FOUND;
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §6. "Stopped" claim: live robot only. Returns the silent heartbeat's time when
--     a warning is due now, and records it so the same gap is never warned twice;
--     NULL otherwise. Due = a heartbeat exists, it is older than 30 hours, this
--     heartbeat was not already warned for, and the send cap admits it. A robot
--     that has never reported is not watched yet (the watch arms on the first
--     heartbeat), so nothing is sent before go-live.
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION private.claim_robot_stopped_warning(p_robot text)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_last   timestamptz;
  v_warned timestamptz;
  v_count  integer;
BEGIN
  IF p_robot IS NULL OR p_robot <> 'live-robot' THEN
    RAISE EXCEPTION 'Stopped check is for the live robot only' USING ERRCODE = '22023';
  END IF;

  SELECT last_heartbeat_at, stopped_warned_for INTO v_last, v_warned
    FROM private.robot_heartbeats
   WHERE robot = p_robot
     FOR UPDATE;

  IF v_last IS NULL
     OR v_last > pg_catalog.clock_timestamp() - interval '30 hours'
     OR v_warned IS NOT DISTINCT FROM v_last THEN
    RETURN NULL;
  END IF;

  DELETE FROM private.robot_alert_sends
   WHERE robot = p_robot AND sent_at < pg_catalog.clock_timestamp() - interval '30 days';

  SELECT pg_catalog.count(*) INTO v_count
    FROM private.robot_alert_sends
   WHERE robot = p_robot AND sent_at > pg_catalog.clock_timestamp() - interval '24 hours';

  IF v_count >= 3 THEN
    RETURN NULL;
  END IF;

  UPDATE private.robot_heartbeats SET stopped_warned_for = v_last WHERE robot = p_robot;
  INSERT INTO private.robot_alert_sends (robot, kind) VALUES (p_robot, 'stopped');
  RETURN v_last;
END;
$$;

REVOKE ALL ON FUNCTION private.admit_robot_alert(text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.record_robot_heartbeat(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.claim_robot_stopped_warning(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.admit_robot_alert(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION private.record_robot_heartbeat(text) TO service_role;
GRANT EXECUTE ON FUNCTION private.claim_robot_stopped_warning(text) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §7. Public wrappers so the server client can call them with .rpc().
--     SECURITY INVOKER: they run as service_role and add no privilege.
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION public.admit_robot_alert(p_robot text, p_kind text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT private.admit_robot_alert(p_robot, p_kind);
$$;
CREATE FUNCTION public.record_robot_heartbeat(p_robot text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT private.record_robot_heartbeat(p_robot);
$$;
CREATE FUNCTION public.claim_robot_stopped_warning(p_robot text)
RETURNS timestamptz LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT private.claim_robot_stopped_warning(p_robot);
$$;

REVOKE ALL ON FUNCTION public.admit_robot_alert(text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.record_robot_heartbeat(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.claim_robot_stopped_warning(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admit_robot_alert(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_robot_heartbeat(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_robot_stopped_warning(text) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §8. Contract verification.
-- ════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  v_fn  text;
  v_tbl text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'private.admit_robot_alert(text,text)',
    'private.record_robot_heartbeat(text)',
    'private.claim_robot_stopped_warning(text)',
    'public.admit_robot_alert(text,text)',
    'public.record_robot_heartbeat(text)',
    'public.claim_robot_stopped_warning(text)'
  ] LOOP
    IF has_function_privilege('anon', v_fn, 'EXECUTE')
       OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'M719: unexpected grants on %', v_fn;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc
       WHERE oid = v_fn::regprocedure
         AND (prosecdef OR proconfig IS DISTINCT FROM ARRAY['search_path=""'])
    ) THEN
      RAISE EXCEPTION 'M719: % must be SECURITY INVOKER with search_path=''''', v_fn;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY ARRAY['private.robot_heartbeats', 'private.robot_alert_sends'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = v_tbl::regclass) THEN
      RAISE EXCEPTION 'M719: RLS must be on for %', v_tbl;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = v_tbl::regclass) THEN
      RAISE EXCEPTION 'M719: % must have no policies', v_tbl;
    END IF;
    IF has_table_privilege('anon', v_tbl, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_table_privilege('authenticated', v_tbl, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION 'M719: app roles must have no privilege on %', v_tbl;
    END IF;
  END LOOP;

END;
$$;

COMMIT;
