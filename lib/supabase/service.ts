import { createClient as createSupabaseClient } from '@supabase/supabase-js';

interface ServiceClientOptions {
  noStore?: boolean;
  /** Bound individual requests for fenced background work when supplied. */
  requestTimeoutMs?: number;
}

/**
 * Service-role Supabase client — bypasses RLS.
 * Only use in server-side API routes for admin operations.
 *
 * Always sets cache:'no-store' on every fetch to prevent Next.js 14
 * Data Cache from serving stale PostgREST responses. The noStore option
 * is accepted for backward compatibility but is now redundant.
 */
export function createServiceClient(_options: ServiceClientOptions = {}) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceKey) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  }

  return createSupabaseClient(url, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      fetch: (input, init) => {
        if (!_options.requestTimeoutMs) return fetch(input, { ...init, cache: 'no-store' });
        const inherited = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        const timeout = AbortSignal.timeout(_options.requestTimeoutMs);
        const signal = inherited ? AbortSignal.any([inherited, timeout]) : timeout;
        return fetch(input, { ...init, cache: 'no-store', signal });
      },
    },
  });
}
