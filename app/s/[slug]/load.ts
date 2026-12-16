import { cache } from 'react';
import { createClient } from '@/lib/supabase/server';
import { queryBusinessesPublic } from '@/lib/supabase/safe-view-query';
import type { ShopBusiness } from '@/lib/shop/public-shop';

/** The shop header fields, read only from the safe public business view (same as /b/<slug>). */
export interface PublicShopBusiness extends ShopBusiness {
  logo_url: string | null;
  description: string | null;
  address: string | null;
}

export function siteUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
}

/** One read per request for both metadata and page. Any failure means "no business". */
export const loadShopBusiness = cache(async (slug: string): Promise<PublicShopBusiness | null> => {
  try {
    const supabase = await createClient();
    const { data } = await queryBusinessesPublic(
      supabase,
      'id, name, slug, logo_url, description, address, country_code, bot_code',
      (q) => q.eq('slug', slug).maybeSingle(),
    );
    return (data as PublicShopBusiness | null) ?? null;
  } catch {
    return null;
  }
});
