/**
 * A short server cache for the admin Dashboard's row-reading parts
 * (requirements r5, S5, F28): money and "active in period" are kept for 5
 * minutes per role, period, time zone and part, and so is owed now (S5).
 * `refresh=1` recomputes, at most once per 30 seconds per key. Head counts,
 * the action strip and latest payments are never cached here.
 */
export const DASHBOARD_CACHE_MS = 5 * 60 * 1000;
/** A forced refresh (refresh=1) recomputes at most once per this long per key. */
export const DASHBOARD_REFRESH_MIN_MS = 30 * 1000;
const MAX_ENTRIES = 200;

const store = new Map<string, { at: number; value: unknown }>();

export async function cached<T>(key: string, now: number, fresh: boolean, load: () => Promise<T>): Promise<{ value: T; at: number }> {
  const hit = store.get(key);
  if (hit && now - hit.at < (fresh ? DASHBOARD_REFRESH_MIN_MS : DASHBOARD_CACHE_MS)) return { value: hit.value as T, at: hit.at };
  const value = await load();
  if (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value as string);
  store.set(key, { at: now, value });
  return { value, at: now };
}

/** Tests only. */
export function resetDashboardCache() {
  store.clear();
}
