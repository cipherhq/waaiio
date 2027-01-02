/**
 * #1818: class sessions stopped 28 days after a class was created or edited, because generate_class_sessions only
 * ran then. The daily cleanup cron now tops them up (lib/classes/top-up-sessions.ts).
 *
 * The database here is an in-memory stand-in. Its generate_class_sessions adds one session a week for 28 days and
 * skips dates that already exist, as the real one does (ON CONFLICT DO NOTHING); the real generator is unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const m = vi.hoisted(() => ({ report: vi.fn(), log: vi.fn(), db: null as unknown }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: m.report }));
vi.mock('@/lib/logger', () => {
  const log = { warn: m.log, error: m.log, info: m.log, debug: m.log };
  return { logger: { ...log, withContext: () => log } };
});
vi.mock('@/lib/channels/own-number-notice', () => ({ syncAllNoticeAddresses: async () => 0 }));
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
  from: (t: string) => unknown;
  rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
}

function fakeDb(tables: Record<string, Row[]>): FakeDb {
  const db: FakeDb = {
    tables: { class_sessions: [], bookings: [], orders: [], processed_webhook_events: [], conversation_states: [], ...tables },
    rpcCalls: [],
    failFor: new Set(),
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = [];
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
      q.then = (resolve: (v: unknown) => unknown) => Promise.resolve(
        db.failRead === table ? { data: null, error: { message: `${table} down` } }
          : { data: (db.tables[table] ?? []).filter((r) => filters.every((f) => f(r))), error: null },
      ).then(resolve);
      return q;
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      if (fn !== 'generate_class_sessions') return { data: null, error: null };
      const id = args.p_service_id as string;
      db.rpcCalls.push(id);
      expect(args.p_days_ahead).toBe(28);
      if (db.failFor.has(id)) return { data: null, error: { message: 'boom' } };
      let added = 0;
      for (let day = 0; day <= 28; day += 7) {
        const date = new Date(NOW.getTime() + day * 86_400_000).toISOString().slice(0, 10);
        if (!db.tables.class_sessions.some((s) => s.service_id === id && s.date === date)) {
          db.tables.class_sessions.push({ service_id: id, date });
          added++;
        }
      }
      return { data: added, error: null };
    },
  };
  return db;
}

const rule = (service_id: string, extra: Row = {}) => ({ service_id, is_active: true, effective_from: '2026-10-01', effective_until: null, ...extra });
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

beforeEach(() => { m.report.mockReset(); m.log.mockReset(); });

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
    expect(m.log).toHaveBeenCalledWith(expect.stringContaining('generate_class_sessions failed: boom'));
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
});
