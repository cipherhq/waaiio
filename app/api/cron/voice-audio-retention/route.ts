import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { sweepVoiceAudio } from '@/lib/storage/voice-audio-retention';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Hourly cleanup of expired or abandoned private voice recordings (#1414). */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  try {
    const result = await sweepVoiceAudio(createServiceClient());
    return NextResponse.json({ ok: result.failed === 0, ...result }, { status: result.failed ? 500 : 200 });
  } catch {
    return NextResponse.json({ ok: false, error: 'voice_cleanup_failed' }, { status: 500 });
  }
}
