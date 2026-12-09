/**
 * WD-F48 retention (Q12): rider photos are deleted 30 days after a rejected, withdrawn or abandoned sign-up (and
 * 30 days after a newer photo replaced them), and 12 months after a rider is removed. private.wdr_documents_due
 * decides what is due; here the file is removed from the private bucket first, then the row is marked deleted
 * (the row itself stays, without a file, for the audit trail). Runs in the weekly data-retention cron.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { RIDER_DOCUMENTS_BUCKET } from './documents';

export async function sweepRiderDocuments(db: SupabaseClient, maxBatches = 5): Promise<{ deleted: number; failed: number }> {
  let deleted = 0, failed = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const { data, error } = await db.rpc('svc_wdr_documents_due', { p_limit: 100 });
    if (error) return { deleted, failed: failed + 1 };
    const due = (data ?? []) as Array<{ id: string; storage_path: string }>;
    if (!due.length) break;
    let progressed = 0;
    for (const d of due) {
      const removed = await db.storage.from(RIDER_DOCUMENTS_BUCKET).remove([d.storage_path]);
      if (removed.error) { failed++; continue; }
      const marked = await db.rpc('svc_wdr_document_deleted', { p_document_id: d.id });
      if (marked.error) { failed++; continue; }
      deleted++; progressed++;
    }
    if (!progressed) break;
  }
  return { deleted, failed };
}
