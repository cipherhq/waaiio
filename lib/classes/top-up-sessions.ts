import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';

/**
 * #1818: daily top-up of class sessions, run from the cleanup cron.
 *
 * generate_class_sessions(service, 28) only ran when a class or its schedule was created or edited, so every class
 * stopped 28 days after its last edit. This calls the same generator, unchanged, for every eligible class:
 *   - the service is an active class (services.is_class, services.is_active);
 *   - its business is active (businesses.status = 'active', so pending and suspended businesses are skipped);
 *   - it has an active recurrence rule that the generator would use today (is_active, effective_from within the
 *     horizon, effective_until unset or not yet past: the generator's own rule filter).
 * Classes whose furthest future session is soonest go first. The run stops at maxClasses or at the deadline,
 * whichever comes first; the rest go the next night (the generator is idempotent: ON CONFLICT DO NOTHING).
 * One class's error is logged with its id and never stops the others.
 */

export const CLASS_SESSION_DAYS_AHEAD = 28; // the create and reconcile paths use the same horizon (M325)
const ID_CHUNK = 100;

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
  const { data: rules, error: rulesError } = await supabase
    .from('class_recurrence_rules')
    .select('service_id, effective_until')
    .eq('is_active', true)
    .lte('effective_from', horizon);
  if (rulesError) throw new Error(`class top-up: rules read failed: ${rulesError.message}`);
  const ruleServiceIds = [...new Set(((rules ?? []) as { service_id: string; effective_until: string | null }[])
    .filter((r) => r.effective_until === null || r.effective_until >= today)
    .map((r) => r.service_id))];
  if (ruleServiceIds.length === 0) return { eligible: 0, processed: 0, generated: 0, failed: 0, remaining: 0 };

  // 2. Only active classes at active businesses.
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
    const { data, error } = await supabase.from('class_sessions').select('service_id, date')
      .in('service_id', ids).gte('date', today);
    if (error) throw new Error(`class top-up: sessions read failed: ${error.message}`);
    for (const row of (data ?? []) as { service_id: string; date: string }[]) {
      const seen = furthest.get(row.service_id);
      if (!seen || row.date > seen) furthest.set(row.service_id, row.date);
    }
  }
  const ordered = [...eligibleIds].sort((a, b) => (furthest.get(a) ?? '').localeCompare(furthest.get(b) ?? '') || a.localeCompare(b));

  // 4. Generate, one class at a time, within the batch limit and the time budget.
  let processed = 0;
  let generated = 0;
  let failed = 0;
  for (const serviceId of ordered.slice(0, maxClasses)) {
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
