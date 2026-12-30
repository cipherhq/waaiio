/**
 * The two Supabase project refs Waaiio runs on (#1665 r7 S2: one shared non-test module).
 *
 * Moved here from e2e/fixtures/staging-guard.ts, which re-exports them, so the staging guards and
 * the server-side staging capture switch (lib/bot-capture/capture-switch.ts) read one hard-coded
 * pair. The switch derives the running server's ref from its own Supabase URL, never from a
 * separate environment variable.
 */

/** Supabase project ref for staging: the ONLY ref the capture switch accepts. */
export const STAGING_SUPABASE_REF = 'tqjvrzopvtczxfxiwmnz';

/** Production Supabase ref: always refused. */
export const PRODUCTION_SUPABASE_REF = 'cxcmiqotkowhxinjbytg';

/** The project ref of a `https://<ref>.supabase.co` URL, or null for any other or unparseable URL. */
export function supabaseRefFromUrl(url: string | undefined | null): string | null {
  if (!url) return null;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== 'https:') return null;
  const m = /^([a-z0-9]{20})\.supabase\.co$/.exec(parsed.hostname.toLowerCase());
  return m ? m[1] : null;
}
