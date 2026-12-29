import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { sweepOrphanedFormUploads } from '@/lib/forms/upload-sweep';
import { reportFailure } from '@/lib/observability/report-failure';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Public form upload sweep (M634): deletes unconfirmed form
 * uploads over 24 hours old and confirmed ones over 48 hours old that no form
 * response points at. The rules are in
 * lib/forms/upload-sweep.ts. Any failure is reported and the rest of the run
 * carries on; the response is then 500 with the counts.
 * The daily run is /api/cron/custom-flow-upload-sweep, which runs this sweep
 * too, so this path has no vercel.json entry (50-path cron cap). It stays for
 * a manual run with the cron secret.
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  let swept;
  try {
    swept = await sweepOrphanedFormUploads(createServiceClient());
  } catch (err) {
    reportFailure(err, { area: 'cron', op: 'run', job: 'form-upload-sweep' });
    return NextResponse.json({ ok: false, error: 'sweep_crashed' }, { status: 500 });
  }
  const { root_failed, ...result } = swept;
  if (root_failed) return NextResponse.json({ ok: false, error: 'list_failed', ...result }, { status: 500 });
  if (result.failed) return NextResponse.json({ ok: false, error: 'sweep_failed', ...result }, { status: 500 });
  return NextResponse.json({ ok: true, ...result });
}
