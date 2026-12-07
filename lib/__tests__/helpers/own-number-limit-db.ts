/**
 * A small in-memory stand-in for the reads checkConversationLimit makes (own-number S4 part C), so the
 * real limit check can run inside a caller's test. Only these reads are answered:
 *   businesses          subscription_tier, feature_trial_ends_at, assigned_channel_id, whatsapp_channel_id
 *   conversation_usage  this month's row
 *   whatsapp_channels   the shop's pointed-to row (id, business_id, is_active filters)
 *
 * Scenarios, all far over every plan limit on the shared count:
 *   shared        the shop points at Waaiio's shared number: blocked
 *   own           the shop points at its own active row with its own key: allowed
 *   own_read_fails the own-number read errors: blocked (a failed read keeps the limit)
 */
import type { SupabaseClient } from '@supabase/supabase-js';

export type LimitScenario = 'shared' | 'own' | 'own_read_fails';

export const OVER_LIMIT = 100000;

type Row = Record<string, unknown>;
interface Tables { businesses: Row[]; conversation_usage: Row[]; whatsapp_channels: Row[] }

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
export function limitDb(tables: Tables, opts: { failTable?: keyof Tables; throwTable?: keyof Tables } = {}) {
  const reads: string[] = [];
  function from(table: string) {
    const filters: Array<[string, unknown]> = [];
    const builder = {
      select: () => builder,
      eq: (col: string, val: unknown) => { filters.push([col, val]); return builder; },
      in: () => builder, gt: () => builder, limit: () => builder, order: () => builder,
      single: () => run(), maybeSingle: () => run(),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => run().then(res, rej),
    };
    function run(): Promise<{ data: Row | null; error: { message: string } | null }> {
      reads.push(table);
      if (opts.throwTable === table) return Promise.reject(new Error(`read of ${table} failed`));
      if (opts.failTable === table) return Promise.resolve({ data: null, error: { message: `read of ${table} failed` } });
      const rows = (tables as unknown as Record<string, Row[]>)[table] ?? [];
      const hit = rows.find(r => filters.every(([c, v]) => r[c] === v)) ?? null;
      return Promise.resolve({ data: hit, error: null });
    }
    return builder;
  }
  return { client: { from } as unknown as SupabaseClient, reads };
}

/** The scenario's client: for 'own_read_fails' the shop is on its own number but the channel read errors. */
export function scenarioDb(businessId: string, scenario: LimitScenario) {
  const tables = limitTables(businessId, scenario === 'shared' ? 'shared' : 'own');
  return limitDb(tables, scenario === 'own_read_fails' ? { failTable: 'whatsapp_channels' } : {});
}
