/** M682 enterprise group authority: full replay, catalog privileges, the step-up list and every
 *  authority rule the group actions enforce. Disposable PostgreSQL 17 only. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.GENUINE_GROUP_682_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname) || new URL(url).pathname !== '/waaiio_genuine_group_682_test') {
  throw new Error('Dedicated disposable PostgreSQL 17 required');
}
const rollback = readFileSync('docs/ops/682-genuine-group-authority-rollback.sql', 'utf8');
const migration = readFileSync('supabase/migrations/682_genuine_group_authority.sql', 'utf8');
const TABLES = ['genuine_groups_681', 'genuine_group_contracts_681', 'genuine_group_members_681', 'genuine_group_links_681',
  'genuine_group_addons_681', 'genuine_feed_global_681', 'genuine_group_audit_681', 'genuine_group_notices_681'] as const;
/** The five helpers run only inside the definers; no role may execute them. */
const HELPERS = ['genuine_group_audit_682(uuid,text,uuid,text,uuid,uuid[])', 'genuine_group_notice_682(uuid,text,uuid,text,text)',
  'genuine_group_actor_682(uuid,uuid)', 'genuine_group_last_admin_682(uuid,uuid)', 'genuine_group_open_682(uuid)'] as const;
/** Each action: one private definer and one public svc_ wrapper, both granted to service_role alone. */
const ACTIONS = ['genuine_group_create_682(uuid,text,text)', 'genuine_group_contract_set_682(uuid,uuid,uuid,boolean)',
  'genuine_group_link_request_682(uuid,uuid,uuid)', 'genuine_group_close_682(uuid,uuid)',
  'genuine_group_addon_set_682(uuid,uuid,uuid,text,boolean)', 'genuine_feed_global_set_682(uuid,boolean)',
  'genuine_group_member_invite_682(uuid,uuid,text,text,text)', 'genuine_group_member_set_682(uuid,uuid,text,text)',
  'genuine_group_invite_accept_682(text,uuid)', 'genuine_group_link_decide_682(uuid,uuid,boolean,text)',
  'genuine_group_link_remove_682(uuid,uuid,text)', 'genuine_group_link_expire_682(integer)',
  'genuine_group_scope_682(uuid,uuid)'] as const;

let db: Client;
let admin: string;
let support: string;
const users: string[] = [];
const businesses: string[] = [];
const groups: string[] = [];
const hex = () => randomBytes(32).toString('hex');
const value = async <T>(sql: string, args: unknown[] = []): Promise<T> => (await db.query(sql, args)).rows[0]?.r as T;
const refused = async (promise: Promise<unknown>) => {
  try { await promise; return 'accepted'; } catch (error) { return (error as { message: string }).message; }
};
async function script(sql: string) {
  try { await db.query(sql); } catch (error) { await db.query('ROLLBACK'); throw error; }
}
const toggleRollout = (enabled: boolean) =>
  value('SELECT private.genuine_set_rollout_649($1,$2,$3) r', [enabled, admin, 'disposable M682 fixtures']);

async function person(role: string | null = null, confirmed = true) {
  const id = randomUUID();
  await db.query('INSERT INTO auth.users(id,email,email_confirmed_at,raw_app_meta_data) VALUES($1,$2,$3,$4::jsonb)',
    [id, id + '@m682.test', confirmed ? new Date() : null, role ? JSON.stringify({ role }) : '{}']);
  users.push(id);
  return id;
}
async function brand(name = 'Verify M682 brand') {
  const owner = await person();
  const id = randomUUID();
  await db.query(
    'INSERT INTO public.businesses(id,owner_id,name,slug,country_code,address,city,phone,status,timezone,bot_code)'
    + " VALUES($1,$2,$3,$1::uuid::text,'NG','Addr','City','15550000001','active','Africa/Lagos',$4)",
    [id, owner, name, 'VH' + id.replace(/-/g, '').slice(0, 16).toUpperCase()]);
  businesses.push(id);
  return { id, owner, name };
}
const createGroup = async (actor = admin, name = 'Sample Drinks Group') => {
  const id = await value<string | null>('SELECT private.genuine_group_create_682($1,$2,$3) r', [actor, name, 'ENT-2026-002']);
  if (id) groups.push(id);
  return id;
};
/** createGroup for the cases that must succeed: the id is asserted here so callers hold a string. */
async function openGroup(actor = admin, name = 'Sample Drinks Group'): Promise<string> {
  const id = await createGroup(actor, name);
  expect(id).not.toBeNull();
  return id as string;
}
/** A group with the brand on its contract list and a request already sent. */
async function requested(groupId: string, business: { id: string }) {
  expect(await value<string>('SELECT private.genuine_group_contract_set_682($1,$2,$3,true) r', [admin, groupId, business.id])).toBe('added');
  expect(await value<string>('SELECT private.genuine_group_link_request_682($1,$2,$3) r', [admin, groupId, business.id])).toBe('requested');
  return await value<string>('SELECT id r FROM private.genuine_group_links_681 WHERE group_id=$1 AND business_id=$2', [groupId, business.id]);
}
/** An accepted group admin, so group-side actors can be tested as the product has them. */
async function groupAdmin(groupId: string) {
  const token = hex(), user = await person();
  const email = (await db.query('SELECT email FROM auth.users WHERE id=$1', [user])).rows[0].email as string;
  expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
    [admin, groupId, email, 'group_admin', token])).toBe('invited');
  expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [token, user])).toBe('accepted');
  return { user, email };
}
/** Every non-internal trigger, so M682 can be shown to add none. */
const triggers = async (): Promise<string[]> => (await db.query(
  "SELECT n.nspname||'.'||c.relname||':'||t.tgname AS id FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid"
  + ' JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal ORDER BY 1')).rows.map(row => row.id as string);
let triggersBeforeMigration: string[] = [];
let functionsBeforeMigration: string[] = [];
const functions = async (): Promise<string[]> => (await db.query(
  "SELECT p.oid::regprocedure::text AS id FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace"
  + " WHERE n.nspname IN ('public','private') ORDER BY 1")).rows.map(row => row.id as string);

describe('M682 Waaiio Verify enterprise group authority (real PG17)', () => {
  beforeAll(async () => {
    db = new Client({ connectionString: url });
    await db.connect();
    expect(Number((await db.query('SHOW server_version_num')).rows[0].server_version_num)).toBeGreaterThanOrEqual(170000);
    // Supabase's auth.users carries email_confirmed_at; the CI stub does not, so this suite adds it
    // to its own disposable copy, as rider-dispatch-599, web-bank-tender-640 and web-bank-proof-644 do.
    await db.query('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');
    admin = await person('admin');
    support = await person('support');
    // Full replay: the rollback removes the authority layer exactly and the migration reinstalls it.
    await script(rollback);
    expect(await value<boolean>("SELECT to_regprocedure('private.genuine_group_create_682(uuid,text,text)') IS NULL r")).toBe(true);
    triggersBeforeMigration = await triggers();
    functionsBeforeMigration = await functions();
    await script(migration);
    await toggleRollout(true);
  });
  afterEach(async () => {
    if (groups.length) await db.query('DELETE FROM private.genuine_groups_681 WHERE id=ANY($1)', [groups.splice(0)]);
    if (businesses.length) await db.query('DELETE FROM public.businesses WHERE id=ANY($1)', [businesses.splice(0)]);
    await db.query('DELETE FROM private.genuine_group_audit_681');
    await db.query('UPDATE private.genuine_feed_global_681 SET enabled=false,revision=0,changed_by=NULL,changed_at=NULL WHERE singleton');
  });
  afterAll(async () => {
    await toggleRollout(false);
    await db.query('DELETE FROM auth.users WHERE email LIKE $1', ['%@m682.test']);
    await db.end();
  });

  it('owns every function as postgres, with SECURITY DEFINER inside private and an empty search_path', async () => {
    const rows = (await db.query(
      "SELECT n.nspname, p.proname, p.prosecdef, p.proowner::regrole::text AS owner, array_to_string(p.proconfig,'|') AS config"
      + " FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE p.proname LIKE '%\\_682' ORDER BY 1,2")).rows;
    expect(rows).toHaveLength(HELPERS.length + ACTIONS.length * 2);
    for (const row of rows) {
      expect({ name: row.proname, owner: row.owner, config: row.config }).toEqual({ name: row.proname, owner: 'postgres', config: 'search_path=""' });
      // Every definer lives in private; the public wrappers are invokers, so they cannot widen anything.
      expect({ name: row.proname, schema: row.nspname, definer: row.prosecdef })
        .toEqual({ name: row.proname, schema: row.nspname, definer: row.nspname === 'private' });
    }
  });

  it('grants EXECUTE to service_role alone, and nothing at all on the internal helpers', async () => {
    for (const helper of HELPERS) {
      for (const role of ['anon', 'authenticated', 'service_role']) {
        expect({ helper, role, granted: await value<boolean>('SELECT has_function_privilege($1,$2,$3) r', [role, 'private.' + helper, 'EXECUTE']) })
          .toEqual({ helper, role, granted: false });
      }
    }
    for (const action of ACTIONS) {
      for (const name of ['private.' + action, 'public.svc_' + action]) {
        expect({ name, role: 'service_role', granted: await value<boolean>('SELECT has_function_privilege($1,$2,$3) r', ['service_role', name, 'EXECUTE']) })
          .toEqual({ name, role: 'service_role', granted: true });
        for (const role of ['anon', 'authenticated']) {
          expect({ name, role, granted: await value<boolean>('SELECT has_function_privilege($1,$2,$3) r', [role, name, 'EXECUTE']) })
            .toEqual({ name, role, granted: false });
        }
      }
    }
  });

  it('refuses a signed-in client that calls a wrapper directly', async () => {
    await db.query('BEGIN');
    await db.query('SET LOCAL ROLE authenticated');
    const denied = await refused(db.query('SELECT public.svc_genuine_group_create_682($1,$2,$3)', [admin, 'Smuggled', 'ENT-X']));
    await db.query('ROLLBACK');
    expect(denied).toMatch(/permission denied/i);
  });

  it('leaves the M681 tables unreachable by every role', async () => {
    for (const table of TABLES) {
      for (const role of ['anon', 'authenticated', 'service_role']) {
        for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
          expect({ table, role, privilege, granted: await value<boolean>('SELECT has_table_privilege($1,$2,$3) r', [role, 'private.' + table, privilege]) })
            .toEqual({ table, role, privilege, granted: false });
        }
      }
    }
  });

  it('adds no trigger and changes no existing function', async () => {
    expect(await triggers()).toEqual(triggersBeforeMigration);
    const now = await functions();
    expect(now.filter(name => !name.includes('_682'))).toEqual(functionsBeforeMigration);
    expect(now.length - functionsBeforeMigration.length).toBe(HELPERS.length + ACTIONS.length * 2);
  });

  it('keeps exactly one action_type CHECK, with the two new actions and every earlier one', async () => {
    expect(await value<string>(
      "SELECT count(*)::text r FROM pg_constraint WHERE conrelid='public.admin_step_up_authorizations'::regclass"
      + " AND contype='c' AND pg_get_constraintdef(oid) LIKE '%action_type%'")).toBe('1');
    for (const action of ['genuine_group_member_invite', 'genuine_group_close', 'team_grant', 'refund_request_decide',
      'delivery_desk_action', 'titan_dva_test_repair_confirmation', 'late_payment_custody_correct']) {
      const id = await value<string>(
        'INSERT INTO public.admin_step_up_authorizations(admin_user_id,session_id,action_type,target_id,params_hash)'
        + ' VALUES($1,$2,$3,$4,$5) RETURNING id r', [admin, 'm682-session', action, randomUUID(), hex()]);
      expect({ action, stored: typeof id }).toEqual({ action, stored: 'string' });
    }
    // EQ1 A leaves no route that activates a link without the brand's own approval, so r6's third
    // action name is deliberately absent and the CHECK still refuses it.
    expect(await refused(db.query(
      'INSERT INTO public.admin_step_up_authorizations(admin_user_id,session_id,action_type,target_id,params_hash)'
      + " VALUES($1,'m682-session','genuine_group_link_activate',$2,$3)", [admin, randomUUID(), hex()])))
      .toMatch(/action_type_check/);
    await db.query('DELETE FROM public.admin_step_up_authorizations WHERE admin_user_id=$1', [admin]);
  });

  it('refuses all thirteen actions while the Verify rollout is off, and performs them once it is on', async () => {
    // Every call below would SUCCEED with the rollout on, which is what makes the refusal evidence of
    // the fence and not of some other guard: each is repeated after the fence is lifted.
    const group = await openGroup();
    const shop = await brand();
    const other = await brand('Verify M682 second brand');
    const pendingLink = await requested(group, shop);
    const liveLink = await requested(group, other);
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [other.owner, liveLink])).toBe('approved');
    const staff = await groupAdmin(group);
    const staffId = await value<string>('SELECT id r FROM private.genuine_group_members_681 WHERE group_id=$1 AND invited_email=$2', [group, staff.email]);
    const guest = await person();
    const guestEmail = (await db.query('SELECT email FROM auth.users WHERE id=$1', [guest])).rows[0].email as string;
    const guestToken = hex();
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
      [admin, group, guestEmail, 'analyst', guestToken])).toBe('invited');
    const third = await brand('Verify M682 third brand');
    await toggleRollout(false);
    try {
      expect(await createGroup()).toBeNull();
      expect(await value<string>('SELECT private.genuine_group_contract_set_682($1,$2,$3,true) r', [admin, group, third.id])).toBe('unavailable');
      expect(await value<string>('SELECT private.genuine_group_link_request_682($1,$2,$3) r', [admin, group, third.id])).toBe('unavailable');
      expect(await value<string>('SELECT private.genuine_feed_global_set_682($1,true) r', [admin])).toBe('unavailable');
      expect(await value<string>('SELECT private.genuine_group_addon_set_682($1,$2,NULL,$3,true) r', [admin, group, 'group_view'])).toBe('unavailable');
      expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
        [admin, group, 'a@company.test', 'group_admin', hex()])).toBe('unavailable');
      expect(await value<string | null>('SELECT private.genuine_group_scope_682($1,$2) r', [admin, group])).toBeNull();
      expect(await value<number>('SELECT private.genuine_group_link_expire_682(10) r')).toBe(0);
      // The four the fence reached without any test saying so.
      expect(await value<string>('SELECT private.genuine_group_member_set_682($1,$2,$3,NULL) r', [admin, staffId, 'viewer'])).toBe('unavailable');
      expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [guestToken, guest])).toBe('unavailable');
      expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [shop.owner, pendingLink])).toBe('unavailable');
      expect(await value<string>('SELECT private.genuine_group_link_remove_682($1,$2,NULL) r', [other.owner, liveLink])).toBe('unavailable');
      // Nothing was written while the fence was shut.
      expect(await value<string>('SELECT status r FROM private.genuine_group_links_681 WHERE id=$1', [pendingLink])).toBe('pending');
      expect(await value<string>('SELECT status r FROM private.genuine_group_links_681 WHERE id=$1', [liveLink])).toBe('active');
      expect(await value<string>('SELECT role r FROM private.genuine_group_members_681 WHERE id=$1', [staffId])).toBe('group_admin');
    } finally { await toggleRollout(true); }
    // The same four calls, unchanged, once the fence is open: the refusal above was the rollout state.
    expect(await value<string>('SELECT private.genuine_group_member_set_682($1,$2,$3,NULL) r', [admin, staffId, 'viewer'])).toBe('active');
    expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [guestToken, guest])).toBe('accepted');
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [shop.owner, pendingLink])).toBe('approved');
    expect(await value<string>('SELECT private.genuine_group_link_remove_682($1,$2,NULL) r', [other.owner, liveLink])).toBe('removed');
    // close last, since it ends the group the others needed open.
    await toggleRollout(false);
    try {
      expect(await value<string>('SELECT private.genuine_group_close_682($1,$2) r', [admin, group])).toBe('unavailable');
    } finally { await toggleRollout(true); }
    expect(await value<string>('SELECT private.genuine_group_close_682($1,$2) r', [admin, group])).toBe('closed');
  });

  it('admits only the platform admin role: support, finance, operations and strangers are refused', async () => {
    const group = await openGroup();
    const shop = await brand();
    for (const actor of [support, await person('finance'), await person('operations'), await person(), shop.owner]) {
      expect(await createGroup(actor)).toBeNull();
      expect(await value<string>('SELECT private.genuine_group_contract_set_682($1,$2,$3,true) r', [actor, group, shop.id])).toBe('unavailable');
      expect(await value<string>('SELECT private.genuine_group_close_682($1,$2) r', [actor, group])).toBe('unavailable');
      expect(await value<string>('SELECT private.genuine_feed_global_set_682($1,true) r', [actor])).toBe('unavailable');
    }
    expect(await value<string>('SELECT count(*)::text r FROM private.genuine_groups_681 WHERE id=$1 AND status=$2', [group, 'active'])).toBe('1');
  });

  it('writes one audit row per action it performs, and none for an action it refuses', async () => {
    const group = await openGroup();
    const shop = await brand();
    await requested(group, shop);
    expect(await value<string>('SELECT private.genuine_group_contract_set_682($1,$2,$3,true) r', [support, group, shop.id])).toBe('unavailable');
    const rows = (await db.query(
      'SELECT action,actor_kind,actor_id,business_ids FROM private.genuine_group_audit_681 WHERE group_id=$1 ORDER BY created_at,id', [group])).rows;
    expect(rows.map(row => row.action)).toEqual(['group_created', 'contract_added', 'link_requested']);
    expect(rows.every(row => row.actor_kind === 'platform_admin' && row.actor_id === admin)).toBe(true);
    expect(rows[2].business_ids).toEqual([shop.id]);
  });

  it('keeps a business in one group with one live request, and refuses a brand that is not on the contract list', async () => {
    const first = await openGroup(), second = await openGroup(admin, 'Rival Group');
    const shop = await brand();
    expect(await value<string>('SELECT private.genuine_group_link_request_682($1,$2,$3) r', [admin, first, shop.id])).toBe('not_on_contract');
    await requested(first, shop);
    expect(await value<string>('SELECT private.genuine_group_link_request_682($1,$2,$3) r', [admin, first, shop.id])).toBe('already');
    expect(await value<string>('SELECT private.genuine_group_contract_set_682($1,$2,$3,true) r', [admin, second, shop.id])).toBe('added');
    expect(await value<string>('SELECT private.genuine_group_link_request_682($1,$2,$3) r', [admin, second, shop.id])).toBe('already');
  });

  it('refuses to take a brand off the contract list while a live link holds it', async () => {
    const group = await openGroup();
    const shop = await brand();
    const linkId = await requested(group, shop);
    expect(await value<string>('SELECT private.genuine_group_contract_set_682($1,$2,$3,false) r', [admin, group, shop.id])).toBe('linked');
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,false,NULL) r', [shop.owner, linkId])).toBe('declined');
    expect(await value<string>('SELECT private.genuine_group_contract_set_682($1,$2,$3,false) r', [admin, group, shop.id])).toBe('removed');
    expect(await value<string>('SELECT private.genuine_group_contract_set_682($1,$2,$3,false) r', [admin, group, shop.id])).toBe('absent');
  });

  it('lets only the brand owner approve, and sets visible-from to the moment of approval', async () => {
    const group = await openGroup();
    const shop = await brand();
    const other = await brand();
    const linkId = await requested(group, shop);
    const groupStaff = await groupAdmin(group);
    for (const actor of [admin, support, other.owner, groupStaff.user]) {
      expect({ actor, result: await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [actor, linkId]) })
        .toEqual({ actor, result: 'unavailable' });
    }
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [shop.owner, linkId])).toBe('approved');
    const row = (await db.query('SELECT status,visible_from,decided_at,decided_by FROM private.genuine_group_links_681 WHERE id=$1', [linkId])).rows[0];
    expect({ status: row.status, sameMoment: row.visible_from.getTime() === row.decided_at.getTime(), by: row.decided_by })
      .toEqual({ status: 'active', sameMoment: true, by: shop.owner });
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,false,NULL) r', [shop.owner, linkId])).toBe('unavailable');
  });

  it('refuses a new request for 30 days after the brand declines, whichever group asks', async () => {
    const group = await openGroup(), rival = await openGroup(admin, 'Rival Group');
    const shop = await brand();
    const linkId = await requested(group, shop);
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,false,$3) r', [shop.owner, linkId, 'Not this year'])).toBe('declined');
    expect(await value<string>('SELECT private.genuine_group_link_request_682($1,$2,$3) r', [admin, group, shop.id])).toBe('declined_recently');
    expect(await value<string>('SELECT private.genuine_group_contract_set_682($1,$2,$3,true) r', [admin, rival, shop.id])).toBe('added');
    expect(await value<string>('SELECT private.genuine_group_link_request_682($1,$2,$3) r', [admin, rival, shop.id])).toBe('declined_recently');
    // The whole request is moved back together: A1's storage refuses a decision dated before its own request.
    // Day 29 is still inside the fence; only past day 30 does a request get through. Both sides are
    // asserted, so shortening or lengthening the window fails here instead of passing silently.
    const shift = async (days: number) => db.query(
      "UPDATE private.genuine_group_links_681 SET requested_at=$2::timestamptz-interval '1 hour',"
      + " expires_at=$2::timestamptz+interval '13 days', decided_at=$2::timestamptz WHERE id=$1",
      [linkId, new Date(Date.now() - days * 86400000)]);
    await shift(29);
    expect(await value<string>('SELECT private.genuine_group_link_request_682($1,$2,$3) r', [admin, rival, shop.id])).toBe('declined_recently');
    await shift(31);
    expect(await value<string>('SELECT private.genuine_group_link_request_682($1,$2,$3) r', [admin, rival, shop.id])).toBe('requested');
  });

  it('holds the three policy durations the Owner accepted: 14 days to answer, 7 to accept an invitation, 30 after a decline', async () => {
    const group = await openGroup();
    const shop = await brand();
    const linkId = await requested(group, shop);
    // EQ1 A: a brand has 14 days to answer a request.
    expect(await value<string>(
      "SELECT (expires_at-requested_at)::text r FROM private.genuine_group_links_681 WHERE id=$1", [linkId])).toBe('14 days');
    // EQ22 A: an invitation is valid for 7 days.
    const invitee = await person();
    const inviteeEmail = (await db.query('SELECT email FROM auth.users WHERE id=$1', [invitee])).rows[0].email as string;
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
      [admin, group, inviteeEmail, 'viewer', hex()])).toBe('invited');
    expect(await value<string>(
      "SELECT (invite_expires_at-invited_at)::text r FROM private.genuine_group_members_681"
      + ' WHERE group_id=$1 AND invited_email=$2', [group, inviteeEmail])).toBe('7 days');
    // A re-invitation restarts the same 7 days rather than extending the first.
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
      [admin, group, inviteeEmail, 'analyst', hex()])).toBe('re_invited');
    expect(await value<string>(
      "SELECT (invite_expires_at-invited_at)::text r FROM private.genuine_group_members_681"
      + ' WHERE group_id=$1 AND invited_email=$2', [group, inviteeEmail])).toBe('7 days');
    // EQ1 A: the fence after a decline is 30 days, read from the migration's own predicate.
    expect(await value<string>(
      "SELECT substring(pg_get_functiondef(p.oid) from 'decided_at>now_at-interval ''([0-9]+ days)''') r"
      + " FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace"
      + " WHERE n.nspname='private' AND p.proname='genuine_group_link_request_682'")).toBe('30 days');
  });

  it('lets the brand owner, a group admin or a Waaiio admin remove a link, and nobody else', async () => {
    const group = await openGroup();
    const staff = await groupAdmin(group);
    const removers: Array<[string, string]> = [];
    for (const actor of ['owner', 'group_admin', 'platform_admin'] as const) {
      const shop = await brand();
      const linkId = await requested(group, shop);
      expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [shop.owner, linkId])).toBe('approved');
      const who = actor === 'owner' ? shop.owner : actor === 'group_admin' ? staff.user : admin;
      expect({ actor, result: await value<string>('SELECT private.genuine_group_link_remove_682($1,$2,$3) r', [who, linkId, 'done']) })
        .toEqual({ actor, result: 'removed' });
      removers.push([actor, linkId]);
    }
    const outsider = await brand();
    const openShop = await brand();
    const openLink = await requested(group, openShop);
    expect(await value<string>('SELECT private.genuine_group_link_remove_682($1,$2,NULL) r', [outsider.owner, openLink])).toBe('unavailable');
    expect(await value<string>('SELECT private.genuine_group_link_remove_682($1,$2,NULL) r', [support, openLink])).toBe('unavailable');
    expect(removers).toHaveLength(3);
  });

  it('keeps the approval moment on a removed link, so nothing before it is ever reopened', async () => {
    const group = await openGroup();
    const shop = await brand();
    const linkId = await requested(group, shop);
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [shop.owner, linkId])).toBe('approved');
    const before = await value<Date>('SELECT visible_from r FROM private.genuine_group_links_681 WHERE id=$1', [linkId]);
    expect(await value<string>('SELECT private.genuine_group_link_remove_682($1,$2,NULL) r', [admin, linkId])).toBe('removed');
    const after = (await db.query('SELECT status,visible_from,removed_by FROM private.genuine_group_links_681 WHERE id=$1', [linkId])).rows[0];
    expect({ status: after.status, kept: after.visible_from.getTime() === before.getTime(), by: after.removed_by })
      .toEqual({ status: 'removed', kept: true, by: admin });
  });

  it('expires an unanswered request without a trigger, and records it as the system', async () => {
    const group = await openGroup();
    const shop = await brand();
    const linkId = await requested(group, shop);
    expect(await value<number>('SELECT private.genuine_group_link_expire_682(10) r')).toBe(0);
    await db.query("UPDATE private.genuine_group_links_681 SET requested_at=clock_timestamp()-interval '15 days',"
      + " expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [linkId]);
    expect(await value<number>('SELECT private.genuine_group_link_expire_682(10) r')).toBe(1);
    expect(await value<string>('SELECT status r FROM private.genuine_group_links_681 WHERE id=$1', [linkId])).toBe('expired');
    const row = (await db.query(
      "SELECT actor_kind,actor_id FROM private.genuine_group_audit_681 WHERE group_id=$1 AND action='link_expired'", [group])).rows[0];
    expect(row).toEqual({ actor_kind: 'system', actor_id: null });
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [shop.owner, linkId])).toBe('unavailable');
  });

  it('invites group staff once per email, re-invites with a fresh single-use token, and burns it on acceptance', async () => {
    const group = await openGroup();
    const token = hex(), second = hex();
    const user = await person();
    const email = (await db.query('SELECT email FROM auth.users WHERE id=$1', [user])).rows[0].email as string;
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r', [admin, group, email, 'analyst', token])).toBe('invited');
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r', [admin, group, email.toUpperCase(), 'viewer', second])).toBe('re_invited');
    expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [token, user])).toBe('unavailable');
    // The invitation binds to the ACCOUNT, not to anything the caller passes beside the token: a
    // different signed-in account holding the same token is refused on its own address.
    const bystander = await person();
    expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [second, bystander])).toBe('wrong_email');
    expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [second, user])).toBe('accepted');
    expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [second, user])).toBe('unavailable');
    const row = (await db.query('SELECT role,status,invite_token_hash FROM private.genuine_group_members_681 WHERE group_id=$1', [group])).rows[0];
    expect(row).toEqual({ role: 'viewer', status: 'active', invite_token_hash: null });
  });

  it('binds an invitation to the account itself: unconfirmed, mismatched and address-less accounts are refused', async () => {
    const group = await openGroup();
    // An account whose address is not confirmed cannot accept, however exactly the address matches.
    const pending = await person(null, false);
    const pendingEmail = (await db.query('SELECT email FROM auth.users WHERE id=$1', [pending])).rows[0].email as string;
    const pendingToken = hex();
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
      [admin, group, pendingEmail, 'viewer', pendingToken])).toBe('invited');
    expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [pendingToken, pending])).toBe('unavailable');
    // Confirming the same address is the only thing that changes, and it is now accepted.
    await db.query('UPDATE auth.users SET email_confirmed_at=now() WHERE id=$1', [pending]);
    expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [pendingToken, pending])).toBe('accepted');
    // An account with no address at all is refused rather than matching an empty invited address.
    const nameless = randomUUID();
    await db.query('INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,NULL,now())', [nameless]);
    users.push(nameless);
    const namelessToken = hex();
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
      [admin, group, 'someone.real@company.test', 'viewer', namelessToken])).toBe('invited');
    expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [namelessToken, nameless])).toBe('unavailable');
    // Case folding still applies, against the account's own address.
    const shouty = await person();
    const shoutyEmail = (await db.query('SELECT email FROM auth.users WHERE id=$1', [shouty])).rows[0].email as string;
    const shoutyToken = hex();
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
      [admin, group, shoutyEmail.toUpperCase(), 'viewer', shoutyToken])).toBe('invited');
    expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [shoutyToken, shouty])).toBe('accepted');
  });

  it('refuses an expired invitation and an email Waaiio uses for phone-only accounts', async () => {
    const group = await openGroup();
    const token = hex();
    const user = await person();
    const email = (await db.query('SELECT email FROM auth.users WHERE id=$1', [user])).rows[0].email as string;
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
      [admin, group, '2348012345678@phone.waaiio.com', 'viewer', hex()])).toBe('unavailable');
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r', [admin, group, email, 'auditor', hex()])).toBe('unavailable');
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r', [admin, group, email, 'viewer', token])).toBe('invited');
    await db.query("UPDATE private.genuine_group_members_681 SET invite_expires_at=clock_timestamp()-interval '1 minute' WHERE group_id=$1", [group]);
    expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [token, user])).toBe('expired');
  });

  it('lets a group admin invite staff, and refuses an analyst, an accepted viewer and a stranger', async () => {
    const group = await openGroup();
    const staff = await groupAdmin(group);
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
      [staff.user, group, 'analyst.one@company.test', 'analyst', hex()])).toBe('invited');
    const analyst = await person();
    const analystEmail = (await db.query('SELECT email FROM auth.users WHERE id=$1', [analyst])).rows[0].email as string;
    const analystToken = hex();
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
      [admin, group, analystEmail, 'analyst', analystToken])).toBe('invited');
    expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [analystToken, analyst])).toBe('accepted');
    // An accepted viewer is in the group and still may not invite: EQ3 gives that to group_admin alone.
    const viewer = await person();
    const viewerEmail = (await db.query('SELECT email FROM auth.users WHERE id=$1', [viewer])).rows[0].email as string;
    const viewerToken = hex();
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
      [admin, group, viewerEmail, 'viewer', viewerToken])).toBe('invited');
    expect(await value<string>('SELECT private.genuine_group_invite_accept_682($1,$2) r', [viewerToken, viewer])).toBe('accepted');
    for (const actor of [analyst, viewer, await person(), support]) {
      expect({ actor, result: await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
        [actor, group, randomUUID() + '@company.test', 'viewer', hex()]) }).toEqual({ actor, result: 'unavailable' });
    }
  });

  it('protects the last active group admin from everyone but a Waaiio admin', async () => {
    const group = await openGroup();
    const only = await groupAdmin(group);
    const onlyId = await value<string>('SELECT id r FROM private.genuine_group_members_681 WHERE group_id=$1 AND invited_email=$2', [group, only.email]);
    expect(await value<string>('SELECT private.genuine_group_member_set_682($1,$2,NULL,$3) r', [only.user, onlyId, 'suspended'])).toBe('last_group_admin');
    expect(await value<string>('SELECT private.genuine_group_member_set_682($1,$2,$3,NULL) r', [only.user, onlyId, 'viewer'])).toBe('last_group_admin');
    expect(await value<string>('SELECT private.genuine_group_member_set_682($1,$2,NULL,$3) r', [admin, onlyId, 'suspended'])).toBe('suspended');
    // Suspended staff resolve to no scope at all, and cannot act again.
    expect(await value<string | null>('SELECT private.genuine_group_scope_682($1,$2) r', [only.user, group])).toBeNull();
    expect(await value<string>('SELECT private.genuine_group_member_set_682($1,$2,NULL,$3) r', [only.user, onlyId, 'active'])).toBe('unavailable');
    expect(await value<string>('SELECT private.genuine_group_member_set_682($1,$2,NULL,$3) r', [admin, onlyId, 'active'])).toBe('active');
  });

  it('lets a second group admin be suspended by the group itself', async () => {
    const group = await openGroup();
    const first = await groupAdmin(group), second = await groupAdmin(group);
    const secondId = await value<string>('SELECT id r FROM private.genuine_group_members_681 WHERE group_id=$1 AND invited_email=$2', [group, second.email]);
    expect(await value<string>('SELECT private.genuine_group_member_set_682($1,$2,NULL,$3) r', [first.user, secondId, 'removed'])).toBe('removed');
    const row = (await db.query('SELECT status,state_changed_by FROM private.genuine_group_members_681 WHERE id=$1', [secondId])).rows[0];
    expect(row).toEqual({ status: 'removed', state_changed_by: first.user });
    expect(await value<string>('SELECT private.genuine_group_member_set_682($1,$2,NULL,$3) r', [admin, secondId, 'active'])).toBe('unavailable');
  });

  it('resolves group scope for members only, never for a Waaiio admin or another group', async () => {
    const group = await openGroup(), other = await openGroup(admin, 'Other Group');
    const staff = await groupAdmin(group);
    const mine = await brand(), theirs = await brand();
    const mineLink = await requested(group, mine);
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [mine.owner, mineLink])).toBe('approved');
    const theirLink = await requested(other, theirs);
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [theirs.owner, theirLink])).toBe('approved');
    const scope = await value<{ role: string; group_status: string; businesses: Array<{ business_id: string }> }>(
      'SELECT private.genuine_group_scope_682($1,$2) r', [staff.user, group]);
    expect({ role: scope.role, status: scope.group_status, ids: scope.businesses.map(b => b.business_id) })
      .toEqual({ role: 'group_admin', status: 'active', ids: [mine.id] });
    // ES5: being a Waaiio admin never grants the group area. An unknown group is indistinguishable
    // from one the caller cannot see, so a route answers 404 and never 403.
    expect(await value<string | null>('SELECT private.genuine_group_scope_682($1,$2) r', [admin, group])).toBeNull();
    expect(await value<string | null>('SELECT private.genuine_group_scope_682($1,$2) r', [staff.user, other])).toBeNull();
    expect(await value<string | null>('SELECT private.genuine_group_scope_682($1,$2) r', [staff.user, randomUUID()])).toBeNull();
    expect(await value<string | null>('SELECT private.genuine_group_scope_682($1,$2) r', [theirs.owner, group])).toBeNull();
  });

  it('shows a pending or removed brand to nobody in the group', async () => {
    const group = await openGroup();
    const staff = await groupAdmin(group);
    const pendingShop = await brand(), removedShop = await brand();
    await requested(group, pendingShop);
    const removedLink = await requested(group, removedShop);
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [removedShop.owner, removedLink])).toBe('approved');
    expect(await value<string>('SELECT private.genuine_group_link_remove_682($1,$2,NULL) r', [removedShop.owner, removedLink])).toBe('removed');
    const scope = await value<{ businesses: unknown[] }>('SELECT private.genuine_group_scope_682($1,$2) r', [staff.user, group]);
    expect(scope.businesses).toEqual([]);
  });

  it('closes a group, ends its live links and shows its users the closed state', async () => {
    const group = await openGroup();
    const staff = await groupAdmin(group);
    const active = await brand(), pending = await brand();
    const activeLink = await requested(group, active);
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [active.owner, activeLink])).toBe('approved');
    await requested(group, pending);
    expect(await value<string>('SELECT private.genuine_group_close_682($1,$2) r', [support, group])).toBe('unavailable');
    expect(await value<string>('SELECT private.genuine_group_close_682($1,$2) r', [admin, group])).toBe('closed');
    expect((await db.query('SELECT status FROM private.genuine_group_links_681 WHERE group_id=$1 ORDER BY requested_at', [group])).rows
      .map(row => row.status)).toEqual(['removed', 'removed']);
    const scope = await value<{ group_status: string; businesses: unknown[] }>('SELECT private.genuine_group_scope_682($1,$2) r', [staff.user, group]);
    expect({ status: scope.group_status, businesses: scope.businesses }).toEqual({ status: 'closed', businesses: [] });
    // A closed group accepts nothing further, and closing it again is refused.
    expect(await value<string>('SELECT private.genuine_group_close_682($1,$2) r', [admin, group])).toBe('unavailable');
    expect(await value<string>('SELECT private.genuine_group_member_invite_682($1,$2,$3,$4,$5) r',
      [admin, group, 'late@company.test', 'viewer', hex()])).toBe('unavailable');
    const audit = (await db.query(
      "SELECT business_ids FROM private.genuine_group_audit_681 WHERE group_id=$1 AND action='group_closed'", [group])).rows[0];
    expect(new Set(audit.business_ids)).toEqual(new Set([active.id, pending.id]));
  });

  it('keeps one switch per scope, refuses group view for a single brand, and notices only a group start', async () => {
    const group = await openGroup();
    const shop = await brand();
    expect(await value<string>('SELECT private.genuine_group_addon_set_682($1,NULL,$2,$3,true) r', [admin, shop.id, 'group_view'])).toBe('unavailable');
    expect(await value<string>('SELECT private.genuine_group_addon_set_682($1,$2,$3,$4,true) r', [admin, group, shop.id, 'exports'])).toBe('unavailable');
    expect(await value<string>('SELECT private.genuine_group_addon_set_682($1,NULL,NULL,$2,true) r', [admin, 'exports'])).toBe('unavailable');
    expect(await value<string>('SELECT private.genuine_group_addon_set_682($1,$2,NULL,$3,true) r', [admin, group, 'group_view'])).toBe('enabled');
    expect(await value<string>('SELECT private.genuine_group_addon_set_682($1,$2,NULL,$3,true) r', [admin, group, 'group_view'])).toBe('already');
    expect(await value<string>('SELECT private.genuine_group_addon_set_682($1,$2,NULL,$3,false) r', [admin, group, 'group_view'])).toBe('disabled');
    expect(await value<string>('SELECT private.genuine_group_addon_set_682($1,$2,NULL,$3,true) r', [admin, group, 'exports'])).toBe('enabled');
    expect(await value<string>('SELECT private.genuine_group_addon_set_682($1,NULL,$2,$3,true) r', [admin, shop.id, 'feed'])).toBe('enabled');
    expect(await value<string>('SELECT count(*)::text r FROM private.genuine_group_addons_681 WHERE group_id=$1', [group])).toBe('2');
    // EQ23 A: the group is told when its own files or feed start; a brand switch writes no group notice.
    expect((await db.query("SELECT kind,addon FROM private.genuine_group_notices_681 WHERE group_id=$1 AND kind='addon_switched_on'", [group])).rows)
      .toEqual([{ kind: 'addon_switched_on', addon: 'exports' }]);
  });

  it('moves the global feed switch one revision at a time and audits it without a group', async () => {
    expect(await value<string>('SELECT private.genuine_feed_global_set_682($1,false) r', [admin])).toBe('already');
    expect(await value<string>('SELECT private.genuine_feed_global_set_682($1,true) r', [admin])).toBe('enabled');
    expect(await value<string>('SELECT private.genuine_feed_global_set_682($1,true) r', [admin])).toBe('already');
    const row = (await db.query('SELECT enabled,revision,changed_by FROM private.genuine_feed_global_681 WHERE singleton')).rows[0];
    expect({ enabled: row.enabled, revision: Number(row.revision), by: row.changed_by }).toEqual({ enabled: true, revision: 1, by: admin });
    const audit = (await db.query(
      "SELECT group_id,actor_kind,business_ids FROM private.genuine_group_audit_681 WHERE action='feed_global_changed'")).rows;
    expect(audit).toEqual([{ group_id: null, actor_kind: 'platform_admin', business_ids: [] }]);
  });

  it('refuses a group name or contract reference the storage would not accept', async () => {
    for (const [name, contract] of [['', 'ENT-1'], ['  ', 'ENT-1'], ['Good', ''], ['Bad\u0007name', 'ENT-1'], ['Good', 'ENT\u00071'],
      ['x'.repeat(121), 'ENT-1'], ['Good', 'x'.repeat(81)]] as const) {
      expect({ name, contract, id: await value<string | null>('SELECT private.genuine_group_create_682($1,$2,$3) r', [admin, name, contract]) })
        .toEqual({ name, contract, id: null });
    }
    const id = await createGroup(admin, '  Sample Drinks Group  ');
    expect(await value<string>('SELECT name r FROM private.genuine_groups_681 WHERE id=$1', [id])).toBe('Sample Drinks Group');
  });

  it('refuses every action against a brand that is not active', async () => {
    const group = await openGroup();
    const shop = await brand();
    await db.query("UPDATE public.businesses SET status='suspended' WHERE id=$1", [shop.id]);
    expect(await value<string>('SELECT private.genuine_group_contract_set_682($1,$2,$3,true) r', [admin, group, shop.id])).toBe('unavailable');
    expect(await value<string>('SELECT private.genuine_group_addon_set_682($1,NULL,$2,$3,true) r', [admin, shop.id, 'feed'])).toBe('unavailable');
    await db.query("UPDATE public.businesses SET status='active' WHERE id=$1", [shop.id]);
    const linkId = await requested(group, shop);
    await db.query("UPDATE public.businesses SET status='suspended' WHERE id=$1", [shop.id]);
    expect(await value<string>('SELECT private.genuine_group_link_decide_682($1,$2,true,NULL) r', [shop.owner, linkId])).toBe('unavailable');
  });
});
