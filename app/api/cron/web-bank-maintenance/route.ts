import { NextRequest, NextResponse } from 'next/server';
import { verifyCronAuth } from '@/lib/cron-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { runWebBankMaintenance } from '@/lib/shop/web-bank-cron';
export const runtime = 'nodejs';
export const maxDuration = 300;
export async function GET(request: NextRequest) {
  const auth = verifyCronAuth(request);
  if (auth) return auth;
  try {
    return NextResponse.json(await runWebBankMaintenance(createServiceClient()));
  } catch { return NextResponse.json({ error: 'Managed payment maintenance unavailable' }, { status: 503 }); }
}
