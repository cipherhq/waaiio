import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { syncShopCatalog } from '@/lib/channels/catalog-sync';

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

  // The body is shared with the own-number move (#1336 F10): lib/channels/catalog-sync.ts.
  const outcome = await syncShopCatalog(createServiceClient(), biz);
  if (!outcome.ok) return NextResponse.json({ error: outcome.error }, { status: outcome.status });

  return NextResponse.json({
    success: true,
    catalog_id: outcome.catalogId,
    synced: outcome.synced,
    failed: outcome.failed,
    total: outcome.total,
  });
}
