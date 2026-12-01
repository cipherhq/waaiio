/**
 * Own number: may the words people read say it is open? Server only.
 *
 * Yes only when the env switch is on AND the database mode is `everyone`. Never for the one-shop live test;
 * no when the row is missing, ended, unknown, slow or unreadable (plan r5, sections 3 and 8). It answers one
 * yes or no and is for words only: connecting is decided by `ownNumberStep` and, again, by the database.
 *
 * Read fresh every time (r5: the mode is never cached), so a page that uses it must not be cached either:
 * server pages and routes export `dynamic = 'force-dynamic'`, browser code uses `useOwnNumberOpen`.
 */
import { ownNumberEnvOn } from '@/lib/channels/own-number-connect';
import { createServiceClient } from '@/lib/supabase/service';

/** Pages wait for this, so a slow database answers "no" instead of holding the page. */
const READ_LIMIT_MS = 1500;

export async function ownNumberOpenToEveryone(): Promise<boolean> {
  if (!ownNumberEnvOn()) return false;
  try {
    const { data, error } = await createServiceClient().from('own_number_connect_mode')
      .select('mode, ends_at').abortSignal(AbortSignal.timeout(READ_LIMIT_MS)).maybeSingle();
    if (error || data?.mode !== 'everyone') return false;
    return data.ends_at === null || Date.parse(data.ends_at) > Date.now();
  } catch {
    return false;
  }
}
