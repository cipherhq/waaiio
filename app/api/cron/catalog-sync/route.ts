import { NextResponse, type NextRequest } from 'next/server';
import { hasAvailabilityLimit, isAvailableOn } from '@/lib/products/availability';
import { businessToday } from '@/lib/products/availability-today';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { CatalogService, getCurrencyForCountry, assertDedicatedCatalogAccess } from '@/lib/channels/catalog';
import { channelAccessToken } from '@/lib/channels/channel-key';
import { logger } from '@/lib/logger';

/**
 * GET /api/cron/catalog-sync
 *
 * Periodic re-sync of WhatsApp product catalogs.
 * Runs every 6 hours to keep catalog data (prices, stock, availability) in sync.
 * Only processes businesses with active catalogs and dedicated WhatsApp channels.
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const supabase = createServiceClient();

  // Find businesses with active catalogs
  const { data: businesses } = await supabase
    .from('businesses')
    .select('id, name, whatsapp_catalog_id, country_code')
    .not('whatsapp_catalog_id', 'is', null)
    .eq('status', 'active');

  let synced = 0;
  let failed = 0;
  let skipped = 0;

  for (const biz of businesses || []) {
    try {
      // Safety guard: only dedicated channels may sync catalogs
      const guardError = await assertDedicatedCatalogAccess(supabase, biz.id);
      if (guardError) {
        logger.info('[CATALOG CRON] Skipping business — shared/no dedicated channel', {
          businessId: biz.id,
          businessName: biz.name,
          reason: guardError,
        });
        skipped++;
        continue;
      }

      // Get dedicated channel credentials (guard already verified it exists)
      const { data: channel } = await supabase
        .from('whatsapp_channels')
        .select('meta_access_token, waba_id, channel_type, connection_method')
        .eq('business_id', biz.id)
        .eq('channel_type', 'dedicated')
        .eq('provider', 'meta_cloud')
        .eq('is_active', true)
        .maybeSingle();

      const accessToken = channel ? channelAccessToken(channel) : null;
      const wabaId = channel?.waba_id;
      if (!accessToken || !wabaId) continue;

      // Get active products
      const { data: products } = await supabase
        .from('products')
        .select('id, name, description, price, image_url, category, stock_quantity, track_inventory, is_active, available_days, available_from, available_until')
        .eq('business_id', biz.id)
        .eq('is_active', true)
        .is('deleted_at', null);

      if (!products || products.length === 0) continue;

      // M555: items not on sale today (business timezone) are synced as out of stock
      const today = products.some(hasAvailabilityLimit) ? await businessToday(supabase, biz.id, biz.country_code) : null;
      const currency = getCurrencyForCountry(biz.country_code || 'NG');
      const catalogService = new CatalogService(accessToken, wabaId);

      await catalogService.syncProducts(biz.whatsapp_catalog_id, products.map(p => ({
        retailer_id: p.id,
        name: p.name,
        description: p.description || undefined,
        price: Math.round(p.price * 100), // Convert to cents
        currency,
        image_url: p.image_url || undefined,
        url: `https://www.waaiio.com/b/${biz.id}`,
        availability: (!p.track_inventory || (p.stock_quantity === null || p.stock_quantity > 0)) && (!today || isAvailableOn(p, today))
          ? 'in stock' as const
          : 'out of stock' as const,
      })));

      // Update sync timestamps
      const productIds = products.map(p => p.id);
      await supabase
        .from('products')
        .update({ catalog_synced_at: new Date().toISOString() })
        .in('id', productIds)
        .eq('business_id', biz.id);

      // Log the sync
      await supabase.from('catalog_sync_logs').insert({
        business_id: biz.id,
        catalog_id: biz.whatsapp_catalog_id,
        synced_count: products.length,
        failed_count: 0,
        status: 'success',
      });

      synced++;
    } catch (err) {
      logger.error(`[CATALOG CRON] Sync failed for ${biz.name}:`, err);
      failed++;
    }
  }

  return NextResponse.json({
    synced,
    failed,
    skipped,
    total: (businesses || []).length,
  });
}
