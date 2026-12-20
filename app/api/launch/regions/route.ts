import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { LEGACY_SHARED_ROUTING_PRIORITY, preferredSharedChannel, SHARED_ROUTING_COLUMNS, type SharedRoutingCandidate } from '@/lib/channels/shared-routing-priority';
import { isStagingWhatsAppRouting, loadStagingDesignatedChannel } from '@/lib/channels/staging-whatsapp-routing';

/**
 * GET /api/launch/regions
 *
 * Public endpoint — returns active shared Waaiio WhatsApp numbers
 * grouped by country. Used by the launch countdown page to show
 * the correct regional number without hard-coding.
 *
 * Reuses whatsapp_channels (shared, active) joined with countries
 * for display names and flags.
 */
export async function GET() {
  try {
    const supabase = createServiceClient();

    const staging = isStagingWhatsAppRouting();
    const [{ data: channels }, { data: countries }] = await Promise.all([
      // Staging: only the designated shared number (its own country, US).
      staging
        ? loadStagingDesignatedChannel(supabase).then(row => ({ data: row ? [row] : [] }))
        : supabase
          .from('whatsapp_channels')
          .select(SHARED_ROUTING_COLUMNS)
          .eq('channel_type', 'shared')
          .eq('is_active', true)
          .order('country_code'),
      supabase
        .from('countries')
        .select('code, name, flag')
        .eq('is_active', true)
        .order('name'),
    ]);

    if (!channels || channels.length === 0) {
      return NextResponse.json({ regions: [] });
    }

    const countryMap = new Map((countries || []).map(c => [c.code, c]));

    // Group by country, pick one number per country (first active shared)
    const seen = new Map<string, { phone: string; code: string; name: string; flag: string }>();
    const preferredNg = staging ? null : preferredSharedChannel(channels as unknown as SharedRoutingCandidate[], 'NG');
    for (const ch of channels) {
      if (!staging) {
        if (ch.country_code === 'NG' && ch.id !== preferredNg?.id) continue;
        if (ch.country_code !== 'NG' && (ch as SharedRoutingCandidate).shared_routing_priority !== LEGACY_SHARED_ROUTING_PRIORITY) continue;
      }
      if (!seen.has(ch.country_code)) {
        const country = countryMap.get(ch.country_code);
        seen.set(ch.country_code, {
          phone: ch.phone_number,
          code: ch.country_code,
          name: country?.name || ch.country_code,
          flag: country?.flag || '',
        });
      }
    }

    return NextResponse.json(
      { regions: Array.from(seen.values()) },
      { headers: { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' } },
    );
  } catch {
    return NextResponse.json({ regions: [] });
  }
}
