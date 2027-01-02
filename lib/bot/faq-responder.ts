import type { SupabaseClient } from '@supabase/supabase-js';

interface BusinessProfile {
  name: string;
  address: string;
  phone: string;
  operating_hours: Record<string, { open: string; close: string; closed?: boolean }>;
  metadata: Record<string, unknown>;
}

const BUILT_IN_PATTERNS: { keywords: string[]; field: keyof BusinessProfile | 'hours' }[] = [
  { keywords: ['hour', 'open', 'close', 'time', 'when', 'schedule'], field: 'hours' },
  { keywords: ['where', 'location', 'address', 'direction', 'find you'], field: 'address' },
  { keywords: ['phone', 'call', 'contact', 'reach', 'number'], field: 'phone' },
];

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function formatOperatingHours(hours: Record<string, { open: string; close: string; closed?: boolean }>): string {
  if (!hours || Object.keys(hours).length === 0) return 'Operating hours not set.';

  const lines: string[] = [];
  for (const day of DAY_NAMES) {
    const h = hours[day];
    if (!h || h.closed) {
      lines.push(`${day.charAt(0).toUpperCase() + day.slice(1)}: Closed`);
    } else {
      lines.push(`${day.charAt(0).toUpperCase() + day.slice(1)}: ${h.open} - ${h.close}`);
    }
  }
  return lines.join('\n');
}

/**
 * Live-chat auto-answer from the business's own hours, address and phone (#1723 F10).
 * The merchant's FAQ rows are no longer used here: they are shown on the shop and booking
 * web pages instead (Owner, 2027-01-01). The fixed cancellation and payment lines are gone too.
 * Returns the answer string or null if no kept pattern matches.
 *
 * `supabase` and `businessId` are no longer read; they stay so the live-chat caller is unchanged.
 */
export async function tryFaqResponse(
  _supabase: SupabaseClient,
  _businessId: string,
  business: BusinessProfile,
  message: string,
): Promise<string | null> {
  const lower = message.toLowerCase().trim();

  // Skip very short or very long messages
  if (lower.length < 3 || lower.length > 300) return null;

  // Built-in patterns from the business profile: hours, then address, then phone.
  for (const pattern of BUILT_IN_PATTERNS) {
    const matches = pattern.keywords.some(kw => lower.includes(kw));
    if (!matches) continue;

    switch (pattern.field) {
      case 'hours':
        return `*${business.name} Hours:*\n\n${formatOperatingHours(business.operating_hours)}`;
      case 'address':
        return business.address
          ? `*Our Location:*\n${business.address}`
          : null;
      case 'phone':
        return business.phone
          ? `*Contact us:*\n📞 ${business.phone}`
          : null;
    }
  }

  return null;
}
