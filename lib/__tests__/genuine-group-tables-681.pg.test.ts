/** M681 enterprise group storage: full replay, catalog privileges and every constraint. Disposable PostgreSQL 17 only. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.GENUINE_GROUP_681_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname !== '/waaiio_genuine_group_681_test') {
  throw new Error('Dedicated disposable PostgreSQL 17 required');
}
const TABLES = ['genuine_groups_681', 'genuine_group_contracts_681', 'genuine_group_members_681', 'genuine_group_links_681',
  'genuine_group_addons_681', 'genuine_feed_global_681', 'genuine_group_audit_681', 'genuine_group_notices_681'] as const;
const rollback = readFileSync('docs/ops/681-genuine-group-tables-rollback.sql', 'utf8');
const migration = readFileSync('supabase/migrations/681_genuine_group_tables.sql', 'utf8');

let db: Client;
let admin: string;
const groups: string[] = [];
const businesses: string[] = [];
const users: string[] = [];
const hex = () => randomBytes(32).toString('hex');
const value = async <T>(sql: string, args: unknown[] = []): Promise<T> => (await db.query(sql, args)).rows[0]?.r as T;
const refused = async (promise: Promise<unknown>) => {
  try { await promise; return 'accepted'; } catch (error) { return (error as { message: string }).message; }
};
async function script(sql: string) {
  try { await db.query(sql); } catch (error) { await db.query('ROLLBACK'); throw error; }
}
const toggleRollout = (enabled: boolean) =>
  value('SELECT private.genuine_set_rollout_649($1,$2,$3) r', [enabled, admin, 'disposable M681 fixtures']);

async function brand(name = 'Verify M681 brand') {
  const id = randomUUID(), owner = randomUUID();
  await db.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [owner, owner + '@m681.test']);
  users.push(owner);
  await db.query(
    "INSERT INTO public.businesses(id,owner_id,name,slug,country_code,address,city,phone,status,timezone,bot_code)"
    + " VALUES($1,$2,$3,$1::uuid::text,'NG','Addr','City','15550000001','active','Africa/Lagos',$4)",
    [id, owner, name, 'VG' + id.replace(/-/g, '').slice(0, 16).toUpperCase()]);
  businesses.push(id);
  return { id, owner, name };
}
async function group(name = 'Sample Drinks Group') {
  const id = await value<string>(
    "INSERT INTO private.genuine_groups_681(name,contract_ref,created_by) VALUES($1,'ENT-2026-001',$2) RETURNING id r",
    [name, admin]);
  groups.push(id);
  return id;
}
async function member(groupId: string, overrides: Record<string, unknown> = {}) {
  const row = {
    invited_email: randomUUID() + '@company.test', role: 'analyst', status: 'invited',
    invite_token_hash: hex(), invite_expires_at: new Date(Date.now() + 7 * 86400000).toISOString(),
    user_id: null as string | null, accepted_at: null as string | null, ...overrides,
  };
  return await value<string>(
    'INSERT INTO private.genuine_group_members_681(group_id,user_id,invited_email,role,status,invite_token_hash,invite_expires_at,invited_by,accepted_at)'
    + ' VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id r',
    [groupId, row.user_id, row.invited_email, row.role, row.status, row.invite_token_hash, row.invite_expires_at, admin, row.accepted_at]);
}
async function link(groupId: string, business: { id: string | null; name: string }, overrides: Record<string, unknown> = {}) {
  const row = {
    status: 'pending', visible_from: null as string | null, decided_by: null as string | null, decided_at: null as string | null,
    removed_by: null as string | null, removed_at: null as string | null,
    // The request is dated a second back so a decision taken "now" is after it, as it is in the product.
    requested_at: new Date(Date.now() - 1000).toISOString(),
    expires_at: new Date(Date.now() + 14 * 86400000).toISOString(), ...overrides,
  };
  return await value<string>(
    'INSERT INTO private.genuine_group_links_681(group_id,business_id,business_name,status,visible_from,requested_by,requested_at,expires_at,decided_by,decided_at,removed_by,removed_at)'
    + ' VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id r',
    [groupId, business.id, business.name, row.status, row.visible_from, admin, row.requested_at, row.expires_at,
      row.decided_by, row.decided_at, row.removed_by, row.removed_at]);
}
// Every non-internal trigger and every function the database carries: M681 must add none of either,
// so the phase 1 and promotion write paths keep running exactly the code they ran before it.
const executors = async (): Promise<string[]> => (await db.query(
  "SELECT n.nspname||'.'||c.relname||':'||t.tgname AS id FROM pg_trigger t"
  + ' JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal'
  + " UNION ALL SELECT 'function:'||p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace"
  + " WHERE n.nspname IN ('public','private') ORDER BY 1")).rows.map(row => row.id as string);
let executorsBeforeMigration: string[] = [];

const approved = (visibleFrom = new Date().toISOString()) =>
  ({ status: 'active', visible_from: visibleFrom, decided_by: admin, decided_at: visibleFrom });

describe('M681 Waaiio Verify enterprise group storage (real PG17)', () => {
  beforeAll(async () => {
    db = new Client({ connectionString: url });
    await db.connect();
    expect(Number((await db.query('SHOW server_version_num')).rows[0].server_version_num)).toBeGreaterThanOrEqual(170000);
    admin = randomUUID();
    await db.query("INSERT INTO auth.users(id,email,raw_app_meta_data) VALUES($1,$2,'{\"role\":\"admin\"}'::jsonb)", [admin, admin + '@m681.test']);
    users.push(admin);
    // Full replay: the rollback removes the storage exactly and the migration reinstalls it.
    await script(rollback);
    expect(await value<boolean>("SELECT to_regclass('private.genuine_groups_681') IS NULL r")).toBe(true);
    executorsBeforeMigration = await executors();
    await script(migration);
  });
  afterEach(async () => {
    if (groups.length) await db.query('DELETE FROM private.genuine_groups_681 WHERE id=ANY($1)', [groups.splice(0)]);
    if (businesses.length) await db.query('DELETE FROM public.businesses WHERE id=ANY($1)', [businesses.splice(0)]);
    if (users.length > 1) await db.query('DELETE FROM auth.users WHERE id=ANY($1)', [users.splice(1)]);
    await db.query('UPDATE private.genuine_feed_global_681 SET enabled=false,revision=0,changed_by=NULL,changed_at=NULL WHERE singleton');
  });
  afterAll(async () => { await db.query('DELETE FROM auth.users WHERE email LIKE $1', ['%@m681.test']); await db.end(); });

  it('keeps every table private, row-level secured, policy-free and unreachable by any role', async () => {
    for (const table of TABLES) {
      const row = (await db.query(
        'SELECT c.relrowsecurity, c.relowner::regrole::text AS owner, n.nspname,'
        + ' (SELECT count(*) FROM pg_policy p WHERE p.polrelid=c.oid) AS policies'
        + ' FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2', ['private', table])).rows[0];
      expect({ table, ...row }).toEqual({ table, relrowsecurity: true, owner: 'postgres', nspname: 'private', policies: '0' });
      for (const role of ['anon', 'authenticated', 'service_role']) {
        for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
          expect({ table, role, privilege, granted: await value<boolean>('SELECT has_table_privilege($1,$2,$3) r', [role, 'private.' + table, privilege]) })
            .toEqual({ table, role, privilege, granted: false });
        }
      }
    }
  });

  it('adds no trigger and no function, so no phase 1 or promotion write path changes', async () => {
    expect(await executors()).toEqual(executorsBeforeMigration);
    expect(await value<string>("SELECT count(*)::text r FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE '%\\_681'")).toBe('0');
    expect(await value<string>("SELECT count(*)::text r FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace"
      + " WHERE n.nspname IN ('public','private') AND p.proname LIKE '%\\_681'")).toBe('0');
  });

  it('closes a group only with both the closing admin and the closing time', async () => {
    const id = await group();
    expect(await refused(db.query("UPDATE private.genuine_groups_681 SET status='closed' WHERE id=$1", [id]))).toContain('violates check constraint');
    expect(await refused(db.query('UPDATE private.genuine_groups_681 SET closed_at=now() WHERE id=$1', [id]))).toContain('violates check constraint');
    expect(await refused(db.query("UPDATE private.genuine_groups_681 SET status='closed',closed_at=created_at-interval '1 day',closed_by=$2 WHERE id=$1", [id, admin])))
      .toContain('violates check constraint');
    await db.query("UPDATE private.genuine_groups_681 SET status='closed',closed_at=now(),closed_by=$2 WHERE id=$1", [id, admin]);
    expect(await value<string>('SELECT status r FROM private.genuine_groups_681 WHERE id=$1', [id])).toBe('closed');
  });

  it('lists a business in a group contract once, and clears the list when either side goes', async () => {
    const id = await group(), a = await brand('Brand A');
    await db.query('INSERT INTO private.genuine_group_contracts_681(group_id,business_id,added_by) VALUES($1,$2,$3)', [id, a.id, admin]);
    expect(await refused(db.query('INSERT INTO private.genuine_group_contracts_681(group_id,business_id,added_by) VALUES($1,$2,$3)', [id, a.id, admin])))
      .toContain('duplicate key value');
    await db.query('DELETE FROM public.businesses WHERE id=$1', [a.id]);
    expect(await value<string>('SELECT count(*)::text r FROM private.genuine_group_contracts_681 WHERE group_id=$1', [id])).toBe('0');
  });

  it('accepts only a lower-cased real email for a member, never a WhatsApp-code placeholder', async () => {
    const id = await group();
    expect(await refused(member(id, { invited_email: 'Analyst@Company.test' }))).toContain('violates check constraint');
    expect(await refused(member(id, { invited_email: '2348012345678@phone.waaiio.com' }))).toContain('violates check constraint');
    expect(await refused(member(id, { invited_email: 'analyst@company' }))).toContain('violates check constraint');
    expect(await refused(member(id, { role: 'owner' }))).toContain('violates check constraint');
    await expect(member(id, { invited_email: 'analyst@company.test' })).resolves.toBeTruthy();
  });

  it('ties the single-use invitation token to the invited state and keeps it unique', async () => {
    const id = await group();
    expect(await refused(member(id, { invite_token_hash: null }))).toContain('violates check constraint');
    expect(await refused(member(id, { invite_token_hash: 'not-a-sha' }))).toContain('violates check constraint');
    expect(await refused(member(id, { invite_expires_at: null }))).toContain('violates check constraint');
    expect(await refused(member(id, { status: 'active', accepted_at: new Date().toISOString() }))).toContain('violates check constraint');
    const token = hex();
    await member(id, { invite_token_hash: token });
    expect(await refused(member(id, { invite_token_hash: token }))).toContain('duplicate key value');
    const accepting = await member(id);
    const user = randomUUID();
    await db.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [user, user + '@m681.test']);
    users.push(user);
    await db.query("UPDATE private.genuine_group_members_681 SET status='active',user_id=$2,accepted_at=now(),invite_token_hash=NULL,invite_expires_at=NULL WHERE id=$1", [accepting, user]);
    expect(await value<string>('SELECT status r FROM private.genuine_group_members_681 WHERE id=$1', [accepting])).toBe('active');
  });

  it('allows one live membership per email and per person, and any number of removed ones', async () => {
    const id = await group(), email = 'repeat@company.test';
    const first = await member(id, { invited_email: email });
    expect(await refused(member(id, { invited_email: email }))).toContain('duplicate key value');
    await db.query("UPDATE private.genuine_group_members_681 SET status='removed',invite_token_hash=NULL,invite_expires_at=NULL WHERE id=$1", [first]);
    const second = await member(id, { invited_email: email });
    await db.query("UPDATE private.genuine_group_members_681 SET status='removed',invite_token_hash=NULL,invite_expires_at=NULL WHERE id=$1", [second]);
    await expect(member(id, { invited_email: email })).resolves.toBeTruthy();
    const user = randomUUID();
    await db.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [user, user + '@m681.test']);
    users.push(user);
    const live = await member(id, { invited_email: 'person@company.test' });
    await db.query("UPDATE private.genuine_group_members_681 SET status='active',user_id=$2,accepted_at=now(),invite_token_hash=NULL,invite_expires_at=NULL WHERE id=$1", [live, user]);
    const other = await member(id, { invited_email: 'person-two@company.test' });
    expect(await refused(db.query("UPDATE private.genuine_group_members_681 SET status='active',user_id=$2,accepted_at=now(),invite_token_hash=NULL,invite_expires_at=NULL WHERE id=$1", [other, user])))
      .toContain('duplicate key value');
  });

  it('keeps an active membership when the account is deleted, with its person cleared', async () => {
    const id = await group(), user = randomUUID();
    await db.query('INSERT INTO auth.users(id,email) VALUES($1,$2)', [user, user + '@m681.test']);
    const row = await member(id);
    await db.query("UPDATE private.genuine_group_members_681 SET status='active',user_id=$2,accepted_at=now(),invite_token_hash=NULL,invite_expires_at=NULL WHERE id=$1", [row, user]);
    await db.query('DELETE FROM auth.users WHERE id=$1', [user]);
    expect((await db.query('SELECT status,user_id FROM private.genuine_group_members_681 WHERE id=$1', [row])).rows[0])
      .toEqual({ status: 'active', user_id: null });
  });

  it('lets a business belong to at most one live link across every group', async () => {
    const one = await group('Group One'), two = await group('Group Two'), a = await brand('Brand A');
    await link(one, a);
    expect(await refused(link(two, a))).toContain('duplicate key value');
    expect(await refused(link(two, a, approved()))).toContain('duplicate key value');
    await db.query("UPDATE private.genuine_group_links_681 SET status='declined',decided_at=now(),decided_by=$2 WHERE group_id=$1", [one, admin]);
    await expect(link(two, a)).resolves.toBeTruthy();
  });

  it('records a link decision, its visible-from moment and its removal consistently', async () => {
    const id = await group(), a = await brand('Brand A');
    expect(await refused(link(id, a, { status: 'active' }))).toContain('violates check constraint');
    expect(await refused(link(id, a, { status: 'declined' }))).toContain('violates check constraint');
    expect(await refused(link(id, a, { status: 'pending', visible_from: new Date().toISOString() }))).toContain('violates check constraint');
    expect(await refused(link(id, a, { ...approved(), visible_from: new Date(Date.now() - 86400000).toISOString() })))
      .toContain('violates check constraint');
    expect(await refused(link(id, a, { expires_at: new Date(Date.now() - 86400000).toISOString() }))).toContain('violates check constraint');
    const row = await link(id, a, approved());
    expect(await refused(db.query("UPDATE private.genuine_group_links_681 SET status='removed' WHERE id=$1", [row]))).toContain('violates check constraint');
    await db.query("UPDATE private.genuine_group_links_681 SET status='removed',removed_at=now(),removed_by=$2 WHERE id=$1", [row, admin]);
    expect(await value<string>('SELECT status r FROM private.genuine_group_links_681 WHERE id=$1', [row])).toBe('removed');
  });

  it('keeps a link with its brand-name snapshot when the business is deleted', async () => {
    const id = await group(), a = await brand('Brand A');
    const row = await link(id, a, approved());
    await db.query('DELETE FROM public.businesses WHERE id=$1', [a.id]);
    expect((await db.query('SELECT business_id,business_name,status FROM private.genuine_group_links_681 WHERE id=$1', [row])).rows[0])
      .toEqual({ business_id: null, business_name: 'Brand A', status: 'active' });
  });

  it('switches add-ons for one scope at a time, with the group view a group add-on only', async () => {
    const id = await group(), a = await brand('Brand A');
    const addon = (fields: { group_id?: string; business_id?: string; addon: string }) => db.query(
      'INSERT INTO private.genuine_group_addons_681(group_id,business_id,addon,set_by) VALUES($1,$2,$3,$4)',
      [fields.group_id ?? null, fields.business_id ?? null, fields.addon, admin]);
    for (const name of ['group_view', 'exports', 'feed', 'map']) await addon({ group_id: id, addon: name });
    expect(await value<string>('SELECT count(*)::text r FROM private.genuine_group_addons_681 WHERE group_id=$1 AND NOT enabled', [id])).toBe('4');
    // A switch belongs to exactly one scope, and the group view is never a single brand's switch.
    expect(await refused(addon({ addon: 'feed' }))).toContain('violates check constraint');
    expect(await refused(addon({ group_id: id, business_id: a.id, addon: 'feed' }))).toContain('violates check constraint');
    expect(await refused(addon({ business_id: a.id, addon: 'group_view' }))).toContain('violates check constraint');
    for (const name of ['exports', 'feed', 'map']) await addon({ business_id: a.id, addon: name });
    expect(await refused(addon({ business_id: a.id, addon: 'feed' }))).toContain('duplicate key value');
    expect(await refused(addon({ group_id: id, addon: 'feed' }))).toContain('duplicate key value');
    // Deleting the brand clears its own switches and leaves the group's four untouched.
    await db.query('DELETE FROM public.businesses WHERE id=$1', [businesses.splice(businesses.indexOf(a.id), 1)[0]]);
    expect(await value<string>('SELECT count(*)::text r FROM private.genuine_group_addons_681')).toBe('4');
  });

  it('starts the global feed switch off and keeps it a single auditable row', async () => {
    expect((await db.query('SELECT enabled,revision,changed_by,changed_at FROM private.genuine_feed_global_681')).rows)
      .toEqual([{ enabled: false, revision: '0', changed_by: null, changed_at: null }]);
    expect(await refused(db.query('INSERT INTO private.genuine_feed_global_681(singleton,enabled) VALUES(true,true)'))).toContain('duplicate key value');
    expect(await refused(db.query('INSERT INTO private.genuine_feed_global_681(singleton,enabled) VALUES(false,true)'))).toContain('violates check constraint');
    expect(await refused(db.query('UPDATE private.genuine_feed_global_681 SET enabled=true,revision=1 WHERE singleton'))).toContain('violates check constraint');
    await db.query('UPDATE private.genuine_feed_global_681 SET enabled=true,revision=1,changed_by=$1,changed_at=now() WHERE singleton', [admin]);
    expect(await value<boolean>('SELECT enabled r FROM private.genuine_feed_global_681 WHERE singleton')).toBe(true);
  });

  it('audits an action with its actor and the businesses it touched, and nothing half-recorded', async () => {
    const id = await group(), a = await brand('Brand A'), b = await brand('Brand B');
    await db.query("INSERT INTO private.genuine_group_audit_681(group_id,actor_kind,actor_id,action,business_ids) VALUES($1,'platform_admin',$2,'link_requested',$3)",
      [id, admin, [a.id]]);
    await db.query("INSERT INTO private.genuine_group_audit_681(group_id,actor_kind,action,business_ids) VALUES($1,'system','link_expired',$2)", [id, [a.id, b.id]]);
    expect(await refused(db.query("INSERT INTO private.genuine_group_audit_681(group_id,actor_kind,action) VALUES($1,'system','link_expired') RETURNING id", [id])))
      .not.toContain('violates');
    expect(await refused(db.query("INSERT INTO private.genuine_group_audit_681(group_id,actor_kind,actor_id,action) VALUES($1,'system',$2,'link_expired')", [id, admin])))
      .toContain('violates check constraint');
    expect(await refused(db.query("INSERT INTO private.genuine_group_audit_681(group_id,actor_kind,action) VALUES($1,'platform_admin','link_expired')", [id])))
      .toContain('violates check constraint');
    expect(await refused(db.query("INSERT INTO private.genuine_group_audit_681(group_id,actor_kind,actor_id,action) VALUES($1,'platform_admin',$2,'exported_everything')", [id, admin])))
      .toContain('violates check constraint');
    expect(await refused(db.query("INSERT INTO private.genuine_group_audit_681(group_id,actor_kind,actor_id,action,business_ids) VALUES($1,'platform_admin',$2,'file_downloaded',$3)",
      [id, admin, [a.id, null]]))).toContain('violates check constraint');
    expect(await value<string>('SELECT count(*)::text r FROM private.genuine_group_audit_681 WHERE group_id=$1', [id])).toBe('3');
  });

  it('addresses each notice kind to the roles Appendix A6.2 gives it', async () => {
    const id = await group();
    const notice = (fields: Record<string, unknown>) => db.query(
      'INSERT INTO private.genuine_group_notices_681(group_id,kind,audience,dataset,local_date,addon) VALUES($1,$2,$3,$4,$5,$6)',
      [id, fields.kind, fields.audience, fields.dataset ?? null, fields.local_date ?? null, fields.addon ?? null]);
    await notice({ kind: 'file_ready', audience: 'group_admin_and_analyst', dataset: 'checks', local_date: '2026-12-22' });
    expect(await refused(notice({ kind: 'file_ready', audience: 'group_admin', dataset: 'checks', local_date: '2026-12-22' }))).toContain('violates check constraint');
    expect(await refused(notice({ kind: 'file_failed', audience: 'group_admin_and_analyst' }))).toContain('violates check constraint');
    expect(await refused(notice({ kind: 'link_removed', audience: 'group_admin_and_analyst' }))).toContain('violates check constraint');
    expect(await refused(notice({ kind: 'addon_switched_on', audience: 'group_admin', addon: 'map' }))).toContain('violates check constraint');
    await notice({ kind: 'addon_switched_on', audience: 'group_admin', addon: 'feed' });
    await notice({ kind: 'group_closed', audience: 'group_admin' });
    expect(await value<string>('SELECT count(*)::text r FROM private.genuine_group_notices_681 WHERE group_id=$1', [id])).toBe('3');
  });

  it('clears every group row when the group goes, and refuses rollback once a group exists', async () => {
    const id = await group(), a = await brand('Brand A');
    await db.query('INSERT INTO private.genuine_group_contracts_681(group_id,business_id,added_by) VALUES($1,$2,$3)', [id, a.id, admin]);
    await member(id);
    await link(id, a, approved());
    await db.query("INSERT INTO private.genuine_group_addons_681(group_id,addon,set_by) VALUES($1,'group_view',$2)", [id, admin]);
    await db.query("INSERT INTO private.genuine_group_audit_681(group_id,actor_kind,actor_id,action) VALUES($1,'platform_admin',$2,'group_created')", [id, admin]);
    await db.query("INSERT INTO private.genuine_group_notices_681(group_id,kind,audience) VALUES($1,'link_approved','group_admin')", [id]);
    expect(await refused(script(rollback))).toContain('unused enterprise group storage');
    await toggleRollout(true);
    expect(await refused(script(rollback))).toContain('requires disabled Verify rollout');
    await toggleRollout(false);
    await db.query('DELETE FROM private.genuine_groups_681 WHERE id=$1', [groups.splice(groups.indexOf(id), 1)[0]]);
    for (const table of ['genuine_group_contracts_681', 'genuine_group_members_681', 'genuine_group_links_681',
      'genuine_group_addons_681', 'genuine_group_audit_681', 'genuine_group_notices_681']) {
      expect({ table, rows: await value<string>(`SELECT count(*)::text r FROM private.${table}`) }).toEqual({ table, rows: '0' });
    }
  });

  it('refuses the migration itself while the Verify rollout is on', async () => {
    await script(rollback);
    await toggleRollout(true);
    expect(await refused(script(migration))).toContain('M681 requires disabled Verify rollout');
    await toggleRollout(false);
    await script(migration);
    expect(await value<boolean>("SELECT to_regclass('private.genuine_groups_681') IS NOT NULL r")).toBe(true);
  });
});
