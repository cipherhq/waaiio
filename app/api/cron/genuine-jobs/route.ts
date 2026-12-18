import { NextResponse, type NextRequest } from 'next/server';
import { verifyCronAuth } from '@/lib/cron-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyRolloutEnabled, verifyMaintenanceEnabled, verifyDurableRolloutEnabled } from '@/lib/genuine/service';
import { createVerifyStorage } from '@/lib/genuine/storage';
import { runVerifyDigest, runVerifyRetention, runVerifyCeilingAlerts, runVerifyCeilingCleanup } from '@/lib/genuine/dashboard-jobs';
import { runBatchJob, runExportJob, runOrphanExportJob, runOrphanImportJob, runVoidJob } from '@/lib/genuine/worker';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  // Before either deployment gate is configured, do not even construct a
  // service or Storage client. Once maintenance is configured, retain cleanup
  // obligations independently of the active rollout.
  if (!verifyMaintenanceEnabled()) return NextResponse.json({ ok: true, enabled: false });
  const deadline = Date.now() + 45_000;
  const service = createServiceClient({ requestTimeoutMs: 15_000 });
  const maintenanceOnly = !verifyRolloutEnabled() || !await verifyDurableRolloutEnabled(service).catch(()=>false);
  const storage = createVerifyStorage(service);
  const results = await Promise.allSettled([
    runBatchJob(service, storage, deadline, maintenanceOnly),
    runVoidJob(service, deadline),
    runExportJob(service, storage, deadline, maintenanceOnly),
    runOrphanExportJob(service, storage, deadline),
    runOrphanImportJob(service, storage, deadline),
    runVerifyRetention(service),
    maintenanceOnly ? Promise.resolve('disabled') : runVerifyDigest(service,deadline),
    runVerifyCeilingCleanup(service),
    maintenanceOnly ? Promise.resolve('disabled') : runVerifyCeilingAlerts(service,deadline),
  ]);
  // No provider exception, code, path, token or link appears in the response
  // or in logs. Only fixed outcome labels are emitted.
  const outcomes = results.map(result => result.status === 'fulfilled' ? result.value : 'retry_pending');
  return NextResponse.json({ ok: results.every(result => result.status === 'fulfilled'), maintenance_only:maintenanceOnly, outcomes });
}
