import type { MetadataPatch } from './merge';

/**
 * Browser helper for dashboard screens: saves only the given businesses.metadata
 * keys through /api/business/metadata, which merges them into the current
 * metadata on the server. Never sends the whole metadata object.
 *
 * Returns { error } like a Supabase write, so callers keep their existing
 * success and failure handling.
 */
export async function saveBusinessMetadata(businessId: string, patch: MetadataPatch): Promise<{ error: Error | null }> {
  try {
    const res = await fetch('/api/business/metadata', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ business_id: businessId, ...patch }),
    });
    if (!res.ok) return { error: new Error(`business_metadata_save_failed_${res.status}`) };
    return { error: null };
  } catch (error) {
    return { error: error instanceof Error ? error : new Error('business_metadata_save_failed') };
  }
}
