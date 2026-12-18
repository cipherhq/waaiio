/**
 * A tiny chainable Supabase stand-in for the web order route tests (#1201 step 2). Each read
 * records its table and filters, and is answered by the test's `answer` function, so a test can
 * prove which rows a route asks for (channel = 'web', the order's business) and what it does with
 * the answer. Writes are recorded in `inserts`; RPC calls in `rpcs`.
 */
export type Filter = [op: string, ...args: unknown[]];
export interface Read { table: string; select: string; filters: Filter[]; single: boolean }
export type Answer = (read: Read) => { data: unknown; error?: { message: string } | null };

export function createOrderDb(answer: Answer, rpc?: (name: string, args: Record<string, unknown>) => { data: unknown; error?: { message: string } | null }) {
  const reads: Read[] = [];
  const inserts: Array<{ table: string; row: Record<string, unknown> }> = [];
  const rpcs: Array<{ name: string; args: Record<string, unknown> }> = [];

  function query(table: string) {
    const read: Read = { table, select: '', filters: [], single: false };
    const run = () => {
      reads.push(read);
      const r = answer(read);
      return { data: r.data ?? null, error: r.error ?? null };
    };
    const q: Record<string, unknown> = {};
    for (const op of ['eq', 'in', 'lt', 'gt', 'is', 'order', 'limit', 'neq']) {
      q[op] = (...args: unknown[]) => { read.filters.push([op, ...args]); return q; };
    }
    q.select = (cols: string) => { read.select = cols; return q; };
    q.maybeSingle = async () => { read.single = true; return run(); };
    q.single = async () => { read.single = true; return run(); };
    q.insert = async (row: Record<string, unknown>) => { inserts.push({ table, row }); return { data: null, error: null }; };
    q.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject);
    return q;
  }

  return {
    reads,
    inserts,
    rpcs,
    client: {
      from: (table: string) => query(table),
      rpc: async (name: string, args: Record<string, unknown>) => {
        rpcs.push({ name, args });
        const r = rpc ? rpc(name, args) : { data: null };
        return { data: r.data ?? null, error: r.error ?? null };
      },
    },
  };
}

/** True when a read filtered `col = value`. */
export function hasEq(read: Read, col: string, value: unknown): boolean {
  return read.filters.some(f => f[0] === 'eq' && f[1] === col && f[2] === value);
}
