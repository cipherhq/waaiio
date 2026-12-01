/**
 * In-memory customer_subscriptions for #566 tests. Two clients share it: the
 * service client reads and writes; the session client may only read (as after
 * M566), so any browser-session write makes the test fail with 42501.
 */
export type Row = Record<string, any>;
const DENIED = { code: '42501', message: 'permission denied for table customer_subscriptions' };

export function createRecurringStore(rows: Row[], tables: Record<string, Row[]> = {}) {
  const state = {
    rows,
    writes: [] as Array<{ client: 'service' | 'session'; op: string; values?: Row }>,
    beforeWrite: null as null | (() => void),
    failWrites: false,
  };

  function client(kind: 'service' | 'session') {
    return {
      auth: {
        getUser: async () => ({ data: { user: { id: 'owner-1', email: 'owner@example.com' } } }),
        admin: { deleteUser: async () => ({ error: null }) },
      },
      rpc: async () => ({ data: null, error: null }),
      from(table: string) {
        const source = table === 'customer_subscriptions' ? state.rows : (tables[table] ?? []);
        const filters: Array<(r: Row) => boolean> = [];
        let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
        let values: Row = {};
        let wantsRows = false;
        const run = () => {
          if (op !== 'select' && table === 'customer_subscriptions') {
            state.writes.push({ client: kind, op, values });
            if (kind === 'session') return { data: null, error: DENIED };
            state.beforeWrite?.();
            if (state.failWrites) return { data: null, error: { code: '57014', message: 'timeout' } };
          }
          if (op === 'insert') { source.push({ id: `new-${source.length}`, ...values }); return { data: wantsRows ? [values] : null, error: null }; }
          const hit = source.filter(r => filters.every(f => f(r)));
          if (op === 'update') { hit.forEach(r => Object.assign(r, values)); return { data: wantsRows ? hit : null, error: null }; }
          if (op === 'delete') { hit.forEach(r => source.splice(source.indexOf(r), 1)); return { data: null, error: null }; }
          return { data: hit.map(r => ({ ...r })), error: null };
        };
        const q: any = {
          select: () => { wantsRows = true; return q; },
          insert: (v: Row) => { op = 'insert'; values = v; return q; },
          update: (v: Row) => { op = 'update'; values = v; return q; },
          upsert: (v: Row) => { op = 'insert'; values = v; return q; },
          delete: () => { op = 'delete'; return q; },
          eq: (c: string, v: unknown) => { filters.push(r => r[c] === v); return q; },
          is: (c: string, v: unknown) => { filters.push(r => (r[c] ?? null) === v); return q; },
          in: (c: string, v: unknown[]) => { filters.push(r => v.includes(r[c])); return q; },
          lt: (c: string, v: any) => { filters.push(r => r[c] < v); return q; },
          lte: (c: string, v: any) => { filters.push(r => r[c] <= v); return q; },
          // Filters this store does not implement are absent on purpose, so using one fails the test.
          order: () => q, limit: () => q,
          single: async () => { const { data, error } = run(); return { data: Array.isArray(data) ? data[0] ?? null : data, error }; },
          maybeSingle: async () => { const { data, error } = run(); return { data: Array.isArray(data) ? data[0] ?? null : data, error }; },
          then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve().then(run).then(ok, bad),
        };
        return q;
      },
    };
  }
  return { state, service: client('service'), session: client('session') };
}
