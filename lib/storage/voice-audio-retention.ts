import type { SupabaseClient } from '@supabase/supabase-js';
import { isPrivateUploadPathFor, PRIVATE_UPLOADS_BUCKET } from '@/lib/storage/private-uploads';

/** Retention decisions are durable before Storage removes the private object. */
export async function sweepVoiceAudio(db: SupabaseClient) {
  const { data, error } = await db.rpc('claim_voice_audio_cleanup', { p_limit: 200 });
  if (error || !Array.isArray(data)) return { removed: 0, failed: 1 };
  const work = data as Array<{ path: string; business_id: string }>;
  let failed = 0;
  let removed = 0;
  for (let i = 0; i < work.length; i += 25) {
    const batch = work.slice(i, i + 25);
    const paths = batch.filter(row => isPrivateUploadPathFor(row.path, row.business_id, 'chat-audio')).map(row => row.path);
    failed += batch.length - paths.length;
    if (!paths.length) continue;
    // If removal succeeds, missing objects are also finished; on failure the
    // queued candidates remain for the next hourly sweep. No paths are logged.
    const result = await db.storage.from(PRIVATE_UPLOADS_BUCKET).remove(paths);
    if (result.error) { failed += paths.length; continue; }
    const completed = await db.rpc('complete_voice_audio_cleanup', { p_paths: paths });
    if (completed.error) { failed += paths.length; continue; }
    removed += paths.length;
  }
  return { removed, failed };
}
