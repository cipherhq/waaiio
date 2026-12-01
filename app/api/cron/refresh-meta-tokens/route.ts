import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { checkOwnNumbers } from '@/lib/channels/own-number-health-check';
import { encryptToken, decryptToken } from '@/lib/encryption';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * GET /api/cron/refresh-meta-tokens
 *
 * Refreshes Meta Cloud API access tokens before they expire.
 * Runs daily at 3 AM UTC. Proactively refreshes tokens expiring within 14 days.
 *
 * Meta long-lived tokens last ~60 days. This cron exchanges them for new
 * long-lived tokens using the fb_exchange_token grant type.
 *
 * Own numbers (Embedded Signup) are never exchanged here: only their owner's Reconnect replaces that key.
 * They get the daily check instead (own-number-health-check.ts).
 */
/** The opposite of isOwnNumber(). `neq` alone would drop rows without a method. */
const NOT_OWN_NUMBER = 'connection_method.is.null,connection_method.neq.embedded_signup,channel_type.eq.shared';
/** Key renewal starts nothing new after this, so the own-number check always gets its time. */
const RENEW_FOR_MS = 120_000;
const NOT_CONFIGURED = { ok: false, error: 'Meta app credentials not configured' };

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const appId = process.env.NEXT_PUBLIC_META_APP_ID;
  const appSecret = process.env.META_APP_SECRET;

  if (!appId || !appSecret) {
    logger.error('[refresh-meta-tokens] META_APP_ID or META_APP_SECRET not configured');
    reportFailure(new Error('meta app credentials missing'), { area: 'cron', op: 'config', job: 'refresh-meta-tokens' });
    if (!appId) return NextResponse.json(NOT_CONFIGURED, { status: 500 });
  }

  const supabase = createServiceClient();
  // The own-number check needs the app id only.
  const { status, body } = appSecret ? await refreshKeys(supabase, appId, appSecret) : { status: 500, body: NOT_CONFIGURED };
  const own_numbers = await checkOwnNumbers(supabase, appId);
  return NextResponse.json({ ...body, own_numbers }, { status });
}

async function refreshKeys(supabase: ReturnType<typeof createServiceClient>, appId: string, appSecret: string): Promise<{ status: number; body: Record<string, unknown> }> {
  // Calculate the cutoff: 14 days from now
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() + 14);

  // Find channels with tokens expiring within 14 days
  const { data: channels, error: queryError } = await supabase
    .from('whatsapp_channels')
    .select('id, business_id, meta_access_token, meta_token_expires_at, updated_at')
    .eq('provider', 'meta_cloud')
    .eq('is_active', true)
    .or(NOT_OWN_NUMBER)
    .not('meta_access_token', 'is', null)
    .lte('meta_token_expires_at', cutoff.toISOString())
    .order('meta_token_expires_at');

  if (queryError) {
    logger.error('[refresh-meta-tokens] Failed to query channels', { error: queryError.message });
    reportFailure(queryError, { area: 'cron', op: 'channel_query', job: 'refresh-meta-tokens' });
    return { status: 500, body: { ok: false, error: 'Failed to query channels' } };
  }

  if (!channels || channels.length === 0) {
    logger.info('[refresh-meta-tokens] No tokens need refreshing');
    return { status: 200, body: { ok: true, processed: 0, refreshed: 0, errors: 0, skipped: 0 } };
  }

  let refreshed = 0;
  let errors = 0;
  let skipped = 0;
  const stopAt = Date.now() + RENEW_FOR_MS;

  // Process sequentially to respect Meta's rate limits (~200 calls/hour)
  for (const [i, channel] of channels.entries()) {
    if (Date.now() >= stopAt) {
      skipped = channels.length - i;
      reportFailure(new Error('meta keys not renewed in time'), { area: 'cron', op: 'renewal_out_of_time', job: 'refresh-meta-tokens' });
      break;
    }
    try {
      // Decrypt the existing token
      const currentToken = decryptToken(channel.meta_access_token);

      // Exchange for a new long-lived token
      const url = new URL('https://graph.facebook.com/v22.0/oauth/access_token');
      url.searchParams.set('grant_type', 'fb_exchange_token');
      url.searchParams.set('client_id', appId);
      url.searchParams.set('client_secret', appSecret);
      url.searchParams.set('fb_exchange_token', currentToken);

      const response = await fetch(url.toString(), { signal: AbortSignal.timeout(8000) });
      const data = await response.json();

      if (!response.ok || data.error) {
        const errorMsg = data.error?.message || `HTTP ${response.status}`;
        logger.error('[refresh-meta-tokens] Meta API error', {
          channelId: channel.id,
          businessId: channel.business_id,
          error: errorMsg,
        });
        errors++;
        continue;
      }

      if (!data.access_token) {
        logger.error('[refresh-meta-tokens] No access_token in response', {
          channelId: channel.id,
          businessId: channel.business_id,
        });
        errors++;
        continue;
      }

      // Calculate new expiry from the expires_in field (seconds)
      const expiresAt = new Date();
      if (data.expires_in) {
        expiresAt.setSeconds(expiresAt.getSeconds() + data.expires_in);
      } else {
        // Default to 60 days if expires_in not provided
        expiresAt.setDate(expiresAt.getDate() + 60);
      }

      // Encrypt and store the new token
      const encryptedToken = encryptToken(data.access_token);

      // Only over the key that was exchanged: not over one that was replaced, erased, switched off or turned
      // into an own number meanwhile. Every writer of the key also moves one of these two times; the key
      // itself is not put into the request address.
      const { data: updated, error: updateError } = await supabase
        .from('whatsapp_channels')
        .update({
          meta_access_token: encryptedToken,
          meta_token_expires_at: expiresAt.toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', channel.id)
        .eq('is_active', true)
        .eq('meta_token_expires_at', channel.meta_token_expires_at)
        .eq('updated_at', channel.updated_at)
        .not('meta_access_token', 'is', null)
        .or(NOT_OWN_NUMBER)
        .select('id');

      if (updateError) {
        logger.error('[refresh-meta-tokens] Failed to update channel', {
          channelId: channel.id,
          businessId: channel.business_id,
          error: updateError.message,
        });
        errors++;
        continue;
      }

      if (!updated?.length) {
        logger.warn('[refresh-meta-tokens] Channel changed meanwhile, left as it is', { channelId: channel.id });
        continue;
      }

      logger.info('[refresh-meta-tokens] Token refreshed', {
        channelId: channel.id,
        businessId: channel.business_id,
        expiresAt: expiresAt.toISOString(),
      });
      refreshed++;
    } catch (err) {
      logger.error('[refresh-meta-tokens] Unexpected error', {
        channelId: channel.id,
        businessId: channel.business_id,
        error: err instanceof Error ? err.message : String(err),
      });
      Sentry.captureException(err, { tags: { cron: 'refresh-meta-tokens' } });
      errors++;
    }
  }

  logger.info('[refresh-meta-tokens] Completed', {
    processed: channels.length - skipped,
    refreshed,
    errors,
    skipped,
  });

  return { status: 200, body: { ok: true, processed: channels.length - skipped, refreshed, errors, skipped } };
}
