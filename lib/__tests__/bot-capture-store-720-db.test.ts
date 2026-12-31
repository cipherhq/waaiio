/**
 * M720 — bot capture store (#1665 r7, WhatsApp conversation tester, slice 2). Real PostgreSQL 17 on
 * the full migration replay (catalog-oracle clone). FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Proven against the live chain:
 *  - S5 final state: the table lives in the non-public app schema `private` with RLS on and no
 *    policies; anon and authenticated have no schema, table or function privilege and are denied
 *    every operation (expected-deny); service_role reaches it through SECURITY INVOKER functions
 *    with an empty search_path (no SECURITY DEFINER) and holds no UPDATE or TRUNCATE on the table.
 *  - S2: only the reserved fictional range +1 202 555 0100–0199 can be stored (function and CHECK).
 *  - S5 labels: run id (format-checked) and business id (uuid) are stored and read back.
 *  - S5 read: exact recipient match only, after a cursor and optionally since a timestamp,
 *    oldest first, at most 200 rows.
 *  - S5 retention: a write purges rows older than 7 days.
 *  - Rollback removes every object, and re-applying M720 reproduces the same catalog.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M720 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m720 = readFileSync('supabase/migrations/720_bot_capture_store.sql', 'utf8');
const rollback = readFileSync('docs/ops/720-bot-capture-store-rollback.sql', 'utf8');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function sqlError(statement: string): string {
  try { sql(statement); return ''; } catch (e) { return String((e as { stderr?: string }).stderr || e); }
}
const last = (out: string) => out.split('\n').filter(Boolean).at(-1) ?? '';
const asService = (statement: string) => sql(`SET ROLE service_role; ${statement}`).split('\n').filter(Boolean);

const RECORD_SIG = 'text,text,text,text,text,text,jsonb,jsonb,text,text,uuid';
const FUNCTIONS = [
  `private.record_bot_capture(${RECORD_SIG})`,
  'private.read_bot_captures(text,bigint,timestamptz)',
  `public.record_bot_capture(${RECORD_SIG})`,
  'public.read_bot_captures(text,bigint,timestamptz)',
] as const;
const TABLE = 'private.bot_captures';

/** A text capture for one recipient through the public wrapper, as service_role; returns its id. */
function record(recipient: string, text = 'hello'): string {
  return last(asService(`SELECT public.record_bot_capture('${recipient}', '123456', 'text', '${text}', NULL, NULL, NULL, NULL, NULL, NULL, NULL);`).join('\n'));
}

function catalogFingerprint(): string {
  return sql(`SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (
    SELECT p.oid::regprocedure::text || ':' || md5(pg_get_functiondef(p.oid)) || ':' || coalesce(p.proacl::text, '') AS x
      FROM pg_proc p WHERE p.proname IN ('record_bot_capture', 'read_bot_captures')
    UNION ALL
    SELECT c.oid::regclass::text || ':' || c.relkind::text || ':' || c.relrowsecurity || ':' || coalesce(c.relacl::text, '') FROM pg_class c
     WHERE c.relnamespace = 'private'::regnamespace AND c.relname LIKE 'bot_captures%'
    UNION ALL
    SELECT conrelid::regclass::text || ':' || conname || ':' || pg_get_constraintdef(oid) FROM pg_constraint
     WHERE conrelid = 'private.bot_captures'::regclass) s`);
}

beforeEach(() => {
  sql(`DELETE FROM ${TABLE};`);
});

describe('M720 final state (S5, S2)', () => {
  it('keeps the table in private with RLS on and no policies', () => {
    expect(sql(`SELECT relnamespace::regnamespace::text || ',' || relrowsecurity FROM pg_class WHERE oid = '${TABLE}'::regclass`)).toBe('private,true');
    expect(sql(`SELECT count(*) FROM pg_policy WHERE polrelid = '${TABLE}'::regclass`)).toBe('0');
  });

  it('gives anon and authenticated no schema, table or function privilege, and service_role only what the functions need', () => {
    for (const role of ['anon', 'authenticated']) {
      expect(sql(`SELECT has_schema_privilege('${role}', 'private', 'USAGE')`)).toBe('f');
      expect(sql(`SELECT has_table_privilege('${role}', '${TABLE}', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')`)).toBe('f');
      for (const f of FUNCTIONS) expect(sql(`SELECT has_function_privilege('${role}', '${f}', 'EXECUTE')`)).toBe('f');
    }
    expect(sql(`SELECT has_function_privilege('public', '${FUNCTIONS[2]}', 'EXECUTE')`)).toBe('f');
    for (const f of FUNCTIONS) expect(sql(`SELECT has_function_privilege('service_role', '${f}', 'EXECUTE')`)).toBe('t');
    expect(sql(`SELECT has_table_privilege('service_role', '${TABLE}', 'SELECT,INSERT,DELETE')`)).toBe('t');
    expect(sql(`SELECT has_table_privilege('service_role', '${TABLE}', 'UPDATE,TRUNCATE,REFERENCES,TRIGGER')`)).toBe('f');
  });

  it('defines every function as SECURITY INVOKER with an empty search_path', () => {
    for (const f of FUNCTIONS) {
      expect(sql(`SELECT prosecdef || ',' || array_to_string(proconfig, ';') FROM pg_proc WHERE oid = '${f}'::regprocedure`)).toBe('false,search_path=""');
    }
  });

  it('denies anon and authenticated every operation on the table and functions (expected-deny)', () => {
    record('+12025550101');
    for (const role of ['anon', 'authenticated']) {
      for (const stmt of [
        `SELECT * FROM ${TABLE}`,
        `INSERT INTO ${TABLE} (recipient, phone_number_id, message_type) VALUES ('+12025550101', '1', 'text')`,
        `UPDATE ${TABLE} SET text = 'x'`,
        `DELETE FROM ${TABLE}`,
        `TRUNCATE ${TABLE}`,
        `SELECT public.record_bot_capture('+12025550101', '1', 'text', 'x', NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
        `SELECT * FROM public.read_bot_captures('+12025550101', 0, NULL)`,
        `SELECT private.record_bot_capture('+12025550101', '1', 'text', 'x', NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
        `SELECT * FROM private.read_bot_captures('+12025550101', 0, NULL)`,
      ]) {
        expect(sqlError(`SET ROLE ${role}; ${stmt};`)).toMatch(/permission denied/);
      }
    }
    expect(sql(`SELECT count(*) || ',' || string_agg(text, ',') FROM ${TABLE}`)).toBe('1,hello');
  });

  it('refuses any recipient outside the reserved range, through the function and the table CHECK', () => {
    for (const bad of ['+12025550200', '+12025550099', '12025550101', '+2348012345678', '+1 202 555 0101', '']) {
      expect(sqlError(`SET ROLE service_role; SELECT public.record_bot_capture('${bad}', '1', 'text', 'x', NULL, NULL, NULL, NULL, NULL, NULL, NULL);`))
        .toMatch(/outside the reserved range/);
    }
    expect(sqlError(`SET ROLE service_role; SELECT public.record_bot_capture(NULL, '1', 'text', 'x', NULL, NULL, NULL, NULL, NULL, NULL, NULL);`))
      .toMatch(/outside the reserved range/);
    expect(sqlError(`INSERT INTO ${TABLE} (recipient, phone_number_id, message_type) VALUES ('+12025550200', '1', 'text')`)).toMatch(/check constraint/);
    expect(sqlError(`SET ROLE service_role; SELECT public.record_bot_capture('+12025550101', 'abc', 'text', 'x', NULL, NULL, NULL, NULL, NULL, NULL, NULL);`)).toMatch(/check constraint/);
    expect(sqlError(`SET ROLE service_role; SELECT public.record_bot_capture('+12025550101', '1', 'video', 'x', NULL, NULL, NULL, NULL, NULL, NULL, NULL);`)).toMatch(/check constraint/);
    expect(sqlError(`SET ROLE service_role; SELECT public.record_bot_capture('+12025550101', '1', 'buttons', NULL, NULL, NULL, '{"a":1}', NULL, NULL, NULL, NULL);`)).toMatch(/check constraint/);
    expect(sql(`SELECT count(*) FROM ${TABLE}`)).toBe('0');
  });

  it('accepts both ends of the reserved range', () => {
    expect(record('+12025550100')).toMatch(/^\d+$/);
    expect(record('+12025550199')).toMatch(/^\d+$/);
  });
});

describe('M720 read (S5)', () => {
  it('returns one exact recipient\u2019s rows after the cursor, oldest first, with every stored field', () => {
    const a1 = Number(record('+12025550101', 'first'));
    record('+12025550102', 'other chat');
    asService(`SELECT public.record_bot_capture('+12025550101', '123456', 'list', 'pick one', 'Head', 'Foot',
      NULL, '[{"id":"row_1","title":"Row","description":"Desc"}]', NULL, NULL, NULL);`);
    asService(`SELECT public.record_bot_capture('+12025550101', '123456', 'buttons', 'choose', NULL, NULL,
      '[{"id":"btn_yes","title":"Yes"}]', NULL, NULL, NULL, NULL);`);

    const rows = asService(`SELECT message_type || '|' || coalesce(text, '') || '|' || coalesce(header, '') || '|' || coalesce(footer, '')
      || '|' || coalesce(buttons::text, '') || '|' || coalesce(rows::text, '') FROM public.read_bot_captures('+12025550101', 0, NULL);`);
    expect(rows).toEqual([
      'text|first||||',
      'list|pick one|Head|Foot||[{"id": "row_1", "title": "Row", "description": "Desc"}]',
      'buttons|choose|||[{"id": "btn_yes", "title": "Yes"}]|',
    ]);
    expect(asService(`SELECT count(*) FROM public.read_bot_captures('+12025550101', ${a1}, NULL);`)).toEqual(['2']);
    expect(asService(`SELECT count(*) FROM public.read_bot_captures('+12025550101', NULL, NULL);`)).toEqual(['3']);
  });

  it('matches the recipient exactly, never as a pattern', () => {
    record('+12025550101');
    for (const probe of ['+1202555010%', '+1202555010_', '%', '+12025550101 ', '12025550101']) {
      expect(asService(`SELECT count(*) FROM public.read_bot_captures('${probe}', 0, NULL);`)).toEqual(['0']);
    }
  });

  it('returns at most 200 rows per read, and the next page from the last id', () => {
    sql(`INSERT INTO ${TABLE} (recipient, phone_number_id, message_type, text)
         SELECT '+12025550103', '1', 'text', 'm' || g FROM generate_series(1, 205) g;`);
    const page = asService(`SELECT max(id) || ',' || count(*) FROM public.read_bot_captures('+12025550103', 0, NULL);`)[0];
    const [maxId, count] = page.split(',');
    expect(count).toBe('200');
    expect(asService(`SELECT count(*) FROM public.read_bot_captures('+12025550103', ${maxId}, NULL);`)).toEqual(['5']);
  });
});

describe('M720 labels and since (S5)', () => {
  const BIZ = '44444444-4444-4444-8444-444444444444';

  it('stores the run id and business id and reads them back; a malformed run id or business id is refused', () => {
    asService(`SELECT public.record_bot_capture('+12025550106', '1', 'text', 'labelled', NULL, NULL, NULL, NULL, NULL, 'gh-123-1', '${BIZ}');`);
    record('+12025550106', 'unlabelled');
    expect(asService(`SELECT text || '|' || coalesce(run_id, '') || '|' || coalesce(business_id::text, '') FROM public.read_bot_captures('+12025550106', 0, NULL);`))
      .toEqual([`labelled|gh-123-1|${BIZ}`, 'unlabelled||']);
    expect(sqlError(`SET ROLE service_role; SELECT public.record_bot_capture('+12025550106', '1', 'text', 'x', NULL, NULL, NULL, NULL, NULL, 'bad run!', NULL);`)).toMatch(/check constraint/);
    expect(sqlError(`SET ROLE service_role; SELECT public.record_bot_capture('+12025550106', '1', 'text', 'x', NULL, NULL, NULL, NULL, NULL, NULL, 'not-a-uuid');`)).toMatch(/invalid input syntax for type uuid/);
    expect(sql(`SELECT count(*) FROM ${TABLE}`)).toBe('2');
  });

  it('since returns only rows captured at or after the timestamp, and combines with the cursor', () => {
    sql(`INSERT INTO ${TABLE} (recipient, phone_number_id, message_type, text, captured_at) VALUES
           ('+12025550107', '1', 'text', 'an hour ago', clock_timestamp() - interval '1 hour'),
           ('+12025550107', '1', 'text', 'a minute ago', clock_timestamp() - interval '1 minute')`);
    const nowish = record('+12025550107', 'now');
    const since = `clock_timestamp() - interval '10 minutes'`;
    expect(asService(`SELECT string_agg(text, ',' ORDER BY id) FROM public.read_bot_captures('+12025550107', 0, ${since});`)).toEqual(['a minute ago,now']);
    expect(asService(`SELECT string_agg(text, ',' ORDER BY id) FROM public.read_bot_captures('+12025550107', 0, NULL);`)).toEqual(['an hour ago,a minute ago,now']);
    expect(asService(`SELECT count(*) FROM public.read_bot_captures('+12025550107', ${nowish}, ${since});`)).toEqual(['0']);
  });
});

describe('M720 retention (S5)', () => {
  it('purges rows older than 7 days on the next write, and keeps younger ones', () => {
    sql(`INSERT INTO ${TABLE} (recipient, phone_number_id, message_type, text, captured_at) VALUES
           ('+12025550104', '1', 'text', 'old', clock_timestamp() - interval '8 days'),
           ('+12025550105', '1', 'text', 'six days', clock_timestamp() - interval '6 days')`);
    record('+12025550101', 'new');
    expect(sql(`SELECT string_agg(text, ',' ORDER BY id) FROM ${TABLE}`)).toBe('six days,new');
  });
});

describe('M720 rollback', () => {
  it('removes every object, and re-applying M720 reproduces the same catalog', () => {
    const before = catalogFingerprint();
    sql(rollback);
    expect(sql(`SELECT count(*) FROM pg_class WHERE relnamespace = 'private'::regnamespace AND relname LIKE 'bot_captures%'`)).toBe('0');
    expect(sql(`SELECT count(*) FROM pg_proc WHERE proname IN ('record_bot_capture', 'read_bot_captures')`)).toBe('0');
    sql(m720);
    expect(catalogFingerprint()).toBe(before);
  });
});
