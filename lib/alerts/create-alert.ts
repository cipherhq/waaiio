import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js';

interface AlertInput {
  businessId: string;
  type: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  message: string;
  metadata?: Record<string, unknown>;
}

/**
 * Insert a dashboard alert. Returns the insert error (null on success) so a caller
 * that must not lose the alert can check it; existing fire-and-forget callers ignore
 * the return and are unaffected.
 */
export async function createAlert(
  supabase: SupabaseClient,
  input: AlertInput,
): Promise<{ error: PostgrestError | null }> {
  const res = await supabase.from('alerts').insert({
    business_id: input.businessId,
    type: input.type,
    severity: input.severity,
    title: input.title,
    message: input.message,
    metadata: input.metadata || {},
  });
  return { error: res?.error ?? null };
}
