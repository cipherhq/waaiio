import { isSelfServiceCapabilityId } from '@/lib/capabilities/types';
import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { searchMarketplace, loadDirectoryHiddenIds } from '@/lib/marketplace/search';

/**
 * GET /api/directory?country=US&category=barber&search=cuts
 *
 * Public API for the business directory.
 * Uses the unified marketplace search engine for filtering & ranking,
 * then enriches results with services, capabilities, events, and WhatsApp info.
 * Respects admin-configured featured/hidden lists from platform_settings.
 */
export async function GET(request: NextRequest) {
  const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'directory'), 60, 60_000);
  if (rateLimit) return rateLimit;
  const { searchParams } = new URL(request.url);
  const country = searchParams.get('country');
  const category = searchParams.get('category');
  const search = searchParams.get('search');

  const supabase = createServiceClient();

  // Load hidden IDs before search — fail closed on DB error
  const hiddenIds = await loadDirectoryHiddenIds(supabase);
  if (hiddenIds === null) {
    return NextResponse.json(
      { error: 'Directory search is temporarily unavailable' },
      { status: 503 },
    );
  }

  // Step 1: Use unified marketplace search for filtering & ranking
  const searchResult = await searchMarketplace(supabase, {
    category: category || undefined,
    query: search || undefined,
    country: country || undefined,
    excludeIds: hiddenIds,
    limit: 50,
  });

  // Distinguish DB/query failure from genuine zero results
  if (!searchResult.ok) {
    return NextResponse.json(
      { error: 'Directory search is temporarily unavailable' },
      { status: 503 },
    );
  }

  const results = searchResult.results;

  if (results.length === 0) {
    // Still return categories/countries for filter dropdowns even when no businesses match
    const [{ data: emptyCategories }, { data: emptyCountries }] = await Promise.all([
      supabase
        .from('category_templates')
        .select('key, label, icon')
        .eq('is_active', true)
        .order('sort_order', { ascending: true }),
      supabase
        .from('countries')
        .select('code, name, flag, is_active')
        .eq('is_active', true)
        .order('name', { ascending: true }),
    ]);
    const response = NextResponse.json({
      businesses: [],
      categories: (emptyCategories || []).map(c => ({ key: c.key, label: c.label, icon: c.icon })),
      countries: (emptyCountries || []).map(c => ({ code: c.code, name: c.name, flag: c.flag })),
    });
    response.headers.set('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=120');
    return response;
  }

  const businessIds = results.map(r => r.businessId);

  // Step 2: Fetch directory settings + enrichment data + categories/countries in parallel
  const [
    { data: settingsData },
    { data: capRows },
    { data: serviceRows },
    { data: categoryTemplates },
    { data: countryRows },
  ] = await Promise.all([
    supabase
      .from('platform_settings')
      .select('key, value')
      .eq('key', 'directory_featured'),
    supabase
      .from('business_capabilities')
      .select('business_id, capability')
      .in('business_id', businessIds)
      .eq('is_enabled', true),
    supabase
      .from('services')
      .select('id, name, price, duration_minutes, business_id')
      .in('business_id', businessIds),
    supabase
      .from('category_templates')
      .select('key, label, icon')
      .eq('is_active', true)
      .order('sort_order', { ascending: true }),
    supabase
      .from('countries')
      .select('code, name, flag, is_active')
      .eq('is_active', true)
      .order('name', { ascending: true }),
  ]);

  // Apply directory visibility settings (featured sorting)
  // Hidden IDs are already excluded pre-search via excludeIds
  const featuredIds = (
    (settingsData || []).find(s => s.key === 'directory_featured')?.value as string[] | undefined
  ) || [];

  // Sort: featured first, then by search rank
  const featured = results.filter(r => featuredIds.includes(r.businessId));
  const rest = results.filter(r => !featuredIds.includes(r.businessId));
  const sorted = [...featured, ...rest];

  // Build capability map
  const capMap = new Map<string, string[]>();
  for (const row of (capRows || [])) {
    if (!isSelfServiceCapabilityId(row.capability)) continue;
    const existing = capMap.get(row.business_id) || [];
    existing.push(row.capability);
    capMap.set(row.business_id, existing);
  }

  // Build service map
  const serviceMap = new Map<string, Array<{ id: string; name: string; price: number; duration_minutes: number }>>();
  for (const row of (serviceRows || [])) {
    const existing = serviceMap.get(row.business_id) || [];
    existing.push({ id: row.id, name: row.name, price: row.price, duration_minutes: row.duration_minutes });
    serviceMap.set(row.business_id, existing);
  }

  // Step 3: Fetch events for ticketing businesses
  const ticketingBizIds = sorted
    .filter(r => (capMap.get(r.businessId) || []).includes('ticketing'))
    .map(r => r.businessId);

  const { data: eventRows } = ticketingBizIds.length > 0
    ? await supabase
        .from('events')
        .select('id, name, slug, date, business_id')
        .in('business_id', ticketingBizIds)
        .eq('status', 'published')
        .gte('date', new Date().toISOString().split('T')[0])
        .order('date', { ascending: true })
    : { data: [] };

  const eventMap = new Map<string, Array<{ id: string; name: string; slug: string; date: string }>>();
  for (const e of (eventRows || [])) {
    const existing = eventMap.get(e.business_id) || [];
    existing.push({ id: e.id, name: e.name, slug: e.slug, date: e.date });
    eventMap.set(e.business_id, existing);
  }

  // Resolve links from persisted assignments, never environment-wide defaults.
  const { data: waRows } = await supabase.from('businesses')
    .select('id, wa_method, assigned_channel_id, whatsapp_channel_id').in('id', businessIds);
  const channelIds = [...new Set((waRows || []).map(r => r.assigned_channel_id || r.whatsapp_channel_id).filter(Boolean))];
  const { data: channels } = channelIds.length
    ? await supabase.from('whatsapp_channels')
      .select('id, business_id, channel_type, phone_number, is_active, connection_status')
      .in('id', channelIds)
    : { data: [] };
  const waPhoneMap = new Map<string, string>();
  const waMethodMap = new Map<string, string>();
  for (const business of waRows || []) {
    const channel = (channels || []).find(c => c.id === (business.assigned_channel_id || business.whatsapp_channel_id));
    if (!channel?.is_active || channel.connection_status !== 'active') continue;
    if (channel.channel_type !== 'shared' && channel.business_id !== business.id) continue;
    if (channel.channel_type !== 'shared' && channel.channel_type !== 'dedicated') continue;
    if (!channel.phone_number) continue;
    waPhoneMap.set(business.id, channel.phone_number);
    waMethodMap.set(business.id, channel.channel_type);
  }

  // Step 5: Compose enriched response
  const businesses = sorted.map(r => ({
    id: r.businessId,
    name: r.name,
    category: r.category,
    country_code: r.countryCode || null,
    city: r.city || '',
    address: r.address || '',
    bot_code: r.botCode || '',
    wa_method: waMethodMap.get(r.businessId) || null,
    slug: r.slug || '',
    wa_phone: waPhoneMap.get(r.businessId) || null,
    services: serviceMap.get(r.businessId) || [],
    capabilities: capMap.get(r.businessId) || [],
    events: eventMap.get(r.businessId) || [],
    is_featured: featuredIds.includes(r.businessId),
    // Marketplace search enrichment
    shortDescription: r.shortDescription,
    isOpenNow: r.isOpenNow,
    priceBand: r.priceBand,
    supportsDelivery: r.supportsDelivery,
    matchReasons: r.matchReasons,
  }));

  const response = NextResponse.json({
    businesses,
    categories: (categoryTemplates || []).map(c => ({ key: c.key, label: c.label, icon: c.icon })),
    countries: (countryRows || []).map(c => ({ code: c.code, name: c.name, flag: c.flag })),
  });
  response.headers.set('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=120');
  return response;
}
