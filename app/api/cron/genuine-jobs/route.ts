import { NextResponse, type NextRequest } from 'next/server';
import { verifyCronAuth } from '@/lib/cron-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyRolloutEnabled } from '@/lib/genuine/service';
import { createVerifyStorage } from '@/lib/genuine/storage';
import { runBatchJob, runExportJob, runOrphanExportJob, runOrphanImportJob, runVoidJob } from '@/lib/genuine/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  if (!verifyRolloutEnabled()) return NextResponse.json({ ok: true, enabled: false });
  const service = createServiceClient({ requestTimeoutMs: 15_000 });
  const storage = createVerifyStorage(service);
  const deadline = Date.now() + 45_000;
  const results = await Promise.allSettled([
    runBatchJob(service, storage, deadline),
    runVoidJob(service, deadline),
    runExportJob(service, storage, deadline),
    runOrphanExportJob(service, storage, deadline),
    runOrphanImportJob(service, storage, deadline),
  ]);
  // No provider exception, code, path, token or link appears in the response
  // or in logs. Only fixed outcome labels are emitted.
  const outcomes = results.map(result => result.status === 'fulfilled' ? result.value : 'retry_pending');
  return NextResponse.json({ ok: results.every(result => result.status === 'fulfilled'), outcomes });
}
