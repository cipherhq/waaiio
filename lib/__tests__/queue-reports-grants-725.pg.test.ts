/**
 * Migration 725: Queue and Document Share authenticated grants (#1715) — real PostgreSQL.
 *
 * Runs against a disposable Postgres (TEST_DATABASE_URL) that has no migrations,
 * like staging had no default privileges. Builds queue_entries, customer_reports
 * and next_queue_number as their final state defines them (M018 + M019 + M116 +
 * M316; the M018 owner RLS policies are unchanged since), shows the signed-in
 * role is refused before M725, applies M725 from disk, then proves:
 *   - the exact privilege sets (no UPDATE, nothing for anon),
 *   - an owner reads, adds and deletes only their own business's rows (RLS),
 *   - another business's rows are hidden, and adding or deleting them is refused,
 *   - anon is denied.
 * Fails (never skips) when REQUIRE_PG_TESTS=true and TEST_DATABASE_URL is missing.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const TEST_DB = process.env.TEST_DATABASE_URL;

if (!TEST_DB && process.env.REQUIRE_PG_TESTS === 'true') {
  throw new Error('TEST_DATABASE_URL is required — cannot skip DB tests (REQUIRE_PG_TESTS=true)');
}

function sql(query: string): string {
  if (!TEST_DB) throw new Error('TEST_DATABASE_URL not set');
  try {
    return execSync(`psql "${TEST_DB}" -v ON_ERROR_STOP=1 -t -A`, { encoding: 'utf-8', timeout: 15000, input: query }).trim();
  } catch (err: any) {
    return `ERROR: ${err.stderr || err.stdout || err.message || ''}`;
  }
}

/** Runs statements as the given role and signed-in user, in one transaction. */
function as(role: 'authenticated' | 'anon', userId: string | null, body: string): string {
  return sql(`
    BEGIN;
    SET LOCAL ROLE ${role};
    ${userId ? `SET LOCAL request.jwt.claim.sub = '${userId}';` : ''}
    ${body}
    COMMIT;
  `);
}

const describeDb = !TEST_DB ? describe.skip : describe;

const OWNER_A = '00000000-0000-0000-0000-000000725a01';
const OWNER_B = '00000000-0000-0000-0000-000000725b01';
const BIZ_A = '00000000-0000-0000-0000-000000725a10';
const BIZ_B = '00000000-0000-0000-0000-000000725b10';
const REPORT_A = '00000000-0000-0000-0000-000000725a20';
const REPORT_B = '00000000-0000-0000-0000-000000725b20';
const DENIED = /permission denied|42501/i;
const RLS_REFUSED = /row-level security|42501/i;

describeDb('Migration 725: queue_entries and customer_reports authenticated grants', () => {
  beforeAll(() => {
    const setup = sql(`
      DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF; END $$;
      DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; END $$;
      DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END $$;

      CREATE SCHEMA IF NOT EXISTS auth;
      GRANT USAGE ON SCHEMA auth TO service_role, anon, authenticated;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS UUID AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$ LANGUAGE SQL STABLE;
      CREATE OR REPLACE FUNCTION auth.role() RETURNS TEXT AS $$
        SELECT current_user::text;
      $$ LANGUAGE SQL STABLE;
      GRANT EXECUTE ON FUNCTION auth.uid(), auth.role() TO anon, authenticated, service_role;

      -- auth.users and businesses: the CI template (security-acl-tests job) already
      -- creates both (businesses.name NOT NULL, owner_id REFERENCES auth.users), so
      -- these only fill in a bare database and the seeds below fit either.
      -- The owner policies read businesses; Supabase grants authenticated SELECT on it.
      CREATE TABLE IF NOT EXISTS auth.users (id UUID PRIMARY KEY DEFAULT gen_random_uuid());
      CREATE TABLE IF NOT EXISTS public.businesses (id UUID PRIMARY KEY, owner_id UUID REFERENCES auth.users(id), name TEXT NOT NULL);
      GRANT SELECT ON public.businesses TO authenticated;

      -- This file's own tables are rebuilt on every run, so setup is re-runnable.
      DROP FUNCTION IF EXISTS public.next_queue_number(uuid);
      DROP TABLE IF EXISTS public.queue_entries, public.customer_reports;

      -- customer_reports: M018 + M116 columns, M018 policies.
      CREATE TABLE public.customer_reports (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        customer_phone TEXT NOT NULL,
        customer_name TEXT,
        title TEXT NOT NULL,
        file_path TEXT NOT NULL,
        file_url TEXT,
        status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
        sent_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        file_size integer NOT NULL DEFAULT 0,
        access_token varchar(20),
        access_count integer NOT NULL DEFAULT 0
      );
      ALTER TABLE customer_reports ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "Business owners can manage their reports" ON customer_reports FOR ALL
        USING (business_id IN (SELECT id FROM businesses WHERE owner_id = auth.uid()))
        WITH CHECK (business_id IN (SELECT id FROM businesses WHERE owner_id = auth.uid()));
      CREATE POLICY "Service role full access to reports" ON customer_reports FOR ALL
        USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');

      -- queue_entries: M018 + M019 + M316 (booking_id's FK to bookings omitted), M018 policies.
      CREATE TABLE public.queue_entries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
        customer_phone TEXT NOT NULL,
        customer_name TEXT,
        queue_number INT NOT NULL,
        queue_date DATE NOT NULL DEFAULT CURRENT_DATE,
        status VARCHAR(20) NOT NULL DEFAULT 'waiting'
          CONSTRAINT queue_entries_status_check CHECK (status IN ('waiting', 'serving', 'completed', 'no_show', 'cancelled')),
        booking_id UUID,
        checked_in_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        called_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        estimated_wait_minutes INT,
        channel VARCHAR(10) NOT NULL DEFAULT 'whatsapp' CHECK (channel IN ('whatsapp', 'web')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        priority_level VARCHAR(10) DEFAULT 'normal' CHECK (priority_level IN ('normal', 'vip', 'urgent')),
        CONSTRAINT uq_queue_entry UNIQUE (business_id, queue_date, queue_number)
      );
      ALTER TABLE queue_entries ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "Business owners can manage their queue" ON queue_entries FOR ALL
        USING (business_id IN (SELECT id FROM businesses WHERE owner_id = auth.uid()))
        WITH CHECK (business_id IN (SELECT id FROM businesses WHERE owner_id = auth.uid()));
      CREATE POLICY "Service role full access to queue" ON queue_entries FOR ALL
        USING (auth.role() = 'service_role') WITH CHECK (auth.role() = 'service_role');

      CREATE OR REPLACE FUNCTION next_queue_number(biz_id UUID) RETURNS INT LANGUAGE sql STABLE AS $$
        SELECT COALESCE(MAX(queue_number), 0) + 1 FROM queue_entries WHERE business_id = biz_id AND queue_date = CURRENT_DATE;
      $$;

      INSERT INTO auth.users (id) VALUES ('${OWNER_A}'), ('${OWNER_B}') ON CONFLICT (id) DO NOTHING;
      INSERT INTO businesses (id, owner_id, name) VALUES ('${BIZ_A}', '${OWNER_A}', 'Clinic A'), ('${BIZ_B}', '${OWNER_B}', 'Clinic B')
        ON CONFLICT (id) DO NOTHING;
      INSERT INTO queue_entries (business_id, customer_phone, queue_number, channel)
        VALUES ('${BIZ_A}', '2348000000001', 1, 'whatsapp'), ('${BIZ_B}', '2348000000009', 1, 'whatsapp');
      INSERT INTO customer_reports (id, business_id, customer_phone, title, file_path)
        VALUES ('${REPORT_A}', '${BIZ_A}', '2348000000001', 'Result A', '${BIZ_A}/a.pdf'),
               ('${REPORT_B}', '${BIZ_B}', '2348000000009', 'Result B', '${BIZ_B}/b.pdf');
    `);
    if (setup.startsWith('ERROR')) throw new Error(setup);
  });

  it('before M725 the signed-in merchant is refused (the staging defect)', () => {
    expect(as('authenticated', OWNER_A, 'SELECT count(*) FROM queue_entries;')).toMatch(DENIED);
    expect(as('authenticated', OWNER_A, 'SELECT count(*) FROM customer_reports;')).toMatch(DENIED);
  });

  it('applies migration 725 from disk, twice (idempotent)', () => {
    const migration = readFileSync(resolve(process.cwd(), 'supabase/migrations/725_queue_reports_authenticated_grants.sql'), 'utf-8');
    for (let i = 0; i < 2; i++) {
      const out = execSync(`psql "${TEST_DB}" -v ON_ERROR_STOP=1 -t -A 2>&1`, { encoding: 'utf-8', timeout: 15000, input: migration });
      expect(out).not.toMatch(/ERROR/);
    }
  });

  it('grants exactly the commands the pages and routes use', () => {
    const privs = (role: string, table: string) => sql(`
      SELECT string_agg(p, ',' ORDER BY p) FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
      WHERE has_table_privilege('${role}', 'public.${table}', p);
    `);
    expect(privs('authenticated', 'queue_entries')).toBe('INSERT,SELECT');
    expect(privs('authenticated', 'customer_reports')).toBe('DELETE,INSERT,SELECT');
    expect(privs('anon', 'queue_entries')).toBe('');
    expect(privs('anon', 'customer_reports')).toBe('');
    expect(sql(`SELECT has_function_privilege('authenticated', 'public.next_queue_number(uuid)', 'EXECUTE');`)).toBe('t');
  });

  it('queue: the owner sees only their own business and adds a walk-in', () => {
    expect(as('authenticated', OWNER_A, 'SELECT string_agg(business_id::text, \',\') FROM queue_entries;')).toContain(BIZ_A);
    expect(as('authenticated', OWNER_A, 'SELECT string_agg(business_id::text, \',\') FROM queue_entries;')).not.toContain(BIZ_B);
    const added = as('authenticated', OWNER_A, `
      INSERT INTO queue_entries (business_id, customer_phone, customer_name, queue_number, estimated_wait_minutes, channel, priority_level)
        VALUES ('${BIZ_A}', '2348000000002', 'Walk-in', next_queue_number('${BIZ_A}'), 10, 'web', 'normal')
        RETURNING queue_number;
    `);
    expect(added).not.toMatch(/ERROR/);
    expect(added).toMatch(/^2$/m);
  });

  it('queue: adding a walk-in to another business is refused', () => {
    expect(as('authenticated', OWNER_A, `
      INSERT INTO queue_entries (business_id, customer_phone, queue_number, channel) VALUES ('${BIZ_B}', '2348000000003', 99, 'web');
    `)).toMatch(RLS_REFUSED);
  });

  it('queue: the signed-in role cannot update or delete (those go through service-role routes)', () => {
    expect(as('authenticated', OWNER_A, `UPDATE queue_entries SET status = 'serving' WHERE business_id = '${BIZ_A}';`)).toMatch(DENIED);
    expect(as('authenticated', OWNER_A, `DELETE FROM queue_entries WHERE business_id = '${BIZ_A}';`)).toMatch(DENIED);
  });

  it('documents: the owner lists and uploads only for their own business', () => {
    const list = as('authenticated', OWNER_A, 'SELECT string_agg(id::text, \',\') FROM customer_reports;');
    expect(list).toContain(REPORT_A);
    expect(list).not.toContain(REPORT_B);
    const uploaded = as('authenticated', OWNER_A, `
      INSERT INTO customer_reports (business_id, customer_phone, title, file_path, file_size, status)
        VALUES ('${BIZ_A}', '2348000000001', 'Scan', '${BIZ_A}/scan.pdf', 1024, 'pending') RETURNING id;
    `);
    expect(uploaded).not.toMatch(/ERROR/);
    expect(uploaded).toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(as('authenticated', OWNER_A, `
      INSERT INTO customer_reports (business_id, customer_phone, title, file_path) VALUES ('${BIZ_B}', '2348000000009', 'X', '${BIZ_B}/x.pdf');
    `)).toMatch(RLS_REFUSED);
  });

  it('documents: the owner deletes their own document, and another business\'s document is untouched', () => {
    const deletedOther = as('authenticated', OWNER_A, `DELETE FROM customer_reports WHERE id = '${REPORT_B}' RETURNING id;`);
    expect(deletedOther).not.toMatch(/ERROR/); // the statement runs; RLS simply hides the row
    expect(deletedOther).not.toContain(REPORT_B);
    expect(sql(`SELECT count(*) FROM customer_reports WHERE id = '${REPORT_B}';`)).toBe('1');
    expect(as('authenticated', OWNER_A, `DELETE FROM customer_reports WHERE id = '${REPORT_A}' RETURNING id;`)).toContain(REPORT_A);
    expect(sql(`SELECT count(*) FROM customer_reports WHERE id = '${REPORT_A}';`)).toBe('0');
  });

  it('documents: the signed-in role cannot update (sending goes through a service-role route)', () => {
    expect(as('authenticated', OWNER_B, `UPDATE customer_reports SET status = 'sent' WHERE id = '${REPORT_B}';`)).toMatch(DENIED);
  });

  it('anon is denied on both tables', () => {
    expect(as('anon', null, 'SELECT count(*) FROM queue_entries;')).toMatch(DENIED);
    expect(as('anon', null, `INSERT INTO queue_entries (business_id, customer_phone, queue_number) VALUES ('${BIZ_A}', '1', 50);`)).toMatch(DENIED);
    expect(as('anon', null, 'SELECT count(*) FROM customer_reports;')).toMatch(DENIED);
    expect(as('anon', null, `DELETE FROM customer_reports WHERE business_id = '${BIZ_B}';`)).toMatch(DENIED);
  });
});
