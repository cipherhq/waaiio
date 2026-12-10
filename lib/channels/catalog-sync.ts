/**
 * Sync a shop's active products to its WhatsApp catalog on its own number's account. Server only.
 * The body of POST /api/catalog/sync, shared with the own-number move (#1336 F10), which runs it once right
 * after a Reconnect moved the shop to a new Messaging Account.
 */
import { hasAvailabilityLimit, isAvailableOn } from '@/lib/products/availability';
import { businessToday } from '@/lib/products/availability-today';
import { createServiceClient } from '@/lib/supabase/service';
import { CatalogService, getCurrencyForCountry, assertDedicatedCatalogAccess } from '@/lib/channels/catalog';
import { channelAccessToken } from '@/lib/channels/channel-key';
import { logger } from '@/lib/logger';
import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import { catalogNeedsOwnNumber } from '@/lib/own-number-setup-words';

type Db = ReturnType<typeof createServiceClient>;
export type CatalogSyncResult =
  | { ok: true; catalogId: string; synced: number; failed: number; total: number }
  | { ok: false; status: number; error: string };

export async function syncShopCatalog(service: Db, biz: { id: string; name: string; country_code: string | null }): Promise<CatalogSyncResult> {
  // Safety guard: only dedicated channels may sync catalogs
  const guardError = await assertDedicatedCatalogAccess(service, biz.id);
  if (guardError) return { ok: false, status: 403, error: guardError };

  // Get WhatsApp channel credentials (guard already verified dedicated channel exists)
  const { data: channel } = await service
    .from('whatsapp_channels')
    .select('meta_access_token, waba_id, channel_type, connection_method')
    .eq('business_id', biz.id)
    .eq('channel_type', 'dedicated')
    .eq('provider', 'meta_cloud')
    .eq('is_active', true)
    .maybeSingle();

  const accessToken = channel ? channelAccessToken(channel) : null;
  const wabaId = channel?.waba_id;

  if (!accessToken || !wabaId) {
    // C23 (approved): no usable key or account on the shop's own number row.
    return { ok: false, status: 400, error: catalogNeedsOwnNumber(await ownNumberOpenToEveryone()) };
  }

  // Load products
  const { data: products } = await service
    .from('products')
    .select('id, name, description, price, category, image_url, stock_quantity, is_active, available_days, available_from, available_until')
    .eq('business_id', biz.id)
    .eq('is_active', true);

  if (!products?.length) {
    return { ok: false, status: 400, error: 'No active products to sync' };
  }

  // M555: items not on sale today (business timezone) are synced as out of stock
  const today = products.some(hasAvailabilityLimit) ? await businessToday(service, biz.id, biz.country_code) : null;
  const currency = getCurrencyForCountry(biz.country_code || 'NG');
  const catalog = new CatalogService(accessToken, wabaId);

  // Get or create catalog
  const catalogId = await catalog.getOrCreateCatalog(biz.name);
  if (!catalogId) {
    return { ok: false, status: 500, error: 'Failed to create WhatsApp catalog' };
  }

  // Sync products
  const result = await catalog.syncProducts(catalogId, products.map(p => ({
    retailer_id: p.id,
    name: p.name,
    description: p.description || undefined,
    price: Math.round(p.price * 100), // Convert to cents
    currency,
    image_url: p.image_url || undefined,
    category: p.category || undefined,
    availability: (p.stock_quantity === null || p.stock_quantity > 0) && (!today || isAvailableOn(p, today)) ? 'in stock' as const : 'out of stock' as const,
  })));

  // Store whatsapp_catalog_id on the business record
  await service.from('businesses').update({
    whatsapp_catalog_id: catalogId,
  }).eq('id', biz.id);

  // Mark synced products with catalog_synced_at
  if (result.synced > 0) {
    const productIds = products.map(p => p.id);
    await service.from('products').update({
      catalog_synced_at: new Date().toISOString(),
    }).in('id', productIds).eq('business_id', biz.id);
  }

  // Log to catalog_sync_logs
  const logStatus = result.failed === 0 ? 'success' : result.synced === 0 ? 'failed' : 'partial';
  await service.from('catalog_sync_logs').insert({
    business_id: biz.id,
    catalog_id: catalogId,
    synced_count: result.synced,
    failed_count: result.failed,
    status: logStatus,
    error_message: result.failed > 0 ? `${result.failed} product(s) failed to sync` : null,
  });

  logger.debug('[CATALOG] Sync result:', result);

  return { ok: true, catalogId, synced: result.synced, failed: result.failed, total: products.length };
}
