/**
 * Production request guard for the live robot's J3 (#1666 r5 F11). J3 only reads Waaiio's own
 * public pages, so any request that could change something on a Waaiio host is stopped:
 * every method other than GET and HEAD to waaiio.com, any *.waaiio.com host or the production
 * database host is aborted, unless its exact origin and path are on the fixed allowlist below.
 *
 * The allowlist is expected to stay empty. The first manual production run records every
 * request the public pages make (`observed`); any POST found there is reviewed in the build PR
 * and either added here with a reason or fixed. A unit test asserts this list exactly.
 */
export const PRODUCTION_SUPABASE_HOST = 'cxcmiqotkowhxinjbytg.supabase.co';

/** Exact `origin + path` entries allowed to receive a non-GET request, each with its reason. */
export const PRODUCTION_WRITE_ALLOWLIST: ReadonlyArray<{ url: string; reason: string }> = Object.freeze([]);

const READ_METHODS = new Set(['GET', 'HEAD']);

export function isWaaiioHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'waaiio.com' || h.endsWith('.waaiio.com') || h === PRODUCTION_SUPABASE_HOST;
}

export type GuardDecision = 'allow' | 'abort';

/** Decides one request. Unparseable URLs on a non-GET are aborted (fail closed). */
export function decideProductionRequest(method: string, rawUrl: string): GuardDecision {
  const m = method.toUpperCase();
  if (READ_METHODS.has(m)) return 'allow';
  let url: URL;
  try { url = new URL(rawUrl); } catch { return 'abort'; }
  if (url.protocol === 'data:' || url.protocol === 'blob:') return 'allow';
  if (!isWaaiioHost(url.hostname)) return 'allow';
  const key = `${url.origin}${url.pathname}`;
  return PRODUCTION_WRITE_ALLOWLIST.some(e => e.url === key) ? 'allow' : 'abort';
}

/**
 * F11 first-run evidence, as shown in the run summary. A label is printed only when it is exactly
 * "METHOD https://host[:port]/path" with plain path segments (letters, digits, . _ ~ -), at most
 * 200 characters: no query, fragment, @, %-encoding or anything else that could carry a personal
 * value. Anything else is counted, not shown. Duplicates are dropped and at most 50 are listed.
 */
const SAFE_WRITE_LABEL = /^(POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE) https:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~-]*)*$/;
export const WRITE_LABELS_SHOWN_MAX = 50;

export function safeWriteLabels(lines: string[]): { shown: string[]; hidden: number } {
  const shown: string[] = [];
  let hidden = 0;
  for (const raw of lines) {
    const label = raw.trim();
    if (!label) continue;
    if (label.length > 200 || !SAFE_WRITE_LABEL.test(label)) { hidden++; continue; }
    if (!shown.includes(label)) shown.push(label);
  }
  if (shown.length > WRITE_LABELS_SHOWN_MAX) { hidden += shown.length - WRITE_LABELS_SHOWN_MAX; shown.length = WRITE_LABELS_SHOWN_MAX; }
  return { shown, hidden };
}

export function writeLabelsMarkdown(lines: string[]): string {
  const { shown, hidden } = safeWriteLabels(lines);
  const out = ['### J3 non-GET requests (F11 first-run evidence)', ''];
  if (!shown.length && !hidden) out.push('None: the public pages sent no non-GET request.');
  for (const l of shown) out.push(`- \`${l}\``);
  if (hidden) out.push(`- ${hidden} more not shown (not in the safe method + origin + path form)`);
  return out.join('\n') + '\n';
}

/** A request as recorded for the run summary: method, origin and path only (no query or fragment). */
export function safeRequestLabel(method: string, rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${method.toUpperCase()} ${u.origin}${u.pathname}`;
  } catch {
    return `${method.toUpperCase()} (unparseable URL)`;
  }
}
