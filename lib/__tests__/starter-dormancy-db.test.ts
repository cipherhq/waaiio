/**
 * M713 — Starter quiet-shop pause (F19/F16), against real PostgreSQL on the full migration replay.
 * FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Synthetic only — no country's real pricing appears. The one enabled country is a throwaway 'ZZ' set
 * via a config version here; country 'YY' is left off to prove the default-off / disabled path. The
 * pause is COMPUTED (no stored flag), so these assert the clock formula and the notice state machine.
 *
 * All business/payment dates are anchored to now()+10y and queried at offsets around it, so the
 * starter_dormancy config version written here (effective_from now()) is always the latest
 * effective_from <= as_of and authoritative, regardless of the template's own config history.
 *
 * Proven against the live chain:
 *  - catalog: starter_dormancy_private.{country_dormancy_setting, is_starter_dormant,
 *    due_dormancy_owner_notices, record_dormancy_notice} are SECURITY DEFINER, search_path pinned,
 *    service_role-only; the 3 public wrappers are SECURITY INVOKER, service_role-only; the
 *    starter_dormancy_notices guard table has RLS on, no anon/authenticated read, and no
 *    anon/authenticated/service_role write (writes go only through the DEFINER recorder).
 *  - F19 pause: a free shop quiet (no success subscription payment amount>0, no completed top-up, and no
 *    successful customer-order payment) for the country's full N calendar months is paused, and not one day
 *    before; a success upgrade/renewal payment, a completed messaging top-up, OR a successful customer-order
 *    payment (Owner 2026-12-27: orders count as activity) resets the clock to resume the same day; nothing
 *    else (e.g. an inbound message, which the resolver never reads; a failed/zero/soft-deleted order) resets it.
 *  - paid plans: a shop on a paying tier is never paused, even when quiet in an enabled country.
 *  - country gate: a country with no starter_dormancy.by_country entry resolves to disabled → never paused.
 *  - M505 anchor: the clock starts at the most recent successful downgrade receipt, so Pro-era quiet time
 *    does not pre-satisfy the Starter clock.
 *  - F16 notices: due_dormancy_owner_notices surfaces 'warning_7day' in the 7 days before pause_at and
 *    'paused_day' from pause_at on; record_dormancy_notice claims an owner notice once-ever per episode
 *    and rate-limits the customer pointer to once per window.
 *  - inertness: with no by_country entry a shop resolves to not-paused, so production (no NG value) pauses
 *    nothing until the Owner switches dormancy on per country.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M713 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function attrs(sig: string) {
  const row = sql(`SELECT json_build_object('schema', pronamespace::regnamespace::text,
    'secdef', prosecdef, 'config', proconfig) FROM pg_proc WHERE oid = '${sig}'::regprocedure`);
  return JSON.parse(row) as { schema: string; secdef: boolean; config: string[] | null };
}
const canExec = (role: string, sig: string) => sql(`SELECT has_function_privilege('${role}', '${sig}'::regprocedure, 'EXECUTE')`);
const tablePriv = (role: string, priv: string) => sql(`SELECT has_table_privilege('${role}', 'public.starter_dormancy_notices', '${priv}')`);

const SETTING = 'starter_dormancy_private.country_dormancy_setting(text,timestamptz)';
const RESOLVE = 'starter_dormancy_private.is_starter_dormant(uuid,timestamptz)';
const DUE = 'starter_dormancy_private.due_dormancy_owner_notices(timestamptz)';
const RECORD = 'starter_dormancy_private.record_dormancy_notice(uuid,text,text,date,interval,timestamptz)';
const WRAP_RESOLVE = 'public.is_starter_dormant(uuid,timestamptz)';
const WRAP_DUE = 'public.due_dormancy_owner_notices(timestamptz)';
const WRAP_RECORD = 'public.record_dormancy_notice(uuid,text,text,date,interval,timestamptz)';

// Base anchor far in the future so our config version is always the authoritative latest.
const BASE = `(now() + interval '10 years')`;

/** Seed one owner + business. tier 'free' = Starter. created_at offset in days from BASE. Returns id. */
function seedBusiness(country: string, tier: string, createdOffsetDays: number): string {
  const uid = randomUUID(), biz = randomUUID();
  sql(`
    INSERT INTO auth.users(id, email, raw_app_meta_data) VALUES ('${uid}', 'm713-${uid}@test.local', '{}');
    INSERT INTO public.profiles(id, email) VALUES ('${uid}', 'm713-${uid}@test.local') ON CONFLICT DO NOTHING;
    INSERT INTO public.businesses(id, owner_id, name, slug, address, city, phone, country_code, subscription_tier, created_at)
    VALUES ('${biz}', '${uid}', 'M713 ${biz}', 'biz-${biz}', '1 St', 'Lagos', '+2348${Math.floor(Math.random()*1e9)}',
            '${country}', '${tier}', ${BASE} + make_interval(days => ${createdOffsetDays}));`);
  return biz;
}
/** A successful subscription payment (amount>0 upgrade/renewal, or a 0 downgrade receipt) at BASE+offset. */
function seedPayment(biz: string, action: 'upgrade' | 'renewal' | 'downgrade', amount: number, offsetDays: number) {
  sql(`INSERT INTO public.subscription_payments(business_id, amount, gateway, plan, action, status, created_at)
       VALUES ('${biz}', ${amount}, 'paystack', 'pro', '${action}', 'success',
               ${BASE} + make_interval(days => ${offsetDays}));`);
}
/** A completed messaging top-up at BASE+offset. */
function seedTopup(biz: string, offsetDays: number) {
  sql(`INSERT INTO public.messaging_topup_purchases(business_id, owner_id, package_amount_minor, currency_code, gateway, status, completed_at)
       SELECT '${biz}', owner_id, 200000, 'NGN', 'paystack', 'completed', ${BASE} + make_interval(days => ${offsetDays})
       FROM public.businesses WHERE id = '${biz}';`);
}
/**
 * A successful customer-order payment of `amount` at BASE+offset (Owner 2026-12-27: orders count
 * as activity). The payments table's fee/alert/identity triggers are irrelevant to the dormancy
 * clock, so the seed bypasses them with session_replication_role; the clock reads the row directly.
 */
function seedOrder(biz: string, amount: number, offsetDays: number, opts: { status?: string; deleted?: boolean } = {}) {
  const status = opts.status ?? 'success';
  const del = opts.deleted ? `${BASE} + make_interval(days => ${offsetDays})` : 'NULL';
  sql(`SET session_replication_role = replica;
       INSERT INTO public.payments(business_id, amount, currency, gateway_reference, status, paid_at, created_at, deleted_at)
       VALUES ('${biz}', ${amount}, 'NGN', 'm713-ord-${randomUUID()}', '${status}',
               ${BASE} + make_interval(days => ${offsetDays}), ${BASE} + make_interval(days => ${offsetDays}), ${del});`);
}
/** is_starter_dormant(biz, BASE+offset) → parsed jsonb. */
function resolveAt(biz: string, offsetDays: number): { paused: boolean; enabled?: boolean; is_starter?: boolean; episode_anchor?: string; pause_at?: string } {
  return JSON.parse(sql(`SELECT starter_dormancy_private.is_starter_dormant('${biz}', ${BASE} + make_interval(days => ${offsetDays}))`));
}

// Enable dormancy for throwaway country ZZ (months 2); global off; YY left absent (→ off).
sql(`INSERT INTO public.platform_config_versions(config_snapshot, effective_from)
     VALUES ('{"starter_dormancy":{"enabled":false,"months":2,"by_country":{"ZZ":{"enabled":true,"months":2}}}}'::jsonb, now());`);

describe('M713 catalog contract', () => {
  it('private functions are SECURITY DEFINER, search_path pinned, service_role-only', () => {
    for (const sig of [SETTING, RESOLVE, DUE, RECORD]) {
      const a = attrs(sig);
      expect(a.secdef, sig).toBe(true);
      expect(a.config, sig).toEqual(['search_path=""']);
      expect(canExec('anon', sig), sig).toBe('f');
      expect(canExec('authenticated', sig), sig).toBe('f');
      expect(canExec('service_role', sig), sig).toBe('t');
    }
  });
  it('public wrappers are SECURITY INVOKER, search_path pinned, service_role-only', () => {
    for (const sig of [WRAP_RESOLVE, WRAP_DUE, WRAP_RECORD]) {
      const a = attrs(sig);
      expect(a.secdef, sig).toBe(false);
      expect(a.config, sig).toEqual(['search_path=""']);
      expect(canExec('anon', sig), sig).toBe('f');
      expect(canExec('authenticated', sig), sig).toBe('f');
      expect(canExec('service_role', sig), sig).toBe('t');
    }
  });
  it('guard table has RLS on, no anon/authenticated read, no direct write', () => {
    expect(sql(`SELECT relrowsecurity FROM pg_class WHERE oid='public.starter_dormancy_notices'::regclass`)).toBe('t');
    expect(tablePriv('anon', 'SELECT')).toBe('f');
    expect(tablePriv('authenticated', 'SELECT')).toBe('f');
    expect(tablePriv('service_role', 'SELECT')).toBe('t');
    for (const role of ['service_role', 'anon', 'authenticated']) {
      for (const priv of ['INSERT', 'UPDATE', 'DELETE']) {
        expect(sql(`SELECT has_table_privilege('${role}', 'public.starter_dormancy_notices', '${priv}')`), `${role}/${priv}`).toBe('f');
      }
    }
  });
});

describe('M713 pause clock', () => {
  it('pauses at the full 2 months and not one day before', () => {
    const biz = seedBusiness('ZZ', 'free', 0); // signs up at BASE
    // exact boundary: pause_at = BASE + 2 months. Its length in days depends on today's date
    // (59 when BASE falls on 31 December, since 31 Dec + 2 months = 28 Feb), so never hard-code it.
    const twoMo = Number(sql(`SELECT EXTRACT(day FROM ( (${BASE} + interval '2 months') - ${BASE} ))`));
    expect(resolveAt(biz, twoMo - 2).paused).toBe(false);                // < 2 months
    expect(resolveAt(biz, twoMo - 1).paused).toBe(false);
    expect(resolveAt(biz, twoMo).paused).toBe(true);
    expect(resolveAt(biz, 70).paused).toBe(true);                        // well past
    expect(resolveAt(biz, 70).is_starter).toBe(true);
  });

  it('a successful upgrade/renewal payment resets the clock (resume same day)', () => {
    const biz = seedBusiness('ZZ', 'free', 0);
    expect(resolveAt(biz, 70).paused).toBe(true);                        // would be paused
    seedPayment(biz, 'renewal', 150_00, 65);                            // pays on day 65
    expect(resolveAt(biz, 66).paused).toBe(false);                       // resumed next day
    expect(resolveAt(biz, 65 + 70).paused).toBe(true);                   // quiet again 2+ months later
  });

  it('a completed messaging top-up resets the clock', () => {
    const biz = seedBusiness('ZZ', 'free', 0);
    seedTopup(biz, 65);
    expect(resolveAt(biz, 66).paused).toBe(false);
    expect(resolveAt(biz, 65 + 70).paused).toBe(true);
  });

  it('a successful customer-order payment resets the clock (Owner 2026-12-27: orders count)', () => {
    const biz = seedBusiness('ZZ', 'free', 0);
    expect(resolveAt(biz, 70).paused).toBe(true);                        // would be paused while quiet
    seedOrder(biz, 5_000_00, 65);                                        // a customer order succeeds on day 65
    expect(resolveAt(biz, 66).paused).toBe(false);                       // resumed next day
    expect(resolveAt(biz, 65 + 70).paused).toBe(true);                   // quiet again 2+ months after the order
  });

  it('a customer order inside the window prevents the signup-based pause (orders count)', () => {
    const biz = seedBusiness('ZZ', 'free', 0);
    // The day the shop WOULD pause with no activity — derived from calendar months, not a fixed 60.
    const signupPauseDay = Number(sql(`SELECT EXTRACT(day FROM ( (${BASE} + interval '2 months') - ${BASE} ))`));
    seedOrder(biz, 2_000_00, signupPauseDay - 5);                        // a customer order just before that boundary
    expect(resolveAt(biz, signupPauseDay - 1).paused).toBe(false);       // before the signup boundary: still active
    expect(resolveAt(biz, signupPauseDay).paused).toBe(false);           // the order reset the clock → not paused here
  });

  it('a failed, zero-amount, or soft-deleted order payment does NOT reset the clock', () => {
    const biz = seedBusiness('ZZ', 'free', 0);
    seedOrder(biz, 5_000_00, 65, { status: 'failed' });                  // not success
    seedOrder(biz, 0,        66, { status: 'success' });                 // amount 0
    seedOrder(biz, 5_000_00, 67, { deleted: true });                     // soft-deleted
    expect(resolveAt(biz, 70).paused).toBe(true);                        // none counts → still paused
  });

  it('nothing but a payment/top-up resets it — a quiet shop stays paused as time passes', () => {
    const biz = seedBusiness('ZZ', 'free', 0);
    expect(resolveAt(biz, 70).paused).toBe(true);
    expect(resolveAt(biz, 400).paused).toBe(true);                       // still quiet much later
  });

  it('a paying plan is never paused, even when quiet in an enabled country', () => {
    const biz = seedBusiness('ZZ', 'growth', 0);
    const r = resolveAt(biz, 400);
    expect(r.paused).toBe(false);
    expect(r.is_starter).toBe(false);
  });

  it('a country with no dormancy entry is never paused (default off / inert)', () => {
    const biz = seedBusiness('YY', 'free', 0);
    const r = resolveAt(biz, 400);
    expect(r.paused).toBe(false);
    expect(r.enabled).toBe(false);
  });

  it('the clock anchors at the latest downgrade receipt (Pro-era quiet does not count)', () => {
    const biz = seedBusiness('ZZ', 'free', 0);
    seedPayment(biz, 'downgrade', 0, 80);                               // entered Starter on day 80
    expect(resolveAt(biz, 80 + 40).paused).toBe(false);                 // 40 days after downgrade < 2 months
    expect(resolveAt(biz, 80 + 70).paused).toBe(true);                  // 70 days after downgrade
    expect(resolveAt(biz, 80 + 70).episode_anchor).toBe(
      sql(`SELECT (${BASE} + make_interval(days => 80))::date`));        // anchor = downgrade day, not signup
  });
});

describe('M713 owner-notice state machine', () => {
  it('due surfaces warning_7day before pause_at and paused_day after, once each per episode', () => {
    const biz = seedBusiness('ZZ', 'free', 0);
    const twoMo = Number(sql(`SELECT EXTRACT(day FROM ( (${BASE} + interval '2 months') - ${BASE} ))`));
    const dueKinds = (offset: number) =>
      sql(`SELECT COALESCE(string_agg(notice_kind, ','), '') FROM starter_dormancy_private.due_dormancy_owner_notices(${BASE} + make_interval(days => ${offset})) WHERE business_id = '${biz}'`);
    expect(dueKinds(twoMo - 5)).toBe('warning_7day');                   // within 7 days of pause
    expect(dueKinds(twoMo + 1)).toBe('paused_day');                     // after pause
    expect(dueKinds(10)).toBe('');                                      // far before: nothing due

    const anchor = resolveAt(biz, twoMo + 1).episode_anchor!;
    // record claims once-ever per episode; a second call does not re-claim.
    const claim = (kind: string, off: number) =>
      sql(`SELECT starter_dormancy_private.record_dormancy_notice('${biz}', '${kind}', '', '${anchor}', interval '0', ${BASE} + make_interval(days => ${off}))`);
    expect(claim('paused_day', twoMo + 1)).toBe('t');
    expect(claim('paused_day', twoMo + 2)).toBe('f');
    expect(dueKinds(twoMo + 3)).toBe('');                               // already recorded → no longer due
  });

  it('the customer pointer is rate-limited to once per window', () => {
    const biz = seedBusiness('ZZ', 'free', 0);
    const twoMo = Number(sql(`SELECT EXTRACT(day FROM ( (${BASE} + interval '2 months') - ${BASE} ))`));
    const anchor = resolveAt(biz, twoMo + 1).episode_anchor!;
    const pointer = (hoursFromPause: number) =>
      sql(`SELECT starter_dormancy_private.record_dormancy_notice('${biz}', 'customer_pointer', '2348000000001', '${anchor}', interval '24 hours', ${BASE} + make_interval(days => ${twoMo + 1}) + make_interval(hours => ${hoursFromPause}))`);
    expect(pointer(0)).toBe('t');       // first message → pointer sent
    expect(pointer(2)).toBe('f');       // 2h later → within window, suppressed
    expect(pointer(25)).toBe('t');      // 25h later → window elapsed, sent again
  });
});
