import type { SupabaseClient } from '@supabase/supabase-js';
import { getConfiguredCapabilities } from '@/lib/capabilities/service';
import { getLegacyDefaultCapabilities, withLegacyPublicCapabilities } from '@/lib/capabilities/legacy-defaults';
import { getEffectiveCapabilities as resolveEffectiveCaps } from '@/lib/capabilities/policy';
import { getResolvedTierRequirements } from '@/lib/capabilities/tier-requirements';
import { getUserFacingCapabilities } from './handlers/flow-routing';
import { chatAudioType, newObjectName, PRIVATE_UPLOADS_BUCKET, PRIVATE_UPLOADS_MAX_BYTES } from '@/lib/storage/private-uploads';
import { getVoiceNotSupportedMessage } from './ai-tier-guard';
import { normalizeInboundCommand, recognizeNavigationCommand } from './inbound-command-normalization';
import { hasVoiceProviderKey, MAX_VOICE_BYTES, MAX_VOICE_PROVIDER_MS, transcribeAudio, voiceDurationMs } from './transcription';
import { logVoiceDiagnostic } from './voice-diagnostics';

export const VOICE_FAILURE_TEXT = "⚠️ Sorry, I couldn't make out that voice note.\n👉 Please type it instead.";
export const VOICE_SELECTION_TEXT = 'Please use the options shown to complete your selection, then send your voice note again.';
export const VOICE_PROTECTED_TEXT = 'Please type your answer or use the buttons shown.';
export const VOICE_CHAT_PLACEHOLDER = '[Voice message]';
const VOICE_WEBHOOK_BUDGET_MS = 30_000;
const BOT_RESPONSE_RESERVE_MS = 6_000;
const CHAT_STEPS = new Set(['chat_start', 'chat_handoff']);

// Voice may supply ordinary typed fields and commerce intents. Confirmations,
// money, identity, opt-ins and other privileged steps keep authentic input.
const VOICE_ORDINARY_STEPS = new Set([
  'greeting', 'select_capability', 'select_location', 'select_service', 'select_appointment',
  'select_class_session', 'select_staff', 'select_date', 'select_time', 'select_addons', 'select_table',
  'select_quantity', 'select_party_size', 'select_table_package', 'collect_guest_names',
  'special_requests', 'pre_booking_questions', 'collect_venue', 'select_end_date', 'select_delivery', 'book_for_other',
  'collect_other_name', 'collect_name', 'collect_email', 'select_apartment', 'select_checkin',
  'select_checkout', 'select_guests', 'airport_pickup_time', 'airport_pickup_passengers',
  'airport_pickup_flight', 'browse_catalog', 'browse_category_items', 'select_option_axis',
  'select_variant_error', 'select_variant', 'collect_measurements', 'collect_design_notes',
  'collect_deadline', 'select_addon_quantity', 'select_delivery_zone', 'delivery_details', 'collect_pickup_address',
  'collect_dropoff_address', 'collect_package_description', 'collect_address', 'edit_name',
  'edit_address', 'select_category', 'enter_amount', 'select_event', 'select_ticket_type',
]);

function normalizedVoiceCommand(text: string): string {
  return text.trim().toLowerCase().replace(/[.!?]+$/, '').trim();
}

/** The existing typed restart greeting detector, reused by shared voice admission. */
export function isRestartGreeting(text: string): boolean {
  return /^(hello|hi|hey|yo|howdy|hiya|sup|how\s*far|howfar|wetin\s*dey|e\s*kaaro|e\s*kaasan|sannu|kedu|ndewo|maakye)$/i.test(text)
    || /^good\s+(morning|afternoon|evening)$/i.test(text);
}


/** The Owner explicitly permits a clearly recognized spoken opt-out. */
export function spokenStop(text: string): boolean {
  return /^(stop|unsubscribe|opt out)$/.test(normalizeInboundCommand(text));
}

/** Navigation aliases may abandon a pending flow. Keep their typed authority. */
export function voiceNavigationRequiresTypedInput(text: string): boolean {
  if (spokenStop(text)) return false;
  const command = recognizeNavigationCommand(text);
  return command !== null && command !== 'help';
}

/** Deterministic control words and machine payloads are ineligible as voice answers. */
export function voiceRequiresTypedInput(text: string, step: string | null): boolean {
  if (spokenStop(text)) return false;
  if (step && CHAT_STEPS.has(step)) return false;
  if (voiceNavigationRequiresTypedInput(text)) return true;
  if (step && !VOICE_ORDINARY_STEPS.has(step)) return true;
  const command = normalizedVoiceCommand(text);
  if (/^(start|subscribe|opt in|opt-in|cancel|quit|exit|end|reset|restart|start over|start again|back|go back|previous|annuler|arreter|dake|dawó|gyae|recommencer|tun bẹrẹ|done|paid|i['’]?ve paid|i have paid|payment made|confirm|confirm payment|yes|no|skip|accept|decline|approve|reject|save card|remove card|delete card|my account|my cards|saved cards|my bookings|my orders|my transactions|history|get updates|updates)$/i.test(command)) return true;
  if (/^(connect|switch|save|remove|delete|cancel)\s+/i.test(command)) return true;
  if (/\b(?:already paid|i (?:have )?paid|i['’]ve (?:already )?paid|payment (?:is |was )?(?:made|sent|done|completed)|i have (?:already )?paid)\b/i.test(command)) return true;
  // Postback identifiers, links and UUIDs never acquire interactive provenance.
  return /^[a-z][a-z0-9-]*[_:][a-z0-9_.:\/-]+$/i.test(command)
    || /^https?:\/\//i.test(command)
    || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(command);
}

/** The same configured/legacy/override/tier policy used by the ordinary bot. */
export async function voiceChatCapabilities(db: SupabaseClient, businessId: string) {
  const [business, configured, overrides] = await Promise.all([
    db.from('businesses').select('category, subscription_tier, feature_trial_ends_at, country_code').eq('id', businessId).single(),
    getConfiguredCapabilities(db, businessId),
    db.from('capability_overrides').select('capability').eq('business_id', businessId),
  ]);
  if (business.error || !business.data || !configured.ok || overrides.error) return null;
  const rows = withLegacyPublicCapabilities(configured.rows, getLegacyDefaultCapabilities(business.data.category));
  // S10: per-country tier map (inert until plan_features is set; else the built-in constant).
  // The returned set gates voice-provider eligibility and chat-media handling downstream.
  const tierRequirements = await getResolvedTierRequirements((business.data as { country_code?: string | null }).country_code, { useServiceClient: true });
  return getUserFacingCapabilities(resolveEffectiveCaps({
    configuredCapabilities: rows, overrides: (overrides.data ?? []).map(row => row.capability),
    tier: business.data.subscription_tier ?? 'free', trialEndsAt: business.data.feature_trial_ends_at,
    tierRequirements,
  }).effective);
}

export interface DedicatedVoiceDelivery {
  businessId: string;
  channelId: string;
  sessionId: string | null;
  sessionVersion: number | null;
  currentStep: string | null;
  chatOnly: boolean;
  text: string | null;
  guidance: string;
  media: { buffer: Buffer; mimeType: string } | null;
}

export interface SharedVoiceSelection {
  businessId: string;
  sessionId: string;
  sessionVersion: number;
  bindingVersion: number;
}

export interface SharedVoiceDelivery extends DedicatedVoiceDelivery {
  bindingVersion: number;
  sessionId: string;
  sessionVersion: number;
  messageId: string;
  claimToken: string;
}

export type SharedVoicePreparation = SharedVoiceDelivery | 'selection_required' | null;

export function isSharedVoiceDelivery(voice: DedicatedVoiceDelivery): voice is SharedVoiceDelivery {
  return 'bindingVersion' in voice;
}

export async function checkSharedVoiceDispatch(
  db: SupabaseClient,
  voice: Pick<SharedVoiceDelivery, 'messageId' | 'claimToken'>,
  sessionVersion: number,
  beforeDownload = false,
): Promise<boolean> {
  const { data, error } = await db.rpc('check_shared_voice_dispatch', {
    p_message_id: voice.messageId, p_claim_token: voice.claimToken,
    p_session_version: sessionVersion, p_before_download: beforeDownload,
  });
  return !error && data === true;
}

type Reservation = {
  reason: string;
  session_id?: string | null;
  session_version?: string | number | null;
  current_step?: string | null;
};

type BoundedDownload = (maximumBytes: number, remainingMs: number) => Promise<
  { ok: true; buffer: Buffer; mimeType: string } | { ok: false; reason: 'too_large' | 'unavailable' }
>;

interface PrepareArgs {
  db: SupabaseClient;
  businessId: string;
  channelId: string;
  from: string;
  messageId: string;
  claimToken: string;
  requestStart: number;
  download: BoundedDownload;
}

/** Dedicated only. The signed webhook and the existing BotService gates run first. */
export async function prepareDedicatedVoice(args: PrepareArgs): Promise<DedicatedVoiceDelivery | null> {
  const voice = await prepareVoice(args);
  return voice === 'selection_required' ? null : voice;
}

/** Shared media is lazy and always names the already selected session and its exact binding revision. */
export async function prepareSharedVoice(args: Omit<PrepareArgs, 'businessId'>, selection: SharedVoiceSelection): Promise<SharedVoicePreparation> {
  const voice = await prepareVoice({ ...args, businessId: selection.businessId }, selection);
  if (voice === 'selection_required') return voice;
  if (!voice || voice.sessionId !== selection.sessionId || voice.sessionVersion !== selection.sessionVersion) return null;
  return { ...voice, ...selection, messageId: args.messageId, claimToken: args.claimToken };
}

async function prepareVoice(args: PrepareArgs, selection?: SharedVoiceSelection): Promise<DedicatedVoiceDelivery | 'selection_required' | null> {
  const { db, businessId, channelId, messageId, claimToken, from, requestStart } = args;
  const remaining = () => VOICE_WEBHOOK_BUDGET_MS - (Date.now() - requestStart) - BOT_RESPONSE_RESERVE_MS;
  const providerKeyAvailable = hasVoiceProviderKey();
  const providerAvailable = providerKeyAvailable && remaining() > MAX_VOICE_PROVIDER_MS;
  if (!providerAvailable) logVoiceDiagnostic(providerKeyAvailable ? 'budget_exhausted' : 'provider_key_unavailable');
  const { data, error } = await db.rpc(selection ? 'reserve_shared_voice_transcription' : 'reserve_voice_transcription', {
    p_message_id: messageId, p_claim_token: claimToken, p_channel_id: channelId,
    p_business_id: businessId, p_phone: from,
    p_provider_available: providerAvailable,
    ...(selection ? { p_session_id: selection.sessionId, p_session_version: selection.sessionVersion,
      p_binding_version: selection.bindingVersion } : {}),
  });
  const reservation = data as Reservation | null;
  if (!error && selection && reservation?.reason === 'selection_required') {
    logVoiceDiagnostic('selection_required');
    return 'selection_required';
  }
  if (error || !reservation || !['ok', 'free', 'merchant_limit', 'rate_limit', 'budget', 'busy', 'pin', 'unavailable'].includes(reservation.reason)) {
    logVoiceDiagnostic('reservation_invalid');
    return null;
  }
  logVoiceDiagnostic(reservation.reason === 'ok' ? 'reservation_ok' : 'reservation_denied');

  const currentStep = reservation.current_step ?? null;
  const sessionId = reservation.session_id ?? null;
  const sessionVersion = reservation.session_version == null ? null : Number(reservation.session_version);
  if (selection && (selection.sessionId !== sessionId || selection.sessionVersion !== sessionVersion)) {
    logVoiceDiagnostic('selection_stale');
    return null;
  }
  const activeChat = currentStep !== null && CHAT_STEPS.has(currentStep);
  const caps = sessionId === null || activeChat ? await voiceChatCapabilities(db, businessId) : [];
  const chatOnly = sessionId === null && caps?.length === 1 && caps[0] === 'chat';
  const allowsChatMedia = (activeChat && caps?.includes('chat')) || chatOnly;
  const canTryProvider = reservation.reason === 'ok' && caps !== null && (!activeChat || allowsChatMedia)
    && hasVoiceProviderKey() && remaining() > MAX_VOICE_PROVIDER_MS;
  if (reservation.reason === 'ok' && !canTryProvider) {
    const providerUnavailable = !hasVoiceProviderKey();
    logVoiceDiagnostic(providerUnavailable ? 'provider_key_unavailable'
      : remaining() <= MAX_VOICE_PROVIDER_MS ? 'budget_exhausted' : 'provider_ineligible');
  }
  let media: DedicatedVoiceDelivery['media'] = null;
  let transcript: string | null = null;
  let guidance = reservation.reason === 'free' ? getVoiceNotSupportedMessage()
    : reservation.reason === 'merchant_limit' ? 'This business has reached its monthly voice message limit. Please type your message instead.'
      : reservation.reason === 'rate_limit' ? 'You have sent several voice notes. Please type your message or try again shortly.'
        : reservation.reason === 'busy' || reservation.reason === 'budget' ? 'Voice transcription is temporarily unavailable. Please type your message instead.'
          : reservation.reason === 'pin' ? VOICE_PROTECTED_TEXT : VOICE_FAILURE_TEXT;

  if (currentStep === 'collect_style_photo' || currentStep === 'collect_package_photo') guidance = 'Please send a photo or use the available options.';

  // A PIN-sensitive step never downloads or stores the note. An authorized
  // chat can retain the raw attachment even when ASR is ineligible or fails.
  if (reservation.reason !== 'pin' && (canTryProvider || allowsChatMedia) && remaining() > 0) {
    const downloadBudget = canTryProvider ? remaining() - MAX_VOICE_PROVIDER_MS : remaining();
    if (downloadBudget > 0) {
      if (selection && !(await checkSharedVoiceDispatch(db, { messageId, claimToken }, selection.sessionVersion, true))) {
        logVoiceDiagnostic('shared_dispatch_denied');
        return null;
      }
      const downloaded = await args.download(allowsChatMedia ? PRIVATE_UPLOADS_MAX_BYTES : MAX_VOICE_BYTES, downloadBudget);
      if (downloaded.ok) {
        media = downloaded;
        logVoiceDiagnostic('download_ok');
      } else logVoiceDiagnostic(downloaded.reason === 'too_large' ? 'download_too_large' : 'download_unavailable');
    } else logVoiceDiagnostic('budget_exhausted');
    if (canTryProvider && media) {
      if (remaining() <= 0) logVoiceDiagnostic('budget_exhausted');
      else if (voiceDurationMs(media.buffer, media.mimeType) === null) logVoiceDiagnostic('media_invalid');
      else {
        const begun = await db.rpc('begin_voice_transcription', { p_message_id: messageId, p_claim_token: claimToken });
        if (begun.error || begun.data !== true) {
          logVoiceDiagnostic('provider_begin_denied');
          return null;
        }
        logVoiceDiagnostic('provider_begin_ok');
        transcript = await transcribeAudio(media.buffer, media.mimeType, remaining());
        if (transcript && !allowsChatMedia && (voiceRequiresTypedInput(transcript, currentStep)
            || (selection && isRestartGreeting(transcript.trim().replace(/[.!?,]+$/, ''))))) {
          transcript = null;
          logVoiceDiagnostic('protected_input');
          guidance = currentStep === 'collect_style_photo' || currentStep === 'collect_package_photo'
            ? 'Please send a photo or use the available options.' : VOICE_PROTECTED_TEXT;
        }
      }
    }
  } else if (reservation.reason !== 'pin' && (canTryProvider || allowsChatMedia)) logVoiceDiagnostic('budget_exhausted');

  const settled = await db.rpc('settle_voice_transcription', {
    p_message_id: messageId, p_claim_token: claimToken, p_accepted: transcript !== null,
  });
  if (settled.error || (settled.data !== 'accepted' && settled.data !== 'fallback')) {
    logVoiceDiagnostic('settlement_failed');
    return null;
  }
  logVoiceDiagnostic(settled.data === 'accepted' ? 'settlement_accepted' : 'settlement_fallback');
  if (settled.data !== 'accepted') transcript = null;

  // Pure bot audio is held only in memory. A later authorized chat handler can
  // persist it privately if the actual text route enters chat.
  return { businessId, channelId, sessionId, sessionVersion, currentStep, chatOnly: chatOnly && Boolean(transcript || (media && chatAudioType(media.mimeType))), text: transcript, guidance, media };
}

/** Called only by an authorized chat handler after verifying its session. */
export async function storeDedicatedVoiceAudio(db: SupabaseClient, delivery: DedicatedVoiceDelivery): Promise<string | undefined> {
  if (!delivery.media) return undefined;
  const type = chatAudioType(delivery.media.mimeType);
  if (!type) return undefined;
  const path = `${delivery.businessId}/chat-audio/voice-inbound-${newObjectName(type.ext)}`;
  const { error } = await db.storage.from(PRIVATE_UPLOADS_BUCKET).upload(path, delivery.media.buffer, {
    contentType: type.contentType, upsert: false,
  });
  return error ? undefined : path;
}
