import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { sweepOrphanedUploads } from '@/lib/custom-flow-responses/upload-sweep';
import { sweepOrphanedFormUploads } from '@/lib/forms/upload-sweep';
import { reportFailure } from '@/lib/observability/report-failure';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type Sweep = typeof sweepOrphanedUploads;
type Outcome = { failed: boolean; body: Record<string, unknown> };

/** One sweep's outcome, with the same error handling and response fields each sweep has always had. */
async function runSweep(job: string, sweep: Sweep): Promise<Outcome> {
  let swept;
  try {
    swept = await sweep(createServiceClient());
  } catch (err) {
    // A throw stops the run before any further delete; report it, never its message.
    reportFailure(err, { area: 'cron', op: 'run', job });
    return { failed: true, body: { ok: false, error: 'sweep_crashed' } };
  }
  const { root_failed, ...result } = swept;
  if (root_failed) return { failed: true, body: { ok: false, error: 'list_failed', ...result } };
  if (result.failed) return { failed: true, body: { ok: false, error: 'sweep_failed', ...result } };
  return { failed: false, body: { ok: true, ...result } };
}

/**
 * Daily orphaned-upload sweeps:
 *  - Custom Flow (#1085): deletes uploaded photos/PDFs over 24 hours old that
 *    no answer points at. Rules in lib/custom-flow-responses/upload-sweep.ts.
 *  - Public forms (M634): deletes unconfirmed form uploads over 24 hours old
 *    and confirmed ones over 48 hours old that no form response points at.
 *    Rules in lib/forms/upload-sweep.ts. It runs here, not on its own cron
 *    path, to keep vercel.json within the 50-path cron cap.
 * The two run side by side (each has a 45 second budget, within this route's
 * 60 seconds) and one failing never stops the other. Any failure is reported
 * and the response is 500 with the counts, so the next day's run retries.
 * The Custom Flow result is at the top level, as before; the form result is
 * under form_uploads.
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const [customFlow, forms] = await Promise.all([
    runSweep('custom-flow-upload-sweep', sweepOrphanedUploads),
    runSweep('form-upload-sweep', sweepOrphanedFormUploads),
  ]);
  const failed = customFlow.failed || forms.failed;
  return NextResponse.json(
    { ...customFlow.body, ok: !failed, form_uploads: forms.body },
    { status: failed ? 500 : 200 },
  );
}
