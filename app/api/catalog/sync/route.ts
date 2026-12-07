import { NextResponse, type NextRequest } from 'next/server';
import { hasAvailabilityLimit, isAvailableOn } from '@/lib/products/availability';
import { businessToday } from '@/lib/products/availability-today';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { CatalogService, getCurrencyForCountry, assertDedicatedCatalogAccess } from '@/lib/channels/catalog';
import { channelAccessToken } from '@/lib/channels/channel-key';
import { logger } from '@/lib/logger';
import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import { catalogNeedsOwnNumber } from '@/lib/own-number-setup-words';

/**
 * POST /api/catalog/sync
 *
 * Syncs a business's products to their WhatsApp catalog.
 * Requires business to have a dedicated Meta Cloud channel with WABA ID.
 */
export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { business_id } = await request.json();
  if (!business_id) return NextResponse.json({ error: 'Missing business_id' }, { status: 400 });

  // Verify ownership
  const { data: biz } = await supabase
    .from('businesses')
    .select('id, name, country_code')
    .eq('id', business_id)
    .eq('owner_id', user.id)
    .single();
  if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });

  // Safety guard: only dedicated channels may sync catalogs
  const service = createServiceClient();
  const guardError = await assertDedicatedCatalogAccess(service, business_id);
  if (guardError) {
    return NextResponse.json({ error: guardError }, { status: 403 });
  }

  // Get WhatsApp channel credentials (guard already verified dedicated channel exists)
  const { data: channel } = await service
    .from('whatsapp_channels')
    .select('meta_access_token, waba_id, channel_type, connection_method')
    .eq('business_id', business_id)
    .eq('channel_type', 'dedicated')
    .eq('provider', 'meta_cloud')
    .eq('is_active', true)
    .maybeSingle();

  const accessToken = channel ? channelAccessToken(channel) : null;
  const wabaId = channel?.waba_id;

  if (!accessToken || !wabaId) {
    // C23 (approved): no usable key or account on the shop's own number row.
    return NextResponse.json({ error: catalogNeedsOwnNumber(await ownNumberOpenToEveryone()) }, { status: 400 });
  }

  // Load products
  const { data: products } = await service
    .from('products')
    .select('id, name, description, price, category, image_url, stock_quantity, is_active, available_days, available_from, available_until')
    .eq('business_id', business_id)
    .eq('is_active', true);

  if (!products?.length) {
    return NextResponse.json({ error: 'No active products to sync' }, { status: 400 });
  }

  // M555: items not on sale today (business timezone) are synced as out of stock
  const today = products.some(hasAvailabilityLimit) ? await businessToday(service, business_id, biz.country_code) : null;
  const currency = getCurrencyForCountry(biz.country_code || 'NG');
  const catalog = new CatalogService(accessToken, wabaId);

  // Get or create catalog
  const catalogId = await catalog.getOrCreateCatalog(biz.name);
  if (!catalogId) {
    return NextResponse.json({ error: 'Failed to create WhatsApp catalog' }, { status: 500 });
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
  }).eq('id', business_id);

  // Mark synced products with catalog_synced_at
  if (result.synced > 0) {
    const productIds = products.map(p => p.id);
    await service.from('products').update({
      catalog_synced_at: new Date().toISOString(),
    }).in('id', productIds).eq('business_id', business_id);
  }

  // Log to catalog_sync_logs
  const logStatus = result.failed === 0 ? 'success' : result.synced === 0 ? 'failed' : 'partial';
  await service.from('catalog_sync_logs').insert({
    business_id,
    catalog_id: catalogId,
    synced_count: result.synced,
    failed_count: result.failed,
    status: logStatus,
    error_message: result.failed > 0 ? `${result.failed} product(s) failed to sync` : null,
  });

  logger.debug('[CATALOG] Sync result:', result);

  return NextResponse.json({
    success: true,
    catalog_id: catalogId,
    synced: result.synced,
    failed: result.failed,
    total: products.length,
  });
}
