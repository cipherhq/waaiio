/**
 * #1723 S2, F4, F5: the shared public FAQ read selects only question and answer, for one
 * business, active rows only, in the merchant's order, capped at 100, and fails to an empty list.
 */
import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadPublicFaqs, PUBLIC_FAQ_LIMIT } from '../public-faqs';

type Call = [string, ...unknown[]];

function recordingClient(result: { data: unknown; error: unknown } | Error) {
  const calls: Call[] = [];
  const builder: Record<string, unknown> = {};
  for (const name of ['select', 'eq', 'order', 'limit']) {
    builder[name] = (...args: unknown[]) => { calls.push([name, ...args]); return builder; };
  }
  builder.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    result instanceof Error ? Promise.reject(result).then(resolve, reject) : Promise.resolve(result).then(resolve, reject);
  const client = { from: (table: string) => { calls.push(['from', table]); return builder; } } as unknown as SupabaseClient;
  return { client, calls };
}

describe('loadPublicFaqs (#1723)', () => {
  it('reads only question and answer of this business\'s active rows, in merchant order, capped', async () => {
    const { client, calls } = recordingClient({ data: [{ question: 'Q1', answer: 'A1' }], error: null });
    expect(await loadPublicFaqs(client, 'biz-1')).toEqual([{ question: 'Q1', answer: 'A1' }]);
    expect(calls).toEqual([
      ['from', 'business_faq'],
      ['select', 'question, answer'],
      ['eq', 'business_id', 'biz-1'],
      ['eq', 'is_active', true],
      ['order', 'sort_order', { ascending: true }],
      ['order', 'created_at', { ascending: true }],
      ['limit', PUBLIC_FAQ_LIMIT],
    ]);
    expect(PUBLIC_FAQ_LIMIT).toBe(100);
  });

  it('passes on only question and answer even if a row carries more fields', async () => {
    const { client } = recordingClient({
      data: [{ question: 'Q', answer: 'A', keywords: ['secret'], hit_count: 9, id: 'x', business_id: 'biz-1' }],
      error: null,
    });
    expect(await loadPublicFaqs(client, 'biz-1')).toEqual([{ question: 'Q', answer: 'A' }]);
  });

  it('a read error, a thrown error or no data gives an empty list', async () => {
    expect(await loadPublicFaqs(recordingClient({ data: null, error: { message: 'boom' } }).client, 'biz-1')).toEqual([]);
    expect(await loadPublicFaqs(recordingClient(new Error('network')).client, 'biz-1')).toEqual([]);
    expect(await loadPublicFaqs(recordingClient({ data: null, error: null }).client, 'biz-1')).toEqual([]);
  });
});
