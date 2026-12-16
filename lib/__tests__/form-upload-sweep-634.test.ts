// Public form upload sweep (M634): the real cron route handler, with Storage and
// form_responses as an in-memory mocked boundary that behaves like Supabase
// (list() returns one folder level, folders have id null; contains() is jsonb @>).
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, any>;
const state = vi.hoisted(() => ({
  objects: new Map<string, string | null>(), // path -> created_at
  updated: new Map<string, string>(), // path -> updated_at (a rename may set it)
  responses: [] as Row[],
  buckets: new Set<string>(),
  listCalls: 0,
  lookups: 0,
  failLookup: false,
  failListPrefix: null as string | null,
  failRemove: false,
  reports: [] as Row[],
  logs: [] as unknown[],
}));

function list(prefix: string, opts: { limit: number; offset: number }) {
  state.listCalls++;
  if (state.failListPrefix !== null && prefix === state.failListPrefix) return { data: null, error: { message: 'down' } };
  const base = prefix ? `${prefix}/` : '';
  const children = new Map<string, Row>();
  for (const [path, created] of state.objects) {
    if (!path.startsWith(base)) continue;
    const [name, ...rest] = path.slice(base.length).split('/');
    children.set(name, rest.length ? { name, id: null, created_at: null } : { name, id: `id-${path}`, created_at: created, updated_at: state.updated.get(path) ?? created });
  }
  const sorted = [...children.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  return { data: sorted.slice(opts.offset, opts.offset + opts.limit), error: null };
}

const service = {
  storage: { from: (bucket: string) => {
    state.buckets.add(bucket);
    return {
      list: async (prefix: string, opts: { limit: number; offset: number }) => list(prefix, opts),
      remove: async (paths: string[]) => {
        if (state.failRemove) return { data: null, error: { message: 'down' } };
        return { data: paths.filter(p => state.objects.delete(p)).map(name => ({ name })), error: null };
      },
    };
  } },
  from: (table: string) => {
    expect(table).toBe('form_responses');
    const filters: Array<(r: Row) => boolean> = [];
    let max = Infinity;
    const q = {
      select: () => q,
      eq: (k: string, v: unknown) => { filters.push(r => r[k] === v); return q; },
      contains: (k: string, v: Record<string, unknown>) => {
        filters.push(r => Object.entries(v).every(([kk, vv]) => r[k]?.[kk] === vv));
        return q;
      },
      limit: (n: number) => { max = n; return q; },
      then: (resolve: (v: unknown) => unknown) => {
        state.lookups++;
        return Promise.resolve(state.failLookup
          ? { data: null, error: { message: 'db down' } }
          : { data: state.responses.filter(r => filters.every(f => f(r))).slice(0, max).map(r => ({ id: r.id })), error: null }).then(resolve);
      },
    };
    return q;
  },
};
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => service }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: (_e: unknown, ctx: Row) => { state.reports.push(ctx); } }));
vi.mock('@/lib/logger', () => ({ logger: { info: (...a: unknown[]) => state.logs.push(a), error: (...a: unknown[]) => state.logs.push(a), warn: (...a: unknown[]) => state.logs.push(a) } }));

import { GET } from '@/app/api/cron/form-upload-sweep/route';
import { SWEEP_LIMITS } from '@/lib/forms/upload-sweep';
const DEFAULT_LIMITS = { ...SWEEP_LIMITS };

const run = (auth = 'Bearer test-secret') => GET(new NextRequest('http://localhost/api/cron/form-upload-sweep', { headers: { authorization: auth } }));
const uuid = () => crypto.randomUUID();
const OLD = new Date(Date.now() - 3 * 24 * 3600_000).toISOString();
const JUST_OVER = new Date(Date.now() - 24 * 3600_000 - 60_000).toISOString();
const JUST_OVER_48 = new Date(Date.now() - 48 * 3600_000 - 60_000).toISOString();
const DAY_AND_HALF = new Date(Date.now() - 36 * 3600_000).toISOString();
const RECENT = new Date(Date.now() - 2 * 3600_000).toISOString();
const biz = uuid(), other = uuid();
const TOKEN = 'tokA_bc-1';
const verified = (b: string, field = 'f_doc', token = TOKEN, ext = 'pdf') => `${b}/form-uploads/${token}/${field}-${uuid()}.${ext}`;
const pending = (b: string, field = 'f_doc', token = TOKEN, ext = 'pdf') => `${b}/form-uploads/${token}/${field}-${uuid()}-upload.${ext}`;
const answer = (b: string, answers: Record<string, unknown>) => state.responses.push({ id: uuid(), business_id: b, answers });

beforeEach(() => {
  process.env.CRON_SECRET = 'test-secret';
  Object.assign(SWEEP_LIMITS, DEFAULT_LIMITS);
  state.objects = new Map(); state.updated = new Map(); state.responses = []; state.buckets = new Set(); state.listCalls = 0; state.lookups = 0;
  state.failLookup = false; state.failListPrefix = null; state.failRemove = false; state.reports = []; state.logs = [];
});

describe('form upload sweep', () => {
  it('rejects calls without the cron secret and touches no Storage', async () => {
    state.objects.set(pending(biz), OLD);
    expect((await run('Bearer wrong')).status).toBe(401);
    expect(state.listCalls).toBe(0);
    expect(state.objects.size).toBe(1);
  });

  it('deletes old unconfirmed and old unreferenced files; keeps referenced and recent ones', async () => {
    const live = verified(biz), orphan = verified(biz), oldPending = pending(biz), freshPending = pending(biz), fresh = verified(biz);
    const edge = verified(biz, 'f_photo', TOKEN, 'jpg'), noDate = verified(biz), otherLive = verified(other);
    state.objects.set(live, OLD).set(orphan, OLD).set(oldPending, OLD).set(freshPending, RECENT).set(fresh, RECENT)
      .set(edge, JUST_OVER).set(noDate, null).set(otherLive, OLD);
    answer(biz, { f_doc: live, f_name: 'Ada' });
    answer(other, { f_doc: otherLive });
    const pendingEdge = pending(biz), confirmedEdge = verified(biz);
    state.objects.set(pendingEdge, JUST_OVER).set(confirmedEdge, JUST_OVER_48);
    const res = await run();
    expect(res.status).toBe(200);
    // A confirmed file just over 24 hours old (edge) is kept: confirmed files get 48 hours.
    expect([...state.objects.keys()].sort()).toEqual([live, freshPending, fresh, edge, noDate, otherLive].sort());
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, deleted: 4, kept_referenced: 2, kept_recent: 4, failed: 0, complete: true });
    expect([...state.buckets]).toEqual(['private-uploads']);
  });

  it('a confirmed file uploaded long ago but renamed (updated) recently is kept', async () => {
    const p = verified(biz);
    state.objects.set(p, OLD);
    state.updated.set(p, DAY_AND_HALF);
    await run();
    expect(state.objects.has(p)).toBe(true);
  });

  it('pages past 1,000 entries in a folder and in the root within one run', async () => {
    const files = Array.from({ length: 1500 }, () => pending(biz));
    for (const f of files) state.objects.set(f, OLD);
    const bizzes = Array.from({ length: 1001 }, () => uuid());
    for (const b of bizzes) state.objects.set(pending(b), OLD);
    const keep = verified(biz);
    state.objects.set(keep, RECENT);
    const res = await run();
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ deleted: 2501, complete: true, businesses: 1002 });
    expect([...state.objects.keys()]).toEqual([keep]);
  });

  it("a path answered by another business, or under another field, is not a reference", async () => {
    const p = verified(biz);
    state.objects.set(p, OLD);
    answer(other, { f_doc: p });
    answer(biz, { f_photo: p });
    await run();
    expect(state.objects.has(p)).toBe(false);
  });

  it('never touches voice notes, the shared folder, other names or non-form folders', async () => {
    const keep = [`${biz}/chat-audio/${uuid()}.ogg`, `shared/chat-audio/${uuid()}.ogg`, `${biz}/form-uploads/${TOKEN}/notes.txt`,
      `${biz}/form-uploads/${TOKEN}/sub/${uuid()}.pdf`, `${biz}/form-uploads/bad token/f-${uuid()}.pdf`, `${biz}/other/f_doc-${uuid()}.pdf`];
    for (const k of keep) state.objects.set(k, OLD);
    const res = await run();
    expect(res.status).toBe(200);
    expect([...state.objects.keys()].sort()).toEqual([...keep].sort());
    expect(state.lookups).toBe(0);
  });

  it('a failed lookup keeps the file and reports, never the path', async () => {
    const p = verified(biz);
    state.objects.set(p, OLD);
    state.failLookup = true;
    const res = await run();
    expect(res.status).toBe(500);
    expect(state.objects.has(p)).toBe(true);
    expect(state.reports).toEqual([expect.objectContaining({ op: 'lookup', job: 'form-upload-sweep', businessId: biz, level: 'warning' })]);
    expect(JSON.stringify(state.logs)).not.toContain(p);
  });

  it('a failed folder list or remove is reported and the run answers 500', async () => {
    state.objects.set(pending(biz), OLD);
    state.failListPrefix = `${biz}/form-uploads`;
    expect((await run()).status).toBe(500);
    state.failListPrefix = '';
    const root = await run();
    expect(root.status).toBe(500);
    expect(await root.json()).toMatchObject({ error: 'list_failed' });
    state.failListPrefix = null;
    state.failRemove = true;
    expect((await run()).status).toBe(500);
    expect(state.objects.size).toBe(1);
  });

  it('stops at the delete cap and says the run was not complete', async () => {
    SWEEP_LIMITS.maxDeletes = 1;
    const b2 = uuid();
    state.objects.set(pending(biz), OLD).set(pending(biz), OLD).set(pending(b2), OLD);
    const body = await (await run()).json();
    expect(body.complete).toBe(false);
    expect(body.deleted).toBe(1);
    expect(state.objects.size).toBe(2);
  });
});
