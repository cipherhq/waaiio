/**
 * Q11: rider and customer texts in the person's language for this shop (en, pcm, yo, ig; others English),
 * through the existing certified translation path. English needs no call; any failure keeps the English
 * (fail closed). Refs, codes, names, phones and links are protected so they are never translated.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveProactiveLocalization } from '@/lib/payments/proactive-localization';

export type Translate = (text: string, protect?: string[]) => Promise<string>;

const identity: Translate = async text => text;

async function localizer(db: SupabaseClient, phone: string, businessId: string): Promise<Translate> {
  try {
    const loc = await resolveProactiveLocalization(db, phone, businessId);
    if (!loc.language || loc.language === 'en') return identity;
    return async (text, protect = []) => {
      try { return await loc.translate(text, protect.filter(Boolean)); } catch { return text; }
    };
  } catch { return identity; }
}

export const riderLocalizer = localizer;
export const customerLocalizer = localizer;
