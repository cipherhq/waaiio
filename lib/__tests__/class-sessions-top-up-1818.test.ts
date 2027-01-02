/**
 * #1818: class sessions stopped 28 days after a class was created or edited, because generate_class_sessions only
 * ran then. The daily cleanup cron now tops them up (lib/classes/top-up-sessions.ts).
 *
 * The database here is an in-memory stand-in. Its generate_class_sessions adds one session a week for 28 days and
 * skips dates that already exist, as the real one does (ON CONFLICT DO NOTHING); the real generator is unchanged.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';

const m = vi.hoisted(() => ({ report: vi.fn(), log: vi.fn(), ctx: vi.fn(), db: null as unknown }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: m.report }));
vi.mock('@/lib/logger', () => {
  const log = { warn: m.log, error: m.log, info: m.log, debug: m.log };
  // withContext(ctx).error(msg): record the context with the message, so a test can check the service id was logged
  const withContext = (ctx: Record<string, unknown>) => {
    const record = (msg: string) => { m.ctx(ctx, msg); m.log(msg); };
    return { warn: record, error: record, info: record, debug: record };
  };
  return { logger: { ...log, withContext } };
});
vi.mock('@/lib/channels/own-number-notice', async (orig) => ({ within: (await orig<typeof import('@/lib/channels/own-number-notice')>()).within, syncAllNoticeAddresses: async () => 0 }));
vi.mock('@/lib/channels/own-number-cleanup', () => ({ cleanUpOwnNumberAttempts: async () => 0 }));
vi.mock('@/lib/channels/own-number-notify', () => ({ retryOwnerNotices: async () => 0 }));
vi.mock('@/lib/channels/own-number-erase', () => ({ eraseLeftNumberKeys: async () => 0 }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.db }));

import { topUpClassSessions } from '@/lib/classes/top-up-sessions';
import { GET as cleanupJob } from '@/app/api/cron/cleanup/route';

const NOW = new Date('2027-01-02T03:00:00Z');
const TODAY = '2027-01-02';

type Row = Record<string, unknown>;
interface FakeDb {
  tables: Record<string, Row[]>;
  rpcCalls: string[];
  failFor: Set<string>;
  failRead?: string;
  hangRead?: string;
  throwFor: Set<string>;
  zeroFor: Set<string>;
  from: (t: string) => unknown;
  rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
}

function fakeDb(tables: Record<string, Row[]>): FakeDb {
  const db: FakeDb = {
    tables: { class_sessions: [], bookings: [], orders: [], processed_webhook_events: [], conversation_states: [], ...tables },
    rpcCalls: [],
    failFor: new Set(),
    throwFor: new Set(),
    zeroFor: new Set(),
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = [];
      let orderBy: string | null = null;
      let range: [number, number] | null = null;
      const q: Record<string, unknown> = {};
      const chain = (f?: (r: Row) => boolean) => { if (f) filters.push(f); return q; };
      q.select = () => chain();
      q.update = () => chain();
      q.delete = () => chain();
      q.eq = (c: string, v: unknown) => chain((r) => r[c] === v);
      q.neq = (c: string, v: unknown) => chain((r) => r[c] !== v);
      q.lt = (c: string, v: string) => chain((r) => String(r[c]) < v);
      q.lte = (c: string, v: string) => chain((r) => String(r[c]) <= v);
      q.gte = (c: string, v: string) => chain((r) => String(r[c]) >= v);
      q.in = (c: string, vs: unknown[]) => chain((r) => vs.includes(r[c]));
      // only the shape top-up uses: "col.is.null,col.gte.VALUE"
      q.or = (expr: string) => {
        const m2 = /^(\w+)\.is\.null,(\w+)\.gte\.(.+)$/.exec(expr);
        if (!m2) throw new Error(`fake db: unsupported or(${expr})`);
        return chain((r) => r[m2[1]] === null || String(r[m2[2]]) >= m2[3]);
      };
      q.order = (c: string) => { orderBy = c; return q; };
      q.range = (from: number, to: number) => { range = [from, to]; return q; };
      q.then = (resolve: (v: unknown) => unknown) => {
        if (db.hangRead === table) return new Promise(() => {}); // never answers
        if (db.failRead === table) return Promise.resolve({ data: null, error: { message: `${table} down` } }).then(resolve);
        let rows = (db.tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
        if (orderBy) { const k = orderBy; rows = [...rows].sort((a, b) => String(a[k]).localeCompare(String(b[k]))); }
        if (range) rows = rows.slice(range[0], range[1] + 1);
        // PostgREST returns at most 1,000 rows per request, whatever was asked for
        return Promise.resolve({ data: rows.slice(0, 1000), error: null }).then(resolve);
      };
      return q;
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn !== 'generate_class_sessions') return { data: null, error: null };
      const id = args.p_service_id as string;
      db.rpcCalls.push(id);
      expect(args.p_days_ahead).toBe(28);
      if (db.failFor.has(id)) return { data: null, error: { message: 'boom' } };
      if (db.throwFor.has(id)) throw new Error('network down');
      if (db.zeroFor.has(id)) return { data: 0, error: null }; // can never generate (e.g. inactive instructor)
      let added = 0;
      for (let day = 0; day <= 28; day += 7) {
        const date = new Date(NOW.getTime() + day * 86_400_000).toISOString().slice(0, 10);
        if (!db.tables.class_sessions.some((s) => s.service_id === id && s.date === date)) {
          db.tables.class_sessions.push({ id: `gen-${id}-${date}`, service_id: id, date });
          added++;
        }
      }
      return { data: added, error: null };
    },
  };
  return db;
}

const rule = (service_id: string, extra: Row = {}) => ({ id: `rule-${service_id}`, service_id, is_active: true, effective_from: '2026-10-01', effective_until: null, ...extra });
const cls = (id: string, business_id = 'biz-ok', extra: Row = {}) => ({ id, business_id, is_class: true, is_active: true, ...extra });

function world() {
  return fakeDb({
    businesses: [{ id: 'biz-ok', status: 'active' }, { id: 'biz-suspended', status: 'suspended' }, { id: 'biz-pending', status: 'pending' }],
    services: [
      cls('yoga'),
      cls('pilates'),
      cls('inactive-class', 'biz-ok', { is_active: false }),
      cls('not-a-class', 'biz-ok', { is_class: false }),
      cls('suspended-biz-class', 'biz-suspended'),
      cls('pending-biz-class', 'biz-pending'),
      cls('inactive-rule-class'),
      cls('expired-rule-class'),
      cls('future-rule-class'),
    ],
    class_recurrence_rules: [
      rule('yoga'), rule('pilates'), rule('inactive-class'), rule('not-a-class'), rule('suspended-biz-class'), rule('pending-biz-class'),
      rule('inactive-rule-class', { is_active: false }),
      rule('expired-rule-class', { effective_until: '2027-01-01' }),
      rule('future-rule-class', { effective_from: '2027-03-01' }),
    ],
  });
}

const run = (db: FakeDb, opts: Partial<Parameters<typeof topUpClassSessions>[1]> = {}) =>
  topUpClassSessions(db as never, { deadlineMs: Number.MAX_SAFE_INTEGER, now: NOW, ...opts });

beforeEach(() => {
  m.report.mockReset(); m.log.mockReset(); m.ctx.mockReset();
  // The route uses the real clock: pin it to the fixtures' date, so the horizon never reaches the fixture dates
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => { vi.useRealTimers(); });

describe('#1818 cleanup cron tops up class sessions', () => {
  it('the daily cleanup route generates sessions for an eligible class that has run out (fails on main: nothing called the generator)', async () => {
    const db = world();
    db.tables.class_sessions.push({ service_id: 'yoga', date: '2026-11-09' }); // Morning Yoga stopped on 9 Nov
    m.db = db;
    process.env.CRON_SECRET = 'fixture';
    const res = await cleanupJob(new NextRequest('https://waaiio.test/api/cron/cleanup', { headers: { authorization: 'Bearer fixture' } }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(db.rpcCalls).toContain('yoga');
    expect(db.tables.class_sessions.filter((s) => s.service_id === 'yoga' && String(s.date) >= TODAY).length).toBe(5);
    expect(body.ok).toBe(true);
    expect(body.classSessions).toMatchObject({ eligible: 2, processed: 2, failed: 0, remaining: 0 });
  });

  it('a top-up failure never fails the rest of the cleanup route', async () => {
    const db = world();
    db.failRead = 'class_recurrence_rules';
    m.db = db;
    process.env.CRON_SECRET = 'fixture';
    const res = await cleanupJob(new NextRequest('https://waaiio.test/api/cron/cleanup', { headers: { authorization: 'Bearer fixture' } }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.classSessions).toEqual({ error: true });
    expect(m.report).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ op: 'class_sessions_top_up', job: 'cleanup' }));
  });

  it('a database call that never answers: the route stops waiting at 45 s and still answers ok', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(NOW);
    const db = world();
    db.hangRead = 'class_recurrence_rules';
    m.db = db;
    process.env.CRON_SECRET = 'fixture';
    const pending = cleanupJob(new NextRequest('https://waaiio.test/api/cron/cleanup', { headers: { authorization: 'Bearer fixture' } }));
    await vi.advanceTimersByTimeAsync(45_000);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, classSessions: { error: true } });
    expect(m.report).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ op: 'class_sessions_top_up' }));
  });

  it('skips inactive classes, non-classes, suspended or pending businesses, and inactive, expired or not-yet-started rules', async () => {
    const db = world();
    const result = await run(db);
    expect(db.rpcCalls.sort()).toEqual(['pilates', 'yoga']);
    expect(result).toMatchObject({ eligible: 2, processed: 2, failed: 0, remaining: 0 });
  });

  it('processes a bounded batch, the class whose furthest future session is soonest first, and reports what is left', async () => {
    const db = world();
    db.tables.class_sessions.push({ service_id: 'yoga', date: '2027-01-20' }, { service_id: 'pilates', date: '2027-01-05' });
    const result = await run(db, { maxClasses: 1 });
    expect(db.rpcCalls).toEqual(['pilates']);
    expect(result).toMatchObject({ eligible: 2, processed: 1, remaining: 1 });
  });

  it('a class with no future session goes before one that still has some', async () => {
    const db = world();
    db.tables.class_sessions.push({ service_id: 'pilates', date: '2027-01-05' });
    await run(db, { maxClasses: 1 });
    expect(db.rpcCalls).toEqual(['yoga']);
  });

  it('stops starting classes at the time budget and leaves the rest for the next night', async () => {
    const db = world();
    let t = 0;
    const result = await run(db, { deadlineMs: 1, clock: () => t++ });
    expect(db.rpcCalls).toHaveLength(1);
    expect(result).toMatchObject({ eligible: 2, processed: 1, remaining: 1 });
  });

  it("one class's error is logged with its id and the others still run", async () => {
    const db = world();
    db.failFor.add('pilates');
    // pilates (furthest session 3 Jan) goes before yoga (furthest 23 Jan), so its failure comes first
    db.tables.class_sessions.push({ service_id: 'pilates', date: '2027-01-03' }, { service_id: 'yoga', date: '2027-01-23' });
    const result = await run(db);
    expect(db.rpcCalls).toEqual(['pilates', 'yoga']);
    expect(result).toMatchObject({ processed: 2, failed: 1, remaining: 0 });
    expect(result.generated).toBe(4); // yoga: 5 weekly dates, 1 of them (23 Jan) already there
    expect(m.ctx).toHaveBeenCalledWith(expect.objectContaining({ serviceId: 'pilates' }), expect.stringContaining('generate_class_sessions failed: boom'));
    expect(m.ctx).not.toHaveBeenCalledWith(expect.objectContaining({ serviceId: 'yoga' }), expect.anything());
  });

  it('a generator call that throws is logged with its service id and the others still run', async () => {
    const db = world();
    db.throwFor.add('pilates');
    db.tables.class_sessions.push({ id: 's-p', service_id: 'pilates', date: '2027-01-03' }, { id: 's-y', service_id: 'yoga', date: '2027-01-23' });
    const result = await run(db);
    expect(db.rpcCalls).toEqual(['pilates', 'yoga']);
    expect(result).toMatchObject({ processed: 2, failed: 1, remaining: 0, generated: 4 });
    expect(m.ctx).toHaveBeenCalledWith(expect.objectContaining({ serviceId: 'pilates' }), expect.stringContaining('generate_class_sessions threw: network down'));
  });

  it('more than 1,000 rules: every class is found, not only the first page, and remaining counts them all', async () => {
    const ids = Array.from({ length: 1205 }, (_, i) => `cls-${String(i).padStart(4, '0')}`);
    const db = fakeDb({
      businesses: [{ id: 'biz-ok', status: 'active' }],
      services: ids.map((id) => cls(id)),
      class_recurrence_rules: ids.map((id) => rule(id)),
    });
    const result = await run(db, { maxClasses: 5 });
    expect(result).toMatchObject({ eligible: 1205, processed: 5, remaining: 1200 });
  });

  it('more than 1,000 future sessions in one chunk: the furthest date of each class is read past the first page', async () => {
    const db = world();
    // yoga has 1,100 future sessions, the furthest (and the only one after 1 Feb) last by id; pilates ends on 20 Jan
    db.tables.class_sessions.push({ id: 'a-pilates', service_id: 'pilates', date: '2027-01-20' });
    for (let i = 0; i < 1100; i++) db.tables.class_sessions.push({ id: `y-${String(i).padStart(4, '0')}`, service_id: 'yoga', date: '2027-01-10' });
    db.tables.class_sessions.push({ id: 'y-9999', service_id: 'yoga', date: '2027-02-15' });
    await run(db, { maxClasses: 1 });
    // unpaged, yoga's furthest would read as 10 Jan and go first; paged, pilates (20 Jan) is sooner
    expect(db.rpcCalls).toEqual(['pilates']);
  });

  it('a second run changes nothing when the sessions already exist', async () => {
    const db = world();
    const first = await run(db);
    const before = JSON.stringify(db.tables.class_sessions);
    const second = await run(db);
    expect(first.generated).toBe(10);
    expect(second).toMatchObject({ processed: 2, generated: 0, failed: 0 });
    expect(JSON.stringify(db.tables.class_sessions)).toBe(before);
  });

  it('no eligible class: no generator call', async () => {
    const db = fakeDb({ businesses: [], services: [], class_recurrence_rules: [] });
    expect(await run(db)).toEqual({ eligible: 0, processed: 0, generated: 0, failed: 0, remaining: 0 });
    expect(db.rpcCalls).toEqual([]);
  });

  it('200+ classes that can never generate sort first every night, and a healthy class behind them is still reached within about n / 50 nights', async () => {
    const stuck = Array.from({ length: 230 }, (_, i) => `stuck-${String(i).padStart(3, '0')}`);
    const db = fakeDb({
      businesses: [{ id: 'biz-ok', status: 'active' }],
      services: [...stuck, 'healthy'].map((id) => cls(id)),
      class_recurrence_rules: [...stuck, 'healthy'].map((id) => rule(id)),
    });
    for (const id of stuck) db.zeroFor.add(id);
    // the healthy class still has a session, so soonest-first puts it after all 230 stuck ones (none left)
    db.tables.class_sessions.push({ id: 's-h', service_id: 'healthy', date: '2027-01-20' }); // stays in the future for every night checked
    const bound = Math.ceil(231 / 50); // the stated bound at the 200-class cap
    let reachedOnNight = 0;
    for (let night = 0; night < bound && !reachedOnNight; night++) {
      db.rpcCalls.length = 0;
      await run(db, { now: new Date(NOW.getTime() + night * 86_400_000) });
      if (db.rpcCalls.includes('healthy')) reachedOnNight = night + 1;
    }
    expect(reachedOnNight).toBeGreaterThan(0);
    expect(reachedOnNight).toBeLessThanOrEqual(bound);
  });

  it('the batch is soonest-first in 3 of 4 slots, and the same list on the same day gives the same batch', async () => {
    const { pickBatch } = await import('@/lib/classes/top-up-sessions');
    // 1,003 classes: the window starts at (day number x 50) mod 1,003, away from the soonest-first range
    const ordered = Array.from({ length: 1003 }, (_, i) => `c${String(i).padStart(4, '0')}`);
    const day = Math.floor(NOW.getTime() / 86_400_000);
    const a = pickBatch(ordered, 200, NOW);
    expect(a).toEqual(pickBatch(ordered, 200, NOW));
    expect(new Set(a).size).toBe(200);
    expect(a.filter((_, i) => i % 4 !== 3)).toEqual(ordered.slice(0, 150));
    // the next day the rotating share moves on by 50 places
    const b = pickBatch(ordered, 200, new Date(NOW.getTime() + 86_400_000));
    const rotA = a.filter((_, i) => i % 4 === 3);
    const rotB = b.filter((_, i) => i % 4 === 3);
    expect(ordered.indexOf(rotA[0])).toBe((day * 50) % 1003);
    expect(rotA).toEqual(ordered.slice((day * 50) % 1003, (day * 50) % 1003 + 50));
    expect(ordered.indexOf(rotB[0])).toBe(((day + 1) * 50) % 1003);
  });
});
