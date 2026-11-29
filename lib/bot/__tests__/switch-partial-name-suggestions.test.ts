/**
 * "switch simi" / "connect simi" must offer "Simi Scents" (Owner report 2026-11-29).
 *
 * The name search already finds a business whose name contains the typed word, but
 * the spelling check (built for typos) rejected it because "simi" is far shorter
 * than "simiscents", and the contains-the-word fallback only ran when the search
 * found nothing. With `partialNameFallback` (used only by switch/connect), those
 * found businesses are offered as suggestions. Ordinary first messages keep the
 * old behaviour.
 *
 * Real detection code; only the database is an executable fake that applies the
 * query filters (eq / not / or / ilike / limit).
 */
import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { detectBotCodeWithSuggestions } from '@/lib/bot/handlers/bot-code-detection';
import { directoryFakeDb, biz, uid } from '@/lib/marketplace/__tests__/helpers/directory-fake-db';

const SIMI = uid(1);
const OTHER = uid(2);
const rows = () => [
  biz(SIMI, 'Simi Scents', { bot_code: 'SIMISCENTS', country_code: 'NG', total_bookings: 0, rating_avg: 0 }),
  biz(OTHER, 'Bukka Hut', { bot_code: 'BUKKA-HUT', country_code: 'NG', total_bookings: 0, rating_avg: 0 }),
];
const dbOf = (r = rows(), hiddenIds: string[] = []) =>
  directoryFakeDb(r, { hiddenIds }).db as unknown as SupabaseClient;
const withSimi = (more: Record<string, unknown>) => { const r = rows(); r[0] = { ...r[0], ...more }; return r; };

describe('switch/connect partial business names', () => {
  it('"simi" with the switch option suggests Simi Scents', async () => {
    const res = await detectBotCodeWithSuggestions(dbOf(), 'simi', '+2348000000000', null, { partialNameFallback: true });
    expect(res.authority).toBe('suggestion');
    expect(res.businessId).toBeNull();
    expect(res.suggestions?.map((s) => s.id)).toEqual([SIMI]);
  });

  it('trailing punctuation ("simi,") still suggests Simi Scents', async () => {
    const res = await detectBotCodeWithSuggestions(dbOf(), 'simi,', '+2348000000000', null, { partialNameFallback: true });
    expect(res.suggestions?.map((s) => s.id)).toEqual([SIMI]);
  });

  it('"scents" (a later word of the name) also suggests Simi Scents', async () => {
    const res = await detectBotCodeWithSuggestions(dbOf(), 'scents', '+2348000000000', null, { partialNameFallback: true });
    expect(res.suggestions?.map((s) => s.id)).toEqual([SIMI]);
  });

  it('an exact bot code still enters directly', async () => {
    const res = await detectBotCodeWithSuggestions(dbOf(), 'simiscents', '+2348000000000', null, { partialNameFallback: true });
    expect(res).toMatchObject({ businessId: SIMI, authority: 'exact' });
  });

  it('a name nobody has still finds nothing', async () => {
    const res = await detectBotCodeWithSuggestions(dbOf(), 'zzqx', '+2348000000000', null, { partialNameFallback: true });
    expect(res.suggestions ?? []).toEqual([]);
  });

  it('words under 3 letters never pull in partial matches', async () => {
    const res = await detectBotCodeWithSuggestions(dbOf(), 'si', '+2348000000000', null, { partialNameFallback: true });
    expect(res.suggestions ?? []).toEqual([]);
  });

  it('inactive businesses are never suggested', async () => {
    const r = rows();
    r[0] = { ...r[0], status: 'suspended' };
    const res = await detectBotCodeWithSuggestions(dbOf(r), 'simi', '+2348000000000', null, { partialNameFallback: true });
    expect(res.suggestions ?? []).toEqual([]);
  });

  // Owner decision 2026-11-29: hidden from the directory = off the /directory page
  // only, so switch/connect still offers it to everyone (Simi Scents on staging).
  it.each([
    ['merchant switched discovery off', withSimi({ discovery_enabled: false }), []],
    ['admin directory_hidden list', rows(), [SIMI]],
  ])('a directory-hidden business is still suggested by partial name (%s)', async (_label, r, hidden) => {
    const res = await detectBotCodeWithSuggestions(dbOf(r, hidden), 'simi', '+2348000000000', null, { partialNameFallback: true });
    expect(res.suggestions?.map((s) => s.id)).toEqual([SIMI]);
  });

  it('a messaging-suspended business is never suggested (#1083)', async () => {
    const res = await detectBotCodeWithSuggestions(dbOf(withSimi({ messaging_suspended: true })), 'simi', '+2348000000000', null, { partialNameFallback: true });
    expect(res.suggestions ?? []).toEqual([]);
  });

  it('a database error on the availability re-check suggests nothing (fails closed)', async () => {
    const db = dbOf() as unknown as { from: (t: string) => Record<string, (...a: unknown[]) => unknown> };
    const failing = {
      ...db,
      from: (t: string) => {
        const q = db.from(t);
        const realIn = q.in;
        // Only the re-check uses .in(): make it fail like a database error.
        q.in = (...a: unknown[]) => {
          realIn(...a);
          return { then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
            Promise.resolve({ data: null, error: { message: 'db down' } }).then(ok, ko) };
        };
        return q;
      },
    } as unknown as SupabaseClient;
    const res = await detectBotCodeWithSuggestions(failing, 'simi', '+2348000000000', null, { partialNameFallback: true });
    expect(res.suggestions ?? []).toEqual([]);
  });

  it('a hidden business keeps its exact code', async () => {
    const res = await detectBotCodeWithSuggestions(dbOf(withSimi({ discovery_enabled: false }), [SIMI]), 'simiscents', '+2348000000000', null, { partialNameFallback: true });
    expect(res).toMatchObject({ businessId: SIMI, authority: 'exact' });
  });

  it('without the switch option (ordinary first message) behaviour is unchanged', async () => {
    const res = await detectBotCodeWithSuggestions(dbOf(), 'simi', '+2348000000000');
    expect(res.suggestions ?? []).toEqual([]);
  });
});
