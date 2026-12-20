const REDIRECT_BASE = 'https://redirect.invalid';

/** Accept only same-origin relative destinations. Keep valid query and fragment values intact. */
export function safeRedirect(raw: string | null, fallback: string): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//')) return fallback;

  // Reject raw control characters before the URL parser can strip them.
  for (const char of raw) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) return fallback;
  }

  // Path separators and controls must not be interpreted differently by a later decoder.
  const pathname = raw.split(/[?#]/, 1)[0];
  if (pathname.includes('\\') || /%(?:25)*(?:2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(pathname)) return fallback;

  try {
    const resolved = new URL(raw, REDIRECT_BASE);
    if (resolved.origin !== REDIRECT_BASE || resolved.pathname.startsWith('//')) return fallback;
    return raw;
  } catch {
    return fallback;
  }
}
