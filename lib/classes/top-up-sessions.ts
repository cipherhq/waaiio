import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';

/**
 * #1818: daily top-up of class sessions, run from the cleanup cron.
 *
 * generate_class_sessions(service, 28) only ran when a class or its schedule was created or edited, so every class
 * stopped 28 days after its last edit. This calls the same generator, unchanged, for every eligible class:
 *   - the service is an active class (services.is_class, services.is_active);
 *   - its business is active (businesses.status = 'active', so pending and suspended businesses are skipped);
 *   - it has an active recurrence rule that the generator would use today (is_active, effective_from within the
 *     horizon, effective_until unset or not yet past: the generator's own rule filter).
 * Classes whose furthest future session is soonest go first, in 3 of every 4 batch slots. Every 4th slot comes from
 * a window over the whole list that moves each day, so classes that can never generate (for example, an inactive
 * instructor: the generator returns 0 and they keep sorting first) cannot take every slot every night. At the
 * 200-class cap the window moves 50 places a day, so every eligible class is reached within about n / 50 nights
 * (n = eligible classes) while the time budget allows a full batch. No state is kept between runs.
 * The run stops at maxClasses or at the deadline, whichever comes first; the rest go the next night (the generator
 * is idempotent: ON CONFLICT DO NOTHING).
 * One class's error is logged with its id and never stops the others.
 */

export const CLASS_SESSION_DAYS_AHEAD = 28; // the create and reconcile paths use the same horizon (M325)
const ID_CHUNK = 100;
// PostgREST returns at most 1,000 rows per request, so reads that can pass that are paged with a stable order.
export const READ_PAGE = 1000;
const MAX_PAGES = 500;

/** Reads every row of a query, a page at a time. `page(from, to)` must order by a unique key and apply .range(from, to). */
async function readAllPages<T>(
  what: string,
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let n = 0; n < MAX_PAGES; n++) {
    const { data, error } = await page(n * READ_PAGE, n * READ_PAGE + READ_PAGE - 1);
    if (error) throw new Error(`class top-up: ${what} read failed: ${error.message}`);
    const batch = (data ?? []) as T[];
    rows.push(...batch);
    if (batch.length < READ_PAGE) return rows;
  }
  // Never act on a partial list: a class left out would silently never be topped up
  throw new Error(`class top-up: ${what} read passed ${MAX_PAGES} pages`);
}

/** Stops waiting after `ms` (the work itself may still finish later), so a database call that never answers can't
 *  hold the cleanup route past its limit. */
export async function withinMs<T>(ms: number, work: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('class top-up: timed out')), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export interface TopUpResult {
  eligible: number;
  processed: number;
  generated: number;
  failed: number;
  remaining: number;
}

export interface TopUpOptions {
  /** Stop starting new classes once Date.now() (or clock()) reaches this. */
  deadlineMs: number;
  maxClasses?: number;
  now?: Date;
  clock?: () => number;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * The night's batch: soonest-first in 3 of every 4 slots, and every 4th slot from a window that starts
 * (day number x window size) places into the list and moves on each day, skipping classes already picked.
 * Deterministic for a given list and day. Interleaved, so a deadline cut shortens both shares alike.
 */
export function pickBatch(ordered: string[], maxClasses: number, now: Date): string[] {
  const n = ordered.length;
  const size = Math.min(maxClasses, n);
  const windowSize = Math.max(1, Math.ceil(maxClasses / 4));
  const day = Math.floor(now.getTime() / 86_400_000);
  let rotate = n === 0 ? 0 : (day * windowSize) % n;
  let main = 0;
  const picked = new Set<string>();
  const batch: string[] = [];
  for (let slot = 0; batch.length < size; slot++) {
    let id: string;
    if (slot % 4 === 3) {
      do { id = ordered[rotate]; rotate = (rotate + 1) % n; } while (picked.has(id));
    } else {
      while (picked.has(ordered[main])) main++;
      id = ordered[main];
    }
    picked.add(id);
    batch.push(id);
  }
  return batch;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export async function topUpClassSessions(supabase: SupabaseClient, opts: TopUpOptions): Promise<TopUpResult> {
  const clock = opts.clock ?? Date.now;
  const maxClasses = opts.maxClasses ?? 200;
  const now = opts.now ?? new Date();
  // The generator works in the database's CURRENT_DATE (UTC), so the filters use the UTC date too.
  const today = isoDate(now);
  const horizon = isoDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + CLASS_SESSION_DAYS_AHEAD)));

  // 1. Classes with a rule the generator would use today.
  const rules = await readAllPages<{ service_id: string; effective_until: string | null }>('rules', (from, to) => supabase
    .from('class_recurrence_rules')
    .select('id, service_id, effective_until')
    .eq('is_active', true)
    .lte('effective_from', horizon)
    .or(`effective_until.is.null,effective_until.gte.${sanitizeFilterValue(today)}`) // our own ISO date; sanitized per the .or() rule
    .order('id', { ascending: true })
    .range(from, to));
  const ruleServiceIds = [...new Set(rules
    .filter((r) => r.effective_until === null || r.effective_until >= today)
    .map((r) => r.service_id))];
  if (ruleServiceIds.length === 0) return { eligible: 0, processed: 0, generated: 0, failed: 0, remaining: 0 };

  // 2. Only active classes at active businesses (each chunk asks for at most ID_CHUNK rows, one per id).
  const services: { id: string; business_id: string }[] = [];
  for (const ids of chunks(ruleServiceIds, ID_CHUNK)) {
    const { data, error } = await supabase.from('services').select('id, business_id')
      .in('id', ids).eq('is_class', true).eq('is_active', true);
    if (error) throw new Error(`class top-up: services read failed: ${error.message}`);
    services.push(...((data ?? []) as { id: string; business_id: string }[]));
  }
  const activeBusinesses = new Set<string>();
  for (const ids of chunks([...new Set(services.map((s) => s.business_id))], ID_CHUNK)) {
    const { data, error } = await supabase.from('businesses').select('id').in('id', ids).eq('status', 'active');
    if (error) throw new Error(`class top-up: businesses read failed: ${error.message}`);
    for (const b of (data ?? []) as { id: string }[]) activeBusinesses.add(b.id);
  }
  const eligibleIds = services.filter((s) => activeBusinesses.has(s.business_id)).map((s) => s.id);
  if (eligibleIds.length === 0) return { eligible: 0, processed: 0, generated: 0, failed: 0, remaining: 0 };

  // 3. Order by furthest future session, soonest first (a class with none left goes first).
  const furthest = new Map<string, string>();
  for (const ids of chunks(eligibleIds, ID_CHUNK)) {
    // A chunk of classes can have far more than 1,000 future sessions, so this read is paged too.
    const sessions = await readAllPages<{ service_id: string; date: string }>('sessions', (from, to) => supabase
      .from('class_sessions').select('id, service_id, date')
      .in('service_id', ids).gte('date', today)
      .order('id', { ascending: true })
      .range(from, to));
    for (const row of sessions) {
      const seen = furthest.get(row.service_id);
      if (!seen || row.date > seen) furthest.set(row.service_id, row.date);
    }
  }
  const ordered = [...eligibleIds].sort((a, b) => (furthest.get(a) ?? '').localeCompare(furthest.get(b) ?? '') || a.localeCompare(b));

  // 4. Generate, one class at a time, within the batch limit and the time budget.
  let processed = 0;
  let generated = 0;
  let failed = 0;
  for (const serviceId of pickBatch(ordered, maxClasses, now)) {
    if (clock() >= opts.deadlineMs) break;
    processed++;
    try {
      const { data, error } = await supabase.rpc('generate_class_sessions', {
        p_service_id: serviceId,
        p_days_ahead: CLASS_SESSION_DAYS_AHEAD,
      });
      if (error) {
        failed++;
        logger.withContext({ op: 'class-sessions-top-up', serviceId }).error(`generate_class_sessions failed: ${error.message}`);
        continue;
      }
      generated += typeof data === 'number' ? data : 0;
    } catch (err) {
      failed++;
      logger.withContext({ op: 'class-sessions-top-up', serviceId }).error(`generate_class_sessions threw: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const result = { eligible: ordered.length, processed, generated, failed, remaining: ordered.length - processed };
  logger.withContext({ op: 'class-sessions-top-up' })
    .info(`Class sessions top-up: ${processed} of ${ordered.length} classes processed, ${result.remaining} left, ${generated} sessions added, ${failed} failed`);
  return result;
}
