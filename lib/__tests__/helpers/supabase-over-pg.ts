/**
 * Just enough of the Supabase client over real PostgreSQL for payment tests
 * (late payment part 2). Table reads and writes become SQL on public tables;
 * every rpc runs the real public function with named arguments, as PostgREST
 * does. Runs as the connection's own role: table grants are not under test
 * here (the CI bootstrap replays history without Supabase's default privileges).
 *
 * `overrides` lets a test answer one rpc itself (to inject a failure); return
 * undefined from it to run the real function.
 * An unsupported query method throws, so a test never passes on a silent no-op.
 * `order` is applied (ORDER BY); `upsert` needs `onConflict`, as the verify route passes it.
 * `update(v, { count: 'exact' })` returns the changed-row count; `contains` is jsonb `@>`.
 */
import type pg from 'pg';
import type { SupabaseClient } from '@supabase/supabase-js';

type Row = Record<string, any>;
type RpcAnswer = { data: unknown; error: { code?: string; message: string } | null };
export type RpcOverride = (name: string, params: Row) => Promise<RpcAnswer | undefined> | RpcAnswer | undefined;

const ident = (s: string) => {
  if (!/^[a-z_][a-z_0-9]*$/.test(s)) throw new Error(`unsupported identifier ${s}`);
  return `"${s}"`;
};
const asParam = (v: unknown) => (v && typeof v === 'object' ? JSON.stringify(v) : v);

export function supabaseOverPg(pool: pg.Pool, opts: { overrides?: RpcOverride } = {}): SupabaseClient {
  const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
  const from = (table: string) => {
    const where: string[] = [];
    const args: unknown[] = [];
    let op: 'select' | 'update' | 'insert' | 'upsert' = 'select';
    let values: Row = {};
    let one: boolean | 'maybe' = false;
    let picked = '*';
    let limit: number | null = null;
    let orderBy = '';
    let conflict: { columns: string; ignore: boolean } | null = null;
    let countExact = false;
    const cond = (sql: string, v?: unknown) => {
      if (v !== undefined) { args.push(v); sql = sql.replace('?', `$${args.length}`); }
      where.push(sql);
      return chain;
    };
    const run = async () => {
      try {
        const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';
        const cols = Object.keys(values);
        const vals = Object.values(values).map(asParam);
        const sel = picked === '*' ? '*' : picked.split(',').map(c => ident(c.trim())).join(',');
        const lim = limit !== null ? ` LIMIT ${limit}` : '';
        // upsert = INSERT ... ON CONFLICT (onConflict) DO UPDATE every given column, as PostgREST does
        const onConflict = op !== 'upsert' || !conflict ? ''
          : ` ON CONFLICT (${conflict.columns.split(',').map(c => ident(c.trim())).join(',')}) ${conflict.ignore
            ? 'DO NOTHING' : `DO UPDATE SET ${cols.map(c => `${ident(c)}=EXCLUDED.${ident(c)}`).join(',')}`}`;
        const sql = op === 'select' ? `SELECT ${sel} FROM public.${ident(table)}${w}${orderBy}${lim}`
          : op === 'update' ? `UPDATE public.${ident(table)} SET ${cols.map((c, i) => `${ident(c)}=$${args.length + i + 1}`).join(',')}${w} RETURNING ${sel}`
          : `INSERT INTO public.${ident(table)} (${cols.map(ident).join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})${onConflict} RETURNING ${sel}`;
        const rows = await q(sql, op === 'select' ? args : op === 'update' ? [...args, ...vals] : vals);
        if (countExact) return { data: rows, error: null, count: rows.length };
        if (one === 'maybe' && rows.length === 0) return { data: null, error: null };
        if (one && rows.length !== 1) return { data: null, error: { code: 'PGRST116', message: `expected one row, got ${rows.length}` } };
        return { data: one ? rows[0] : rows, error: null };
      } catch (error) {
        return { data: null, error: { code: (error as Row).code, message: (error as Error).message } };
      }
    };
    const chain: any = {
      select: (c?: string) => { if (c) picked = c; return chain; },
      limit: (n: number) => { limit = n; return chain; },
      order: (c: string, o?: { ascending?: boolean }) => { orderBy = ` ORDER BY ${ident(c)} ${o?.ascending === false ? 'DESC' : 'ASC'}`; return chain; },
      eq: (c: string, v: unknown) => cond(`${ident(c)}=?`, v),
      neq: (c: string, v: unknown) => cond(`${ident(c)}<>?`, v),
      gt: (c: string, v: unknown) => cond(`${ident(c)}>?`, v),
      gte: (c: string, v: unknown) => cond(`${ident(c)}>=?`, v),
      lt: (c: string, v: unknown) => cond(`${ident(c)}<?`, v),
      lte: (c: string, v: unknown) => cond(`${ident(c)}<=?`, v),
      in: (c: string, v: unknown[]) => cond(`${ident(c)}::text=ANY(?)`, v.map(String)),
      is: (c: string, v: null | boolean) => cond(`${ident(c)} IS ${v === null ? 'NULL' : v ? 'TRUE' : 'FALSE'}`),
      not: (c: string, operator: string, v: unknown) => {
        if (operator !== 'is' || v !== null) throw new Error(`unsupported not(${operator})`);
        return cond(`${ident(c)} IS NOT NULL`);
      },
      update: (v: Row, o?: { count?: string }) => { op = 'update'; values = v; countExact = o?.count === 'exact'; return chain; },
      contains: (c: string, v: Row) => cond(`${ident(c)} @> ?::jsonb`, JSON.stringify(v)),
      insert: (v: Row) => { if (Array.isArray(v)) throw new Error('unsupported multi-row insert'); op = 'insert'; values = v; return chain; },
      upsert: (v: Row, o?: { onConflict?: string; ignoreDuplicates?: boolean }) => {
        if (Array.isArray(v) || !o?.onConflict) throw new Error('unsupported upsert (needs one row and onConflict)');
        op = 'upsert'; values = v; conflict = { columns: o.onConflict, ignore: o.ignoreDuplicates === true }; return chain;
      },
      single: () => { one = true; return run(); },
      maybeSingle: () => { one = 'maybe'; return run(); },
      then: (a: never, b: never) => run().then(a, b),
    };
    return new Proxy(chain, {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        throw new Error(`supabaseOverPg: unsupported method ${String(prop)} on ${table}`);
      },
    });
  };
  const rpc = async (name: string, params: Row = {}) => {
    const own = await opts.overrides?.(name, params);
    if (own) return own;
    const keys = Object.keys(params);
    try {
      const [row] = await q(`SELECT public.${ident(name)}(${keys.map((k, i) => `${ident(k)} => $${i + 1}`).join(', ')}) AS r`,
        keys.map(k => asParam(params[k])));
      return { data: row.r, error: null };
    } catch (error) {
      return { data: null, error: { code: (error as Row).code, message: (error as Error).message } };
    }
  };
  return { from, rpc } as unknown as SupabaseClient;
}
