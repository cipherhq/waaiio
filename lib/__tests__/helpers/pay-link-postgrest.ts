/**
 * Test-only stand-in for Supabase's REST endpoint, used behind `fetch` so the real route and the
 * real Supabase client run. Reads only: any other method is recorded and refused.
 */
export type Row = Record<string, unknown>;
export type Read = { table: string; columns: string[]; filters: [string, string][] };

export const SUPABASE_URL = 'http://supabase.test';

export function postgrestStandIn(read: (request: Read) => Promise<Row[]> | Row[]) {
  const log = { requests: [] as URL[], methods: [] as string[], otherHosts: [] as string[] };
  const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.origin !== SUPABASE_URL) {
      log.otherHosts.push(url.origin);
      return json({ url: 'https://checkout.stripe.com/c/fallback' });
    }
    log.requests.push(url);
    log.methods.push(init?.method ?? 'GET');
    if ((init?.method ?? 'GET') !== 'GET') return json({ message: 'read only', code: '25006' }, 405);
    try {
      const rows = await read({
        table: url.pathname.replace('/rest/v1/', ''),
        columns: (url.searchParams.get('select') ?? '*').split(',').map(c => c.trim()),
        filters: [...url.searchParams].filter(([k]) => !['select', 'order', 'limit'].includes(k)),
      });
      return json(rows);
    } catch {
      return json({ message: 'detail text', code: 'XX000' }, 500);
    }
  };
  return { log, fetchStub };
}

/** `or=(a.eq.1,b->>c.eq.1)` as its parts. */
export const orParts = (value: string): [string, string][] =>
  value.slice(1, -1).split(',').map(part => {
    const at = part.indexOf('.eq.');
    return [part.slice(0, at), part.slice(at + 1)] as [string, string];
  });

function holds(row: Row, column: string, filter: string): boolean {
  const [root, key] = column.split('->>');
  const value = key ? (row[root] as Row | null | undefined)?.[key] : row[root];
  if (filter.startsWith('eq.')) return value != null && String(value).toLowerCase() === filter.slice(3).toLowerCase();
  if (filter.startsWith('neq.')) return value != null && String(value).toLowerCase() !== filter.slice(4).toLowerCase();
  throw new Error(`unsupported filter ${filter}`);
}

export function readRows(tables: Record<string, Row[]>, { table, columns, filters }: Read): Row[] {
  return (tables[table] ?? [])
    .filter(row => filters.every(([k, v]) =>
      k === 'or' ? orParts(v).some(([c, f]) => holds(row, c, f)) : holds(row, k, v)))
    .map(row => (columns[0] === '*' ? row : Object.fromEntries(columns.map(c => [c, row[c] ?? null]))));
}
