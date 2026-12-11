/**
 * Renders every string and every message function of a copy module with fixed sample arguments, so a test can
 * prove which messages changed. A function is called with plain strings first, then with string-like arrays
 * (for list arguments); one that needs an object argument is skipped.
 */
export function renderCopy(mod: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const plain = [1, 2, 3, 4, 5].map(i => `A${i}`);
  const listy = [1, 2, 3, 4, 5].map(i => Object.assign([`A${i}`], { toString: () => `A${i}` }));
  const call = (f: (...a: unknown[]) => unknown): string | null => {
    for (const args of [plain, listy]) {
      try { const r = f(...args); if (typeof r === 'string') return r; } catch { /* try the next shape */ }
    }
    return null;
  };
  const walk = (o: Record<string, unknown>, path: string) => {
    for (const [k, v] of Object.entries(o)) {
      const key = path ? `${path}.${k}` : k;
      if (typeof v === 'string') out[key] = v;
      else if (typeof v === 'function') { const r = call(v as (...a: unknown[]) => unknown); if (r !== null) out[key] = r; }
      else if (v && typeof v === 'object' && !Array.isArray(v)) walk(v as Record<string, unknown>, key);
    }
  };
  walk(mod, '');
  return out;
}
