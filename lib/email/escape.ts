/**
 * HTML-escape a value for email bodies. Own module (re-exported by templates.ts) so routes can
 * import it even where tests mock the templates module.
 */
export function esc(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escape a value a shop or guest typed; null/undefined become ''. */
export function escText(value: unknown): string {
  return value == null ? '' : esc(String(value));
}
