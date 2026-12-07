/**
 * A small in-memory stand-in for the reads checkConversationLimit makes (own-number S4 part C), so the
 * real limit check can run inside a caller's test. Only these reads are answered:
 *   businesses          subscription_tier, feature_trial_ends_at
 *   conversation_usage  this month's row (a column in `missingColumns` gives PostgREST's 42703 error)
 *   rpc svc_own_number_in_use  M583's rule, mirrored: the shop's pointer row is active, its own,
 *                       dedicated + embedded_signup, has a phone id and a non-blank key, and has no
 *                       retirement record. The PG17 suite proves the real function.
 *
 * Scenarios, all far over every plan limit on the shared count:
 *   shared        the shop points at Waaiio's shared number: blocked
 *   own           the shop points at its own active row with its own key: allowed
 *   own_read_fails the own-number call errors: blocked (a failed read keeps the limit)
 */
import type { SupabaseClient } from '@supabase/supabase-js';

export type LimitScenario = 'shared' | 'own' | 'own_read_fails';

export const OVER_LIMIT = 100000;

type Row = Record<string, unknown>;
interface Tables { businesses: Row[]; conversation_usage: Row[]; whatsapp_channels: Row[]; own_number_retirements?: Row[] }

export const OWN_RPC = 'svc_own_number_in_use';

/** The M583 rule (private.own_number_in_use), mirrored for the in-memory database. */
function ownNumberInUse(tables: Tables, businessId: string): boolean {
  const shop = tables.businesses.find(b => b.id === businessId);
  const pointer = (shop?.assigned_channel_id ?? shop?.whatsapp_channel_id) as string | null | undefined;
  const c = tables.whatsapp_channels.find(r => r.id === pointer);
  return !!c && c.business_id === businessId && c.is_active === true && c.channel_type === 'dedicated'
    && c.connection_method === 'embedded_signup' && c.phone_number_id != null
    && String(c.meta_access_token ?? '').trim() !== ''
    && !(tables.own_number_retirements ?? []).some(r => r.channel_id === c.id);
}

export function limitTables(businessId: string, scenario: LimitScenario, over: Partial<{ shop: Row; channel: Row; usage: Row }> = {}): Tables {
  const ownChannel = 'chan-own-' + businessId;
  const sharedChannel = 'chan-shared';
  return {
    businesses: [{
      id: businessId, subscription_tier: 'free', feature_trial_ends_at: null,
      assigned_channel_id: scenario === 'shared' ? sharedChannel : ownChannel, whatsapp_channel_id: null, ...over.shop,
    }],
    conversation_usage: [{
      business_id: businessId, month_key: new Date().toISOString().slice(0, 7),
      conversation_count: OVER_LIMIT, own_number_conversation_count: 0, ...over.usage,
    }],
    whatsapp_channels: [
      { id: sharedChannel, business_id: null, is_active: true, channel_type: 'shared', connection_method: 'shared', phone_number_id: 'pn-shared', meta_access_token: null },
      { id: ownChannel, business_id: businessId, is_active: true, channel_type: 'dedicated', connection_method: 'embedded_signup', phone_number_id: 'pn-own', meta_access_token: 'enc:own-key', ...over.channel },
    ],
  };
}

/** Records which tables were read, so a test can prove the own-number read happens only over the limit. */
export interface LimitDbOptions {
  failTable?: keyof Tables;
  throwTable?: keyof Tables;
  /** conversation_usage columns the database does not have yet (an app ahead of M583). */
  missingColumns?: string[];
  failRpc?: boolean;
  throwRpc?: boolean;
  /** What the rpc returns instead of the rule, e.g. null or a string. */
  rpcData?: unknown;
}

export function limitDb(tables: Tables, opts: LimitDbOptions = {}) {
  const reads: string[] = [];
  function from(table: string) {
    const filters: Array<[string, unknown]> = [];
    let columns = '';
    const builder = {
      select: (cols = '') => { columns = cols; return builder; },
      eq: (col: string, val: unknown) => { filters.push([col, val]); return builder; },
      in: () => builder, gt: () => builder, limit: () => builder, order: () => builder,
      single: () => run(), maybeSingle: () => run(),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => run().then(res, rej),
    };
    function run(): Promise<{ data: Row | null; error: { message: string } | null }> {
      reads.push(table);
      if (opts.throwTable === table) return Promise.reject(new Error(`read of ${table} failed`));
      if (opts.failTable === table) return Promise.resolve({ data: null, error: { message: `read of ${table} failed` } });
      const missing = (opts.missingColumns ?? []).find(c => columns.split(',').map(x => x.trim()).includes(c));
      if (missing) {
        // PostgREST's answer for a column the table does not have.
        return Promise.resolve({ data: null, error: { code: '42703', details: null, hint: null, message: `column ${table}.${missing} does not exist` } as { message: string } });
      }
      const rows = (tables as unknown as Record<string, Row[]>)[table] ?? [];
      const hit = rows.find(r => filters.every(([c, v]) => r[c] === v)) ?? null;
      return Promise.resolve({ data: hit, error: null });
    }
    return builder;
  }
  function rpc(name: string, args: { p_business_id?: string }) {
    reads.push(name);
    if (name !== OWN_RPC) return Promise.resolve({ data: null, error: { message: `unknown rpc ${name}` } });
    if (opts.throwRpc) return Promise.reject(new Error('rpc failed'));
    if (opts.failRpc) return Promise.resolve({ data: null, error: { message: 'rpc failed' } });
    if ('rpcData' in opts) return Promise.resolve({ data: opts.rpcData, error: null });
    return Promise.resolve({ data: ownNumberInUse(tables, String(args?.p_business_id)), error: null });
  }
  return { client: { from, rpc } as unknown as SupabaseClient, reads };
}

/** The scenario's client: for 'own_read_fails' the shop is on its own number but the own-number call errors. */
export function scenarioDb(businessId: string, scenario: LimitScenario) {
  const tables = limitTables(businessId, scenario === 'shared' ? 'shared' : 'own');
  return limitDb(tables, scenario === 'own_read_fails' ? { failRpc: true } : {});
}
