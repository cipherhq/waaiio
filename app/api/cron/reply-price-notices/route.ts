import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { notifyReplyPriceChange, type ReplyPriceOutcome } from '@/lib/messaging/reply-price-notice';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const BATCH = 200;

/**
 * Daily (R-P2a, O3): emails shops whose extra-reply price changed without an admin action — a shop price that
 * reached its end, or a country price change — and retries emails that failed. Shops never told a price are
 * recorded without an email. The database lists the shops and decides each email (M602).
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const { data, error } = await createServiceClient().rpc('svc_reply_price_notices_due', { p_limit: BATCH });
  if (error) {
    logger.warn('[CRON:reply-price-notices] List failed:', error.message);
    return NextResponse.json({ error: 'list failed' }, { status: 500 });
  }
  const ids = ((data ?? []) as unknown[]).map(v => (typeof v === 'string' ? v : (v as Record<string, string>)?.svc_reply_price_notices_due)).filter(Boolean);
  const counts: Partial<Record<ReplyPriceOutcome, number>> = {};
  for (const id of ids) {
    const outcome = await notifyReplyPriceChange(id, true);
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return NextResponse.json({ checked: ids.length, ...counts });
}
