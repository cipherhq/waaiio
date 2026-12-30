/**
 * M719 — robot alert state (#1666 r5, live app robot, slice 1). Real PostgreSQL 17 on the full
 * migration replay (catalog-oracle clone). FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Proven against the live chain:
 *  - S1/S2 catalog: both tables live in the non-public app schema `private` with RLS on and no
 *    policies; anon and authenticated have no schema, table or function privilege and are denied
 *    every operation; service_role reaches them only through SECURITY INVOKER functions with an
 *    empty search_path (S3: no SECURITY DEFINER); CHECK refuses any robot name but the two.
 *  - S11(d) send cap: 3 per robot per rolling 24 hours, counted in the table, so it holds across
 *    separate database sessions; parallel admissions from separate sessions admit exactly 3
 *    (row lock before count, r5 build note 1); each robot has its own cap; send rows older than
 *    30 days are purged.
 *  - F7/S11(e): heartbeat is live-robot only; the "stopped" claim fires once per silent gap of more
 *    than 30 hours, never for a robot that has not reported yet, never for the conversation tester,
 *    and not when the cap is spent.
 *  - The migration never touches platform_settings (CTO C1 = B), and its rollback removes every
 *    object, after which re-applying it reproduces the same catalog.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M719 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m719 = readFileSync('supabase/migrations/719_robot_alert_state.sql', 'utf8');
const rollback = readFileSync('docs/ops/719-robot-alert-state-rollback.sql', 'utf8');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function sqlError(statement: string): string {
  try { sql(statement); return ''; } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}
const last = (out: string) => out.split('\n').filter(Boolean).at(-1) ?? '';
const asService = (statement: string) => last(sql(`SET ROLE service_role; ${statement}`));

/** One psql session, named so pg_stat_activity can find it. Resolves with its exit code and last output line. */
function session(statement: string, appName: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise(resolve => {
    const p = spawn('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
      stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PGAPPNAME: appName },
    });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('close', code => resolve({ code, out: last(out.trim()), err }));
    p.stdin.end(statement);
  });
}

/** One separate psql session per call, started together, so nothing is shared but the database. */
async function parallelSessions(statement: string, n: number, appName: string): Promise<string[]> {
  const results = await Promise.all(Array.from({ length: n }, () => session(statement, appName)));
  const failed = results.find(r => r.code !== 0);
  if (failed) throw new Error(failed.err);
  return results.map(r => r.out);
}

/** Polls until the query returns the expected value; fails the test after 30 seconds. */
async function waitFor(query: string, expected: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const got = sql(query);
    if (got === expected) return;
    if (Date.now() > deadline) throw new Error(`waited 30s for ${expected}, last saw ${got}: ${query}`);
    await new Promise(r => setTimeout(r, 50));
  }
}

const FUNCTIONS = [
  'private.admit_robot_alert(text,text)',
  'private.record_robot_heartbeat(text)',
  'private.claim_robot_stopped_warning(text)',
  'public.admit_robot_alert(text,text)',
  'public.record_robot_heartbeat(text)',
  'public.claim_robot_stopped_warning(text)',
] as const;
const TABLES = ['private.robot_heartbeats', 'private.robot_alert_sends'] as const;

function catalogFingerprint(): string {
  return sql(`SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (
    SELECT p.oid::regprocedure::text || ':' || md5(pg_get_functiondef(p.oid)) || ':' || coalesce(p.proacl::text, '') AS x
      FROM pg_proc p WHERE p.oid IN ('private.admit_robot_alert(text,text)'::regprocedure, 'private.record_robot_heartbeat(text)'::regprocedure,
                      'private.claim_robot_stopped_warning(text)'::regprocedure)
         OR p.oid IN ('public.admit_robot_alert(text,text)'::regprocedure, 'public.record_robot_heartbeat(text)'::regprocedure,
                      'public.claim_robot_stopped_warning(text)'::regprocedure)
    UNION ALL
    SELECT c.oid::regclass::text || ':' || c.relrowsecurity || ':' || coalesce(c.relacl::text, '') FROM pg_class c
     WHERE c.relnamespace = 'private'::regnamespace AND c.relname LIKE 'robot%'
    UNION ALL
    SELECT conrelid::regclass::text || ':' || conname || ':' || pg_get_constraintdef(oid) FROM pg_constraint
     WHERE connamespace = 'private'::regnamespace AND conrelid::regclass::text LIKE 'private.robot%') s`);
}

beforeEach(() => {
  sql(`DELETE FROM private.robot_alert_sends;
       UPDATE private.robot_heartbeats SET last_heartbeat_at = NULL, stopped_warned_for = NULL;`);
});

describe('M719 catalog (S1, S2, S3)', () => {
  it('keeps both tables in private with RLS on, no policies, and the two robots seeded', () => {
    for (const t of TABLES) {
      expect(sql(`SELECT relnamespace::regnamespace::text || ',' || relrowsecurity FROM pg_class WHERE oid = '${t}'::regclass`)).toBe('private,true');
      expect(sql(`SELECT count(*) FROM pg_policy WHERE polrelid = '${t}'::regclass`)).toBe('0');
    }
    expect(sql(`SELECT string_agg(robot, ',' ORDER BY robot) FROM private.robot_heartbeats`)).toBe('convo-tester,live-robot');
  });

  it('gives anon and authenticated no schema, table or function privilege, and service_role only what the functions need', () => {
    for (const role of ['anon', 'authenticated']) {
      expect(sql(`SELECT has_schema_privilege('${role}', 'private', 'USAGE')`)).toBe('f');
      for (const t of TABLES) {
        expect(sql(`SELECT has_table_privilege('${role}', '${t}', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')`)).toBe('f');
      }
      for (const f of FUNCTIONS) expect(sql(`SELECT has_function_privilege('${role}', '${f}', 'EXECUTE')`)).toBe('f');
    }
    expect(sql(`SELECT has_schema_privilege('service_role', 'private', 'USAGE')`)).toBe('t');
    for (const f of FUNCTIONS) expect(sql(`SELECT has_function_privilege('service_role', '${f}', 'EXECUTE')`)).toBe('t');
    expect(sql(`SELECT has_table_privilege('service_role', 'private.robot_heartbeats', 'INSERT,DELETE,TRUNCATE')`)).toBe('f');
    expect(sql(`SELECT has_table_privilege('service_role', 'private.robot_alert_sends', 'UPDATE,TRUNCATE')`)).toBe('f');
  });

  it('defines every function as SECURITY INVOKER with an empty search_path', () => {
    for (const f of FUNCTIONS) {
      expect(sql(`SELECT prosecdef || ',' || array_to_string(proconfig, ';') FROM pg_proc WHERE oid = '${f}'::regprocedure`)).toBe('false,search_path=""');
    }
  });

  it('denies anon and authenticated every operation on the tables and functions', () => {
    for (const role of ['anon', 'authenticated']) {
      for (const stmt of [
        'SELECT * FROM private.robot_heartbeats',
        "INSERT INTO private.robot_alert_sends (robot, kind) VALUES ('live-robot', 'failed')",
        "UPDATE private.robot_heartbeats SET last_heartbeat_at = now()",
        'DELETE FROM private.robot_alert_sends',
        "SELECT public.admit_robot_alert('live-robot', 'failed')",
        "SELECT public.record_robot_heartbeat('live-robot')",
        "SELECT public.claim_robot_stopped_warning('live-robot')",
      ]) {
        expect(sqlError(`SET ROLE ${role}; ${stmt};`)).toMatch(/permission denied/);
      }
    }
    expect(sql('SELECT count(*) FROM private.robot_alert_sends')).toBe('0');
  });

  it('refuses any robot name but live-robot and convo-tester, and a heartbeat on the conversation tester', () => {
    expect(sqlError(`INSERT INTO private.robot_heartbeats (robot) VALUES ('other-robot')`)).toMatch(/check constraint/);
    expect(sqlError(`INSERT INTO private.robot_alert_sends (robot, kind) VALUES ('other-robot', 'failed')`)).toMatch(/check constraint|foreign key/);
    expect(sqlError(`INSERT INTO private.robot_alert_sends (robot, kind) VALUES ('convo-tester', 'stopped')`)).toMatch(/check constraint/);
    expect(sqlError(`UPDATE private.robot_heartbeats SET last_heartbeat_at = now() WHERE robot = 'convo-tester'`)).toMatch(/check constraint/);
  });

  it('never reads or writes platform_settings (CTO C1 = B)', () => {
    const code = m719.split('\n').map(line => line.replace(/--.*$/, '')).join('\n');
    expect(code).not.toMatch(/platform_settings/);
  });
});

describe('M719 send cap (S11 d)', () => {
  it('admits 3 sends per robot in a rolling 24 hours across separate sessions, then refuses', () => {
    const results = [1, 2, 3, 4, 5].map(() => asService(`SELECT public.admit_robot_alert('live-robot', 'failed')`));
    expect(results).toEqual(['t', 't', 't', 'f', 'f']);
    expect(sql(`SELECT count(*) FROM private.robot_alert_sends WHERE robot = 'live-robot'`)).toBe('3');
  });

  it('admits exactly 3 of 8 admissions that all start while another session holds the heartbeat row (row lock before count)', async () => {
    // Deterministic race (#1685 reviewer A P3): a holder session takes the live robot's heartbeat row lock, then all 8
    // admissions start and are seen waiting on a lock before the holder lets go. With the function's FOR UPDATE each
    // admission waits before it counts, so they run one at a time and exactly 3 are admitted. Without it, every
    // admission counts 0 first and then waits only at its insert (the foreign key check), so all 8 would be admitted.
    const holder = session(`BEGIN;
      SELECT 1 FROM private.robot_heartbeats WHERE robot = 'live-robot' FOR UPDATE;
      SELECT pg_sleep(120);
      COMMIT;`, 'm719-holder');
    const stopAll = () => sql(`SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE application_name IN ('m719-holder', 'm719-racer')`);
    try {
      await waitFor(`SELECT count(*) FROM pg_stat_activity WHERE application_name = 'm719-holder' AND wait_event = 'PgSleep'`, '1');
      const racers = parallelSessions(`SET ROLE service_role; SELECT public.admit_robot_alert('live-robot', 'failed');`, 8, 'm719-racer');
      await waitFor(`SELECT count(*) FROM pg_stat_activity WHERE application_name = 'm719-racer' AND wait_event_type = 'Lock'`, '8');
      expect(sql(`SELECT count(*) FROM private.robot_alert_sends`)).toBe('0');
      // Cancelling the holder's sleep aborts its transaction, which releases the row lock.
      sql(`SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE application_name = 'm719-holder'`);
      expect((await holder).code).not.toBe(0);
      const out = await racers;
      expect(out.filter(v => v === 't')).toHaveLength(3);
      expect(out.filter(v => v === 'f')).toHaveLength(5);
      expect(sql(`SELECT count(*) FROM private.robot_alert_sends`)).toBe('3');
    } finally {
      stopAll(); // a failed run never leaves the 120-second holder or a waiting admission behind
    }
  }, 90_000);

  it('keeps a separate cap per robot', () => {
    for (let i = 0; i < 3; i++) asService(`SELECT public.admit_robot_alert('convo-tester', 'failed')`);
    expect(asService(`SELECT public.admit_robot_alert('convo-tester', 'failed')`)).toBe('f');
    expect(asService(`SELECT public.admit_robot_alert('live-robot', 'failed')`)).toBe('t');
  });

  it('counts only the last 24 hours, and purges that robot\u2019s rows older than 30 days', () => {
    sql(`INSERT INTO private.robot_alert_sends (robot, kind, sent_at) VALUES
           ('live-robot', 'failed', now() - interval '25 hours'),
           ('live-robot', 'failed', now() - interval '26 hours'),
           ('live-robot', 'failed', now() - interval '29 days'),
           ('live-robot', 'failed', now() - interval '31 days'),
           ('convo-tester', 'failed', now() - interval '31 days')`);
    expect(asService(`SELECT public.admit_robot_alert('live-robot', 'failed')`)).toBe('t');
    expect(sql(`SELECT count(*) FROM private.robot_alert_sends WHERE robot = 'live-robot'`)).toBe('4');
    expect(sql(`SELECT count(*) FROM private.robot_alert_sends WHERE sent_at < now() - interval '30 days' AND robot = 'live-robot'`)).toBe('0');
    expect(sql(`SELECT count(*) FROM private.robot_alert_sends WHERE robot = 'convo-tester'`)).toBe('1');
  });

  it('refuses an unknown robot, a missing robot and any kind but failed, writing nothing', () => {
    for (const args of [`'other-robot', 'failed'`, `NULL, 'failed'`, `'live-robot', 'stopped'`, `'live-robot', NULL`]) {
      expect(sqlError(`SET ROLE service_role; SELECT public.admit_robot_alert(${args});`)).toMatch(/Invalid robot alert admission/);
    }
    expect(sql('SELECT count(*) FROM private.robot_alert_sends')).toBe('0');
  });
});

describe('M719 heartbeat and stopped claim (F7, S11 e)', () => {
  it('records a heartbeat for the live robot only, at database time', () => {
    expect(asService(`SELECT public.record_robot_heartbeat('live-robot')`)).toBe('t');
    expect(sql(`SELECT last_heartbeat_at > now() - interval '1 minute' FROM private.robot_heartbeats WHERE robot = 'live-robot'`)).toBe('t');
    expect(sqlError(`SET ROLE service_role; SELECT public.record_robot_heartbeat('convo-tester');`)).toMatch(/live robot only/);
    expect(sql(`SELECT last_heartbeat_at IS NULL FROM private.robot_heartbeats WHERE robot = 'convo-tester'`)).toBe('t');
  });

  it('sends nothing for a robot that has never reported, or whose heartbeat is fresh', () => {
    expect(asService(`SELECT public.claim_robot_stopped_warning('live-robot') IS NULL`)).toBe('t');
    sql(`UPDATE private.robot_heartbeats SET last_heartbeat_at = now() - interval '29 hours' WHERE robot = 'live-robot'`);
    expect(asService(`SELECT public.claim_robot_stopped_warning('live-robot') IS NULL`)).toBe('t');
    expect(sql('SELECT count(*) FROM private.robot_alert_sends')).toBe('0');
  });

  it('claims one warning per silent gap over 30 hours, and arms again after the next heartbeat', () => {
    sql(`UPDATE private.robot_heartbeats SET last_heartbeat_at = now() - interval '50 hours' WHERE robot = 'live-robot'`);
    const gap = sql(`SELECT last_heartbeat_at FROM private.robot_heartbeats WHERE robot = 'live-robot'`);
    expect(asService(`SELECT public.claim_robot_stopped_warning('live-robot') = '${gap}'::timestamptz`)).toBe('t');
    expect(asService(`SELECT public.claim_robot_stopped_warning('live-robot') IS NULL`)).toBe('t');
    expect(sql(`SELECT kind || ',' || count(*) FROM private.robot_alert_sends GROUP BY kind`)).toBe('stopped,1');

    // A later run reports in and then goes quiet again: a new gap, warned once more.
    sql(`UPDATE private.robot_heartbeats SET last_heartbeat_at = now() - interval '35 hours' WHERE robot = 'live-robot'`);
    expect(asService(`SELECT public.claim_robot_stopped_warning('live-robot') IS NOT NULL`)).toBe('t');
    expect(sql(`SELECT count(*) FROM private.robot_alert_sends WHERE kind = 'stopped'`)).toBe('2');
  });

  it('sends nothing once a run reports in again after a warned gap', () => {
    sql(`UPDATE private.robot_heartbeats SET last_heartbeat_at = now() - interval '31 hours' WHERE robot = 'live-robot'`);
    expect(asService(`SELECT public.claim_robot_stopped_warning('live-robot') IS NOT NULL`)).toBe('t');
    asService(`SELECT public.record_robot_heartbeat('live-robot')`);
    expect(asService(`SELECT public.claim_robot_stopped_warning('live-robot') IS NULL`)).toBe('t');
    expect(sql(`SELECT count(*) FROM private.robot_alert_sends`)).toBe('1');
  });

  it('never checks the conversation tester', () => {
    expect(sqlError(`SET ROLE service_role; SELECT public.claim_robot_stopped_warning('convo-tester');`)).toMatch(/live robot only/);
  });

  it('does not claim (or mark the gap) when the cap is spent', () => {
    for (let i = 0; i < 3; i++) asService(`SELECT public.admit_robot_alert('live-robot', 'failed')`);
    sql(`UPDATE private.robot_heartbeats SET last_heartbeat_at = now() - interval '31 hours' WHERE robot = 'live-robot'`);
    expect(asService(`SELECT public.claim_robot_stopped_warning('live-robot') IS NULL`)).toBe('t');
    expect(sql(`SELECT stopped_warned_for IS NULL FROM private.robot_heartbeats WHERE robot = 'live-robot'`)).toBe('t');
  });
});

describe('M719 rollback', () => {
  it('removes every object, and re-applying M719 reproduces the same catalog', () => {
    const before = catalogFingerprint();
    sql(rollback);
    expect(sql(`SELECT count(*) FROM pg_class WHERE relnamespace = 'private'::regnamespace AND relname LIKE 'robot%'`)).toBe('0');
    expect(sql(`SELECT count(*) FROM pg_proc WHERE proname IN ('admit_robot_alert', 'record_robot_heartbeat', 'claim_robot_stopped_warning')`)).toBe('0');
    sql(m719);
    expect(catalogFingerprint()).toBe(before);
  });
});
