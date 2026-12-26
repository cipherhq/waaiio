import type { MetadataRoute } from 'next';
import { logger } from '@/lib/logger';

const BASE_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

// ISR: regenerate sitemap every hour (queries DB for dynamic pages)
export const revalidate = 3600;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const staticPages: MetadataRoute.Sitemap = [
    { url: `${BASE_URL}/`, changeFrequency: 'weekly', priority: 1.0, lastModified: new Date() },
    { url: `${BASE_URL}/features`, changeFrequency: 'weekly', priority: 0.9, lastModified: new Date() },
    { url: `${BASE_URL}/delivery`, changeFrequency: 'monthly', priority: 0.8, lastModified: new Date() },
    { url: `${BASE_URL}/pricing`, changeFrequency: 'weekly', priority: 0.9, lastModified: new Date() },
    { url: `${BASE_URL}/directory`, changeFrequency: 'daily', priority: 0.8, lastModified: new Date() },
    { url: `${BASE_URL}/about`, changeFrequency: 'monthly', priority: 0.8, lastModified: new Date() },
    { url: `${BASE_URL}/contact`, changeFrequency: 'monthly', priority: 0.6, lastModified: new Date() },
    { url: `${BASE_URL}/official-numbers`, changeFrequency: 'yearly', priority: 0.4, lastModified: new Date() },
    { url: `${BASE_URL}/faq`, changeFrequency: 'monthly', priority: 0.6, lastModified: new Date() },
    { url: `${BASE_URL}/help`, changeFrequency: 'monthly', priority: 0.5, lastModified: new Date() },
    { url: `${BASE_URL}/terms`, changeFrequency: 'yearly', priority: 0.3, lastModified: new Date() },
    { url: `${BASE_URL}/privacy`, changeFrequency: 'yearly', priority: 0.3, lastModified: new Date() },
    { url: `${BASE_URL}/cookies`, changeFrequency: 'yearly', priority: 0.2, lastModified: new Date() },
    { url: `${BASE_URL}/acceptable-use`, changeFrequency: 'yearly', priority: 0.2, lastModified: new Date() },
    { url: `${BASE_URL}/do-not-sell`, changeFrequency: 'yearly', priority: 0.2, lastModified: new Date() },
    { url: `${BASE_URL}/dpa`, changeFrequency: 'yearly', priority: 0.2, lastModified: new Date() },
    { url: `${BASE_URL}/blog`, changeFrequency: 'weekly', priority: 0.7, lastModified: new Date() },
    { url: `${BASE_URL}/blog/how-to-automate-salon-bookings-whatsapp`, changeFrequency: 'monthly', priority: 0.6, lastModified: new Date() },
    { url: `${BASE_URL}/blog/whatsapp-church-tithes-offerings-automation`, changeFrequency: 'monthly', priority: 0.6, lastModified: new Date() },
    { url: `${BASE_URL}/blog/restaurant-whatsapp-ordering-system`, changeFrequency: 'monthly', priority: 0.6, lastModified: new Date() },
    { url: `${BASE_URL}/dmca`, changeFrequency: 'yearly', priority: 0.2, lastModified: new Date() },
    { url: `${BASE_URL}/refund-policy`, changeFrequency: 'yearly', priority: 0.2, lastModified: new Date() },
    { url: `${BASE_URL}/aml-kyc`, changeFrequency: 'yearly', priority: 0.2, lastModified: new Date() },
  ];

  // Dynamic pages: published events and active businesses with slugs
  let eventPages: MetadataRoute.Sitemap = [];
  let businessPages: MetadataRoute.Sitemap = [];

  try {
    const { createServiceClient } = await import('@/lib/supabase/service');
    const supabase = createServiceClient();

    const [{ data: events, error: eventsError }, { data: businesses, error: businessesError }] = await Promise.all([
      supabase
        .from('events')
        .select('slug, updated_at')
        .eq('status', 'published')
        .not('slug', 'is', null)
        .gte('date', new Date().toISOString().split('T')[0])
        .order('updated_at', { ascending: false })
        .limit(500),
      // Every active shop's booking page, including shops hidden from /directory (Owner 2026-12-08).
      // Never a suspended shop: only status 'active', and not stopped by the messaging hard stop.
      // (businesses has no is_active column; filtering on it failed the query, so no shop was listed.)
      supabase
        .from('businesses')
        .select('slug, updated_at')
        .eq('status', 'active')
        .eq('messaging_suspended', false)
        .not('slug', 'is', null)
        .order('updated_at', { ascending: false })
        .limit(500),
    ]);

    // A failed query used to leave its pages out with no trace. Log it; the static pages still go out.
    if (eventsError) logger.error('[sitemap] events query failed:', eventsError.message);
    if (businessesError) logger.error('[sitemap] businesses query failed:', businessesError.message);

    eventPages = (events || []).map((e) => ({
      url: `${BASE_URL}/e/${encodeURIComponent(e.slug)}`,
      changeFrequency: 'daily' as const,
      priority: 0.7,
      lastModified: e.updated_at ? new Date(e.updated_at) : new Date(),
    }));

    businessPages = (businesses || []).map((b) => ({
      url: `${BASE_URL}/b/${encodeURIComponent(b.slug)}`,
      changeFrequency: 'weekly' as const,
      priority: 0.6,
      lastModified: b.updated_at ? new Date(b.updated_at) : new Date(),
    }));
  } catch (err) {
    // Graceful fallback: the static pages still go out, but the failure is logged.
    logger.error('[sitemap] dynamic pages failed:', err);
  }

  return [...staticPages, ...eventPages, ...businessPages];
}
