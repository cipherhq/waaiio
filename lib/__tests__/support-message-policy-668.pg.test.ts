/** M668 support-message policies on the full disposable release oracle. */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.SUPPORT_MESSAGE_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname)
  || new URL(url).pathname !== '/waaiio_support_message_668_test') {
  throw new Error('Dedicated disposable PostgreSQL required for M668');
}
const pool = new pg.Pool({ connectionString: url });
const migration = readFileSync('supabase/migrations/668_support_message_policy.sql', 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
const tables = 'public.support_tickets, public.support_ticket_messages';
const f = { owner: randomUUID(), other: randomUUID(), admin: randomUUID(), ticket: randomUUID(), foreign: randomUUID(),
  publicReply: randomUUID(), internalNote: randomUUID(), foreignReply: randomUUID() };

type Caller = { role: 'authenticated' | 'anon' | 'service_role'; sub?: string; aal?: 'aal1' | 'aal2' };
const owner: Caller = { role: 'authenticated', sub: f.owner, aal: 'aal1' };
const other: Caller = { role: 'authenticated', sub: f.other, aal: 'aal1' };
const admin: Caller = { role: 'authenticated', sub: f.admin, aal: 'aal2' };
const adminAal1: Caller = { ...admin, aal: 'aal1' };
const anon: Caller = { role: 'anon' };
const service: Caller = { role: 'service_role' };

async function as(caller: Caller, sql: string, args: unknown[] = [], broadAnon = false) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Production still has broader table grants than staging. Verify both
    // configurations without changing the migration's grant footprint.
    if (broadAnon) await client.query(`GRANT SELECT, INSERT ON ${tables} TO anon`);
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(caller)]);
    await client.query(`SET LOCAL ROLE ${caller.role}`);
    try {
      return { rows: (await client.query(sql, args)).rows, code: undefined };
    } catch (error) {
      return { rows: [], code: (error as { code?: string }).code };
    }
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

const read = (caller: Caller, ticket = f.ticket, broadAnon = false) =>
  as(caller, 'SELECT id FROM public.support_ticket_messages WHERE ticket_id=$1 ORDER BY id', [ticket], broadAnon);
const insert = (caller: Caller, sender: string, ticket = f.ticket, internal = false, broadAnon = false) =>
  as(caller, `INSERT INTO public.support_ticket_messages (ticket_id,sender_id,message,is_internal)
    VALUES ($1,$2,'Test reply',$3) RETURNING sender_id,is_internal`, [ticket, sender, internal], broadAnon);

beforeAll(async () => {
  const version = (await pool.query("SELECT current_setting('server_version_num')::integer AS version")).rows[0].version;
  expect(Math.floor(version / 10000)).toBe(17);
  // The disposable oracle supplies auth.uid(), but hosted Supabase also supplies
  // auth.jwt(). Install only the missing fixture adapter used by M549's tests;
  // retain the replayed has_admin_role()/is_admin() and all their ACLs.
  await pool.query(`DO $fixture$
    BEGIN
      IF to_regprocedure('auth.jwt()') IS NULL THEN
        CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
          $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
      END IF;
    END $fixture$;`);
  // The history-only oracle may lack grants supplied by hosted default ACLs.
  // Match the API DML authority verified in both environments for these tables.
  await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${tables} TO authenticated, service_role;
    REVOKE ALL ON ${tables} FROM anon`);
  for (const id of [f.owner, f.other, f.admin]) {
    await pool.query('INSERT INTO auth.users (id,email,raw_app_meta_data) VALUES ($1,$2,$3::jsonb)',
      [id, `${id}@m668.test`, JSON.stringify(id === f.admin ? { role: 'admin' } : {})]);
  }
  await pool.query(`INSERT INTO public.support_tickets (id,subject,description,requester_id)
    VALUES ($1,'Support','Test ticket',$2),($3,'Other support','Test ticket',$4)`, [f.ticket, f.owner, f.foreign, f.other]);
  await pool.query(`INSERT INTO public.support_ticket_messages (id,ticket_id,sender_id,message,is_internal)
    VALUES ($1,$2,$3,'Public reply',false),($4,$2,$3,'Internal note',true),($5,$6,$3,'Other reply',false)`,
    [f.publicReply, f.ticket, f.admin, f.internalNote, f.foreignReply, f.foreign]);
});
afterAll(async () => { await pool.end(); });

describe('M668 support-message policy', () => {
  it('allows the requester to read public replies', async () => {
    expect(await read(owner)).toEqual({ rows: [{ id: f.publicReply }], code: undefined });
  });
  it('denies requester access to internal notes', async () => {
    expect(await as(owner, 'SELECT id FROM public.support_ticket_messages WHERE id=$1', [f.internalNote])).toEqual({ rows: [], code: undefined });
  });
  it('denies access to another requester’s messages', async () => {
    expect(await read(other)).toEqual({ rows: [], code: undefined });
    expect(await read(owner, f.foreign)).toEqual({ rows: [], code: undefined });
  });
  it('allows the requester to send a normal reply', async () => {
    expect(await insert(owner, f.owner)).toEqual({ rows: [{ sender_id: f.owner, is_internal: false }], code: undefined });
  });
  it('denies an internal note or unspecified visibility from the requester', async () => {
    expect((await insert(owner, f.owner, f.ticket, true)).code).toBe('42501');
    const result = await as(owner, `INSERT INTO public.support_ticket_messages (ticket_id,sender_id,message,is_internal)
      VALUES ($1,$2,'Test reply',NULL) RETURNING id`, [f.ticket, f.owner]);
    expect(result.code).toBe('42501');
  });
  it('denies an incorrect sender identity', async () => {
    expect((await insert(owner, f.admin)).code).toBe('42501');
    expect((await insert(owner, f.other)).code).toBe('42501');
    const result = await as(owner, `INSERT INTO public.support_ticket_messages (ticket_id,sender_id,message)
      VALUES ($1,NULL,'Test reply') RETURNING id`, [f.ticket]);
    expect(result.code).toBe('42501');
  });
  it('denies a reply on another requester’s ticket', async () => {
    expect((await insert(other, f.other)).code).toBe('42501');
  });
  it('keeps requester updates and deletions disallowed', async () => {
    expect((await as(owner, 'UPDATE public.support_ticket_messages SET message=$1 WHERE id=$2 RETURNING id', ['Changed', f.publicReply])).rows).toEqual([]);
    expect((await as(owner, 'DELETE FROM public.support_ticket_messages WHERE id=$1 RETURNING id', [f.publicReply])).rows).toEqual([]);
  });
  it('allows an AAL2 admin to read public and internal messages', async () => {
    const result = await read(admin);
    expect(result.code).toBeUndefined();
    expect(result.rows.map(row => row.id).sort()).toEqual([f.publicReply, f.internalNote].sort());
  });
  it('allows an AAL2 admin to send an internal note or public reply', async () => {
    for (const internal of [true, false]) {
      expect(await insert(admin, f.admin, f.ticket, internal)).toEqual({ rows: [{ sender_id: f.admin, is_internal: internal }], code: undefined });
    }
  });
  it('denies admin privilege without AAL2', async () => {
    expect(await read(adminAal1)).toEqual({ rows: [], code: undefined });
    expect((await insert(adminAal1, f.admin, f.ticket, true)).code).toBe('42501');
  });
  it('denies anonymous access with staging grants and the broader production grants', async () => {
    for (const broadAnon of [false, true]) {
      const result = await read(anon, f.ticket, broadAnon);
      expect(result.rows).toEqual([]);
      expect([undefined, '42501']).toContain(result.code);
      expect((await insert(anon, f.owner, f.ticket, false, broadAnon)).code).toBe('42501');
    }
  });
  it('retains service-role access', async () => {
    const result = await read(service);
    expect(result.code).toBeUndefined();
    expect(result.rows.map(row => row.id).sort()).toEqual([f.publicReply, f.internalNote].sort());
    expect(await insert(service, f.admin, f.ticket, true)).toEqual({ rows: [{ sender_id: f.admin, is_internal: true }], code: undefined });
  });
  it('reapplies without changing grants, unrelated policies or existing message rows', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const snapshot = async () => (await client.query(`SELECT c.relname, c.relacl::text, c.relrowsecurity
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname IN ('support_tickets','support_ticket_messages') ORDER BY c.relname`)).rows;
      const policies = async () => (await client.query(`SELECT tablename, policyname, roles::text[], cmd, qual, with_check
        FROM pg_policies WHERE schemaname='public' AND tablename IN ('support_tickets','support_ticket_messages') ORDER BY tablename,policyname`)).rows;
      const existing = async () => (await client.query('SELECT * FROM public.support_ticket_messages ORDER BY id')).rows;
      const acl = await snapshot(), finalPolicies = await policies(), messages = await existing();
      const merchant = finalPolicies.filter(p => p.tablename === 'support_ticket_messages' && p.policyname.startsWith('Business owners'));
      expect(merchant).toHaveLength(2);
      expect(merchant.every(p => p.roles.length === 1 && p.roles[0] === 'authenticated')).toBe(true);
      expect(finalPolicies.find(p => p.policyname === 'admin_all_ticket_messages')?.qual).toBe('is_admin()');
      // Reconstruct the predecessor policies in this disposable transaction,
      // then replay the exact migration and compare the complete final state.
      await client.query(`ALTER POLICY "Business owners can view messages on own tickets" ON public.support_ticket_messages TO PUBLIC
        USING (ticket_id IN (SELECT id FROM public.support_tickets WHERE requester_id=auth.uid()));
        ALTER POLICY "Business owners can add messages to own tickets" ON public.support_ticket_messages TO PUBLIC
        WITH CHECK (ticket_id IN (SELECT id FROM public.support_tickets WHERE requester_id=auth.uid()));`);
      await client.query(migration);
      expect(await snapshot()).toEqual(acl);
      expect(await policies()).toEqual(finalPolicies);
      expect(await existing()).toEqual(messages);
      await client.query(migration);
      expect(await policies()).toEqual(finalPolicies);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
