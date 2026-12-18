import type { SupabaseClient } from '@supabase/supabase-js';
import { getFlowCopy, fillFlowCopy } from '@/lib/bot/flows/flow-localization';
import { canonicalSavedCardPhone } from '@/lib/payments/saved-card-compat';
import { getPoweredByInteractiveFooter } from '@/lib/whitelabel';
import { hashGenuinePhone } from './crypto';
import { isUuid } from './service';
import type { VerifyBotReply } from './bot-replies';

export type VerifyReportDraft = { eventId: string; stage: 'place' } | { eventId: string; stage: 'location'; place: string };
export type VerifyReportStatus = 'eligible' | 'already' | 'unavailable';
export type VerifyReportSubmission = 'created' | 'already' | 'unavailable';
export type VerifyReportLocation = { latitude: number; longitude: number };

interface VerifyReportIdentity { businessId: string; from: string; eventId: string }
interface VerifyReportCopy { businessName: string; language?: string; subscriptionTier?: string | null; isWhitelabel?: boolean | null }

function scopedIdentity(input: VerifyReportIdentity) {
  const phone = canonicalSavedCardPhone(input.from);
  if (!phone || !isUuid(input.businessId) || !isUuid(input.eventId)) return null;
  try {
    return { phone, businessId: input.businessId, eventId: input.eventId, phoneKey: hashGenuinePhone(phone) };
  } catch { return null; }
}

export function verifyReportPlace(text: string): string | null {
  const place = text.trim();
  return !place || [...place].length > 200 || /[\p{Cc}\p{Cf}]/u.test(place) ? null : place;
}

export function verifyReportLocation(value: unknown): VerifyReportLocation | null {
  if (!value || typeof value !== 'object') return null;
  const pin = value as Partial<VerifyReportLocation>;
  if (typeof pin.latitude !== 'number' || typeof pin.longitude !== 'number' || !Number.isFinite(pin.latitude) || !Number.isFinite(pin.longitude) || Math.abs(pin.latitude) > 90 || Math.abs(pin.longitude) > 180) return null;
  return { latitude: pin.latitude, longitude: pin.longitude };
}

/** The current bot session must already have been authenticated and matched to
 * the check event. The database verifies the same merchant and phone again and
 * checks the reportability and duplicate constraint without revealing raw data. */
export async function readVerifyReportStatus(service: SupabaseClient, input: VerifyReportIdentity): Promise<VerifyReportStatus> {
  const scoped = scopedIdentity(input);
  if (!scoped) return 'unavailable';
  try {
    const { data, error } = await service.rpc('svc_genuine_report_status_654', {
      p_business_id: scoped.businessId, p_event_id: scoped.eventId, p_phone_key: scoped.phoneKey,
    });
    return error || !['eligible', 'already', 'unavailable'].includes(data) ? 'unavailable' : data as VerifyReportStatus;
  } catch { return 'unavailable'; }
}

export async function submitVerifyReport(service: SupabaseClient, input: VerifyReportIdentity & { place: string; location: VerifyReportLocation | null }): Promise<VerifyReportSubmission> {
  const scoped = scopedIdentity(input);
  const place = verifyReportPlace(input.place);
  const location = input.location === null ? null : verifyReportLocation(input.location);
  if (!scoped || !place || (input.location !== null && !location)) return 'unavailable';
  try {
    const { data, error } = await service.rpc('svc_genuine_submit_report_654', {
      p_business_id: scoped.businessId, p_event_id: scoped.eventId, p_phone_key: scoped.phoneKey,
      p_reporter_phone: scoped.phone, p_shop_text: place, p_location_lat: location?.latitude ?? null, p_location_lng: location?.longitude ?? null,
    });
    return error || !['created', 'already', 'unavailable'].includes(data) ? 'unavailable' : data as VerifyReportSubmission;
  } catch { return 'unavailable'; }
}

export function renderVerifyReportPrompt(kind: 'place' | 'location' | 'thanks' | 'already', eventId: string, context: VerifyReportCopy): VerifyBotReply | null {
  if (!isUuid(eventId)) return null;
  const copy = (key: string) => fillFlowCopy(context.language, `genuine.${key}`, { business: context.businessName });
  const text = kind === 'place' ? `${copy('report_ask_place')}\n${copy('report_contact_notice')}`
    : copy(kind === 'location' ? 'report_ask_location' : kind === 'thanks' ? 'report_thanks' : 'report_already');
  const button = (action: string, id: string) => ({ id, title: getFlowCopy(context.language, `genuine.button_${action}`) });
  const buttons = kind === 'location' ? [button('skip', `verify_report_skip:${eventId}`)]
    : kind === 'thanks' || kind === 'already' ? [button('another', `verify_another:${eventId}`), button('menu', `verify_menu:${eventId}`)] : undefined;
  return { text, buttons, footer: getPoweredByInteractiveFooter(context.subscriptionTier, context.isWhitelabel) };
}
