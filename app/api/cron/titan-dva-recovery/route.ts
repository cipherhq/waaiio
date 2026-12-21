import { NextResponse, type NextRequest } from 'next/server';
import { verifyCronAuth } from '@/lib/cron-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { titanDvaStagingConfig } from '@/lib/payments/titan-dva/config';
import { recoverTitanDvaRefunds } from '@/lib/payments/titan-dva/refund-service';
import { sweepTitanDvaNotices } from '@/lib/payments/titan-dva/notice-service';
import { recoverTitanDvaWork } from '@/lib/payments/titan-dva/apply-service';
import { sweepTitanDvaReadyNotices } from '@/lib/payments/titan-dva/ready-notice';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  const config = titanDvaStagingConfig();
  if (!config) return NextResponse.json({ ok: true, disabled: true });
  try {
    const db = createServiceClient({ requestTimeoutMs: 5000 });
    const [payments, refunds, notices, readyNotices] = await Promise.allSettled([
      recoverTitanDvaWork(db, config.provider.domain, config.provider.integrationId),
      recoverTitanDvaRefunds(db),
      sweepTitanDvaNotices(db),
      sweepTitanDvaReadyNotices(db),
    ]);
    if (payments.status !== 'fulfilled' || refunds.status !== 'fulfilled' || notices.status !== 'fulfilled' || readyNotices.status !== 'fulfilled') {
      return NextResponse.json({ error: 'dva_recovery_retry' }, { status: 503 });
    }
    return NextResponse.json({ ok: true, ...payments.value, refunds: refunds.value, notices: notices.value, readyNotices: readyNotices.value });
  } catch {
    return NextResponse.json({ error: 'dva_recovery_retry' }, { status: 503 });
  }
}
