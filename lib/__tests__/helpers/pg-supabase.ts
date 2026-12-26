/**
 * A small Supabase client on a real PostgreSQL, for handler tests: each call runs as service_role in its
 * own transaction, the way the app's service client does. Supports what the bot uses, including jsonb
 * .contains(), also one-to-one embedded selects (table (cols), alias:column(cols), alias:table!column(cols),
 * table!inner(cols)); any other embedded select answers with an error. Disposable databases only.
 */
import pg from 'pg';

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string; code?: string } | null; count?: number | null };
const iso = (v: string) => new Date(v.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')).toISOString();
const types = { getTypeParser: (oid: number, format?: 'text' | 'binary') =>
  oid === 1184 || oid === 1114 ? (v: string) => iso(oid === 1114 ? `${v}+00` : v)
    : oid === 20 || oid === 1700 ? Number : oid === 1082 ? (v: string) => v : pg.types.getTypeParser(oid, format as 'text') };

/** column, or session_data->>key / a->b->>c as PostgREST writes it */
const column = (c: string) => {
  if (c.trim() === 'category_text') return 'public.category_text(t)'; // computed column of businesses (migration 483)
  const [head, ...rest] = c.split(/(->>|->)/);
  let out = `"${head.trim()}"`;
  for (let i = 0; i < rest.length; i += 2) out += `${rest[i]}'${rest[i + 1].trim()}'`;
  return out;
};
const OPS: Record<string, string> = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'LIKE', ilike: 'ILIKE' };

export function createPgSupabase(pool: pg.Pool, log: string[] = [], beforeRpc?: (name: string) => Promise<void>,
  failRead: (table: string, cols: string) => boolean = () => false, preserveTimestampPrecision = false) {
  const queryTypes = preserveTimestampPrecision ? { getTypeParser: (oid: number, format?: 'text' | 'binary') =>
    oid === 1184 || oid === 1114 ? (value: string) => (oid === 1114 ? `${value}+00` : value).replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')
      : types.getTypeParser(oid, format) } : types;
  const columnTypes = new Map<string, Promise<Map<string, string>>>();
  const typesOf = (table: string) => {
    if (!columnTypes.has(table)) columnTypes.set(table, pool.query(
      `SELECT attname, format_type(atttypid, atttypmod) AS t FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped`,
      [`public.${table}`]).then(r => new Map(r.rows.map(x => [x.attname, x.t]))));
    return columnTypes.get(table)!;
  };
  async function run(sql: string, args: unknown[]): Promise<Result & { rows: Row[] }> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE service_role');
      await c.query(`SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true)`);
      const { rows } = await c.query({ text: sql, values: args, types: queryTypes } as pg.QueryConfig);
      await c.query('COMMIT');
      return { data: rows, error: null, rows };
    } catch (e) {
      await c.query('ROLLBACK');
      return { data: null, error: { message: (e as Error).message, code: (e as { code?: string }).code }, rows: [] };
    } finally { c.release(); }
  }

  /** Splits "a, b (c, d), e" at the outer commas. */
  const parts = (cols: string) => {
    const out = ['']; let depth = 0;
    for (const ch of cols) {
      if (ch === '(') depth++; else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) out.push(''); else out[out.length - 1] += ch;
    }
    return out.map(x => x.trim()).filter(Boolean);
  };
  /** The select list of `table` (its alias is `t`), with one-to-one embeds through a foreign key. */
  async function selectList(table: string, t: string, cols: string): Promise<string> {
    const out: string[] = [];
    for (const part of parts(cols)) {
      const e = /^(?:(\w+):)?(\w+)(?:!(\w+))?\s*\(([\s\S]*)\)$/.exec(part);
      if (!e) { out.push(part === '*' ? `${t}.*` : `${t}.${column(part)}`); continue; }
      const [, alias, target, rawHint, inner] = e;
      // PostgREST's !inner / !left are join modifiers, not foreign-key names: only a
      // hint that names a column disambiguates the key (#1573, needed for
      // `businesses!inner (...)` in app/api/cron/subscription-expiry/route.ts).
      const hint = rawHint === 'inner' || rawHint === 'left' ? undefined : rawHint;
      const { rows } = await pool.query(
        `SELECT a.attname AS col, f.relname AS ref, fa.attname AS refcol FROM pg_constraint k
           JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
           JOIN pg_class f ON f.oid = k.confrelid JOIN pg_attribute fa ON fa.attrelid = f.oid AND fa.attnum = k.confkey[1]
          WHERE k.contype = 'f' AND k.conrelid = $1::regclass AND cardinality(k.conkey) = 1
            AND (a.attname = $2 OR f.relname = $2) AND ($3::text IS NULL OR a.attname = $3)`, [`public.${table}`, target, hint ?? null]);
      const sub = `${t}x`;
      if (rows.length === 0 && !alias && !hint) {
        // One-to-many, as PostgREST does it: `child(cols)` where child has the only foreign key to this
        // table answers with an array of the child rows (empty, never null).
        const { rows: back } = await pool.query(
          `SELECT a.attname AS col, pa.attname AS refcol FROM pg_constraint k
             JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
             JOIN pg_attribute pa ON pa.attrelid = k.confrelid AND pa.attnum = k.confkey[1]
            WHERE k.contype = 'f' AND k.conrelid = $1::regclass AND k.confrelid = $2::regclass AND cardinality(k.conkey) = 1`,
          [`public.${target}`, `public.${table}`]).catch(() => ({ rows: [] as Row[] }));
        if (back.length === 1) {
          out.push(`(SELECT coalesce(json_agg(row_to_json(j)), '[]'::json) FROM (SELECT ${await selectList(target, sub, inner)} FROM public.${target} ${sub} WHERE ${sub}."${back[0].col}" = ${t}."${back[0].refcol}") j) AS "${target}"`);
          continue;
        }
      }
      if (rows.length !== 1) throw new Error(`embedded select ${part} on ${table}`);
      out.push(`(SELECT row_to_json(j) FROM (SELECT ${await selectList(rows[0].ref, sub, inner)} FROM public.${rows[0].ref} ${sub} WHERE ${sub}."${rows[0].refcol}" = ${t}."${rows[0].col}") j) AS "${alias ?? target}"`);
    }
    return out.join(', ');
  }

  class Query implements PromiseLike<Result> {
    private op: 'select' | 'insert' | 'update' | 'delete' | 'upsert' = 'select';
    private cols = '*'; private rowsIn: Row[] = []; private conflict = ''; private ignore = false;
    private where: ((add: (v: unknown) => string) => string)[] = [];
    private orderBy: string[] = []; private max = ''; private head = false; private counted = false; private one: '' | 'single' | 'maybe' = '';
    constructor(private readonly table: string) {}
    select(cols = '*', o: { count?: string; head?: boolean } = {}) { this.cols = cols; this.head = !!o.head; this.counted = !!o.count; return this; }
    insert(v: Row | Row[]) { this.op = 'insert'; this.rowsIn = Array.isArray(v) ? v : [v]; this.cols = ''; return this; }
    upsert(v: Row | Row[], o: { onConflict?: string; ignoreDuplicates?: boolean } = {}) {
      this.insert(v); this.op = 'upsert'; this.conflict = o.onConflict ?? 'id'; this.ignore = !!o.ignoreDuplicates; return this;
    }
    update(v: Row) { this.op = 'update'; this.rowsIn = [v]; this.cols = ''; return this; }
    delete() { this.op = 'delete'; this.cols = ''; return this; }
    private test(col: string, op: string, v: unknown, not = false) {
      this.where.push(add => Query.cond(col, op, v, add, not)); return this;
    }
    private static cond(col: string, op: string, v: unknown, add: (v: unknown) => string, not = false): string {
      let sql: string;
      if (op === 'is') sql = `${column(col)} IS ${v === null || v === 'null' ? 'NULL' : String(v)}`;
      else if (op === 'in') sql = `${column(col)}::text = ANY (${add((v as unknown[]).map(String))}::text[])`;
      // jsonb containment, as PostgREST's cs= / .contains() sends it (#1573).
      else if (op === 'cs') sql = `${column(col)} @> ${add(JSON.stringify(v))}::jsonb`;
      else if (OPS[op]) {
        // PostgREST compares with a literal of the column's own type.
        const value = typeof v === 'string' && (op === 'like' || op === 'ilike') ? v.replace(/\*/g, '%') : v;
        sql = `${column(col)} ${OPS[op]} ${add(value)}`;
      } else throw new Error(`pg-supabase: operator ${op}`);
      return not ? `NOT (${sql})` : sql;
    }
    /** PostgREST sends eq.null, which a uuid column refuses. */
    eq(c: string, v: unknown) { return this.test(c, 'eq', v ?? 'null'); }
    neq(c: string, v: unknown) { return this.test(c, 'neq', v); }
    gt(c: string, v: unknown) { return this.test(c, 'gt', v); }
    gte(c: string, v: unknown) { return this.test(c, 'gte', v); }
    lt(c: string, v: unknown) { return this.test(c, 'lt', v); }
    lte(c: string, v: unknown) { return this.test(c, 'lte', v); }
    like(c: string, v: unknown) { return this.test(c, 'like', v); }
    ilike(c: string, v: unknown) { return this.test(c, 'ilike', v); }
    is(c: string, v: unknown) { return this.test(c, 'is', v); }
    in(c: string, v: unknown[]) { return this.test(c, 'in', v); }
    /** .contains(col, {…}) on a jsonb column: the `@>` operator. */
    contains(c: string, v: Row) { return this.test(c, 'cs', v); }
    not(c: string, op: string, v: unknown) { return this.test(c, op, v, true); }
    match(v: Row) { for (const [k, x] of Object.entries(v)) this.eq(k, x); return this; }
    /** PostgREST's or=(…): comma-separated conditions, and(…) groups, "quoted" values. */
    private static group(filter: string, joiner: ' OR ' | ' AND ', add: (v: unknown) => string): string {
      return `(${filter.split(/,(?![^(]*\))/).map(part => {
        const nested = /^(and|or)\((.*)\)$/.exec(part);
        if (nested) return Query.group(nested[2], nested[1] === 'and' ? ' AND ' : ' OR ', add);
        const [col, first, ...rest] = part.split('.');
        const not = first === 'not';
        const [op, ...v] = not ? rest : [first, ...rest];
        const value = v.join('.');
        return Query.cond(col, op, /^".*"$/.test(value) ? value.slice(1, -1) : value, add, not);
      }).join(joiner)})`;
    }
    or(filter: string) {
      this.where.push(add => Query.group(filter, ' OR ', add));
      return this;
    }
    order(c: string, o: { ascending?: boolean; nullsFirst?: boolean } = {}) {
      const nulls = o.nullsFirst === undefined ? '' : o.nullsFirst ? ' NULLS FIRST' : ' NULLS LAST';
      this.orderBy.push(`${column(c)} ${o.ascending === false ? `DESC${nulls || ' NULLS LAST'}` : `ASC${nulls}`}`);
      return this;
    }
    limit(n: number) { this.max = ` LIMIT ${n}`; return this; }
    range(a: number, b: number) { this.max = ` LIMIT ${b - a + 1} OFFSET ${a}`; return this; }
    single() { this.one = 'single'; return this; }
    maybeSingle() { this.one = 'maybe'; return this; }
    returns() { return this; }
    abortSignal() { return this; }
    private async exec(): Promise<Result> {
      log.push(`${this.op}:${this.table}`);
      if (this.op === 'select' && failRead(this.table, this.cols)) return { data: null, error: { message: 'read failed' } };
      let embedded = '';
      if (this.op === 'select' && this.cols.includes('(')) {
        try { embedded = await selectList(this.table, 't', this.cols); }
        catch (err) { return { data: null, error: { message: (err as Error).message, code: 'PGRST200' } }; }
      }
      const args: unknown[] = [];
      const add = (v: unknown) => `$${args.push(v)}`;
      const t = await typesOf(this.table).catch(() => new Map<string, string>());
      const value = (k: string, v: unknown) => {
        const type = t.get(k) ?? 'text';
        return `${add(v !== null && v !== undefined && /^jsonb?$/.test(type) ? JSON.stringify(v) : v ?? null)}::${type}`;
      };
      const set = this.rowsIn[0] ?? {};
      const list = embedded || (this.cols ? this.cols.split(',').map(c => (c.trim() === '*' ? '*' : column(c.trim()))).join(', ') : '');
      let sql: string;
      if (this.op === 'select') {
        sql = this.counted ? `SELECT count(*)::int AS n FROM public.${this.table}` : `SELECT ${list || '*'} FROM public.${this.table} t`;
      } else if (this.op === 'update') sql = `UPDATE public.${this.table} SET ${Object.entries(set).filter(([, v]) => v !== undefined).map(([k, v]) => `"${k}" = ${value(k, v)}`).join(', ')}`;
      else if (this.op === 'delete') sql = `DELETE FROM public.${this.table}`;
      else {
        const keys = [...new Set(this.rowsIn.flatMap(r => Object.keys(r).filter(k => r[k] !== undefined)))];
        sql = `INSERT INTO public.${this.table} (${keys.map(k => `"${k}"`).join(', ')}) VALUES ${this.rowsIn.map(r => `(${keys.map(k => value(k, r[k])).join(', ')})`).join(', ')}`;
        if (this.op === 'upsert') sql += ` ON CONFLICT (${this.conflict}) DO ${this.ignore ? 'NOTHING' : `UPDATE SET ${keys.map(k => `"${k}" = EXCLUDED."${k}"`).join(', ')}`}`;
      }
      if (this.where.length && this.op !== 'insert' && this.op !== 'upsert') sql += ` WHERE ${this.where.map(w => w(add)).join(' AND ')}`;
      if (this.op === 'select') sql += `${this.orderBy.length && !this.counted ? ` ORDER BY ${this.orderBy.join(', ')}` : ''}${this.counted ? '' : this.max}`;
      else if (list) sql += ` RETURNING ${list}`;
      const out = await run(sql, args);
      if (out.error) return { data: null, error: out.error, count: null };
      if (this.counted) return { data: this.head ? null : [], error: null, count: out.rows[0].n as number };
      if (this.one && out.rows.length !== 1 && (this.one === 'single' || out.rows.length > 1)) {
        return { data: null, error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' } };
      }
      return { data: this.one ? out.rows[0] ?? null : this.op === 'select' || list ? out.rows : null, error: null, count: null };
    }
    then<A = Result, B = never>(ok?: ((v: Result) => A | PromiseLike<A>) | null, bad?: ((e: unknown) => B | PromiseLike<B>) | null) { return this.exec().then(ok, bad); }
    catch<B>(bad: (e: unknown) => B | PromiseLike<B>) { return this.exec().catch(bad); }
  }

  type Fn = { set: boolean; args: Map<string, string> };
  const functionTypes = new Map<string, Promise<Fn[]>>();
  return {
    from: (table: string) => new Query(table),
    rpc: async (name: string, args: Row = {}): Promise<Result> => {
      log.push(`rpc:${name}`);
      await beforeRpc?.(name);
      if (!functionTypes.has(name)) functionTypes.set(name, pool.query(
        `SELECT proretset, proargnames, (SELECT array_agg(format_type(x, null) ORDER BY o) FROM unnest(proargtypes) WITH ORDINALITY u(x, o)) AS t
           FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = $1 ORDER BY pronargs DESC`, [name]).then(r => r.rows.map(row => ({
        set: !!row.proretset, args: new Map<string, string>((row.t ?? []).map((t: string, i: number) => [(row.proargnames ?? [])[i], t])) }))));
      // Of overloads, the one whose argument names cover the call's, as PostgREST picks by name.
      const named = Object.keys(args).filter(k => args[k] !== undefined);
      const overloads = await functionTypes.get(name)!;
      const f: Fn = overloads.find(o => named.every(k => o.args.has(k))) ?? overloads[0] ?? { set: false, args: new Map() };
      const entries = Object.entries(args).filter(([, v]) => v !== undefined);
      const call = `public.${name}(${entries.map(([k], i) => `${k} => $${i + 1}::${f.args.get(k) ?? 'text'}`).join(', ')})`;
      const out = await run(f.set ? `SELECT * FROM ${call}` : `SELECT ${call} AS r`,
        entries.map(([k, v]) => (/^jsonb?$/.test(f.args.get(k) ?? '') && v !== null ? JSON.stringify(v) : v)));
      if (out.error) return { data: null, error: out.error };
      return { data: f.set ? out.rows : out.rows[0].r, error: null };
    },
  };
}
