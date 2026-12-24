import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import type { BotSession } from '@/lib/bot/bot-types';
import { readBinding, sameBinding, type Binding } from '@/lib/channels/template-sender-binding';
import { businessChatWindowState } from '@/lib/forms/form-send';
import { isPhoneBlockedByShop } from '@/lib/bot/card-pin-guard';
import { customerSuspensionStatus } from '@/lib/customer-suspension';
import { getConfiguredCapabilities } from '@/lib/capabilities/service';
import { getEffectiveCapabilities } from '@/lib/capabilities/policy';
import { getResolvedTierRequirements } from '@/lib/capabilities/tier-requirements';
import { getLegacyDefaultCapabilities, withLegacyPublicCapabilities } from '@/lib/capabilities/legacy-defaults';
import { resolveFeatureTrialEndsAt } from '@/lib/trial-status';
import { generatePickupOtp, hashPickupToken } from '@/lib/promotions/crypto';
import { isAcceptedWhatsAppSend } from '@/lib/channels/single-attempt-send';
import { GateBlockError } from '@/lib/channels/attempt-recording';
import { MetaApiError } from '@/lib/channels/meta-api-error';
import { canRequestPickup, customerPickupEnabled, parsePickupReference } from './pickup-intent';

const PHONE = /^[1-9][0-9]{6,14}$/;
const TRUSTED = new Set(['pre_resolved', 'dedicated_number']);
const GUIDANCE = 'Open the sponsoring business on WhatsApp first, then type PICKUP followed by your exact claim reference.';
const UNAVAILABLE = 'Pickup code is currently unavailable. Please check your claim reference or contact the sponsoring business.';

/** Built only by the original signature-verified text webhook; not persisted or passed to redispatches. */
export interface PickupInbound {
  messageId: string;
  providerTimestamp: string;
  claimToken: string;
  text: string;
  phone: string;
  channelId: string;
  phoneNumberId: string;
  wabaId: string;
}
export interface PickupContext {
  inbound: PickupInbound;
  session: BotSession;
  bindingVersion: number | null;
  guardSender: (sender: MessageSender) => MessageSender;
}
interface Winner {
  id: string;
  business_id: string;
  campaign_id: string;
  claim_reference: string;
  phone_e164: string;
  outcome: string;
  prize_id: string | null;
  promo_code_id: string;
  fulfillment_status: string;
  verification_mode: string;
  verification_status: string;
}
const WINNER_FIELDS = 'id,business_id,campaign_id,claim_reference,phone_e164,outcome,prize_id,promo_code_id,fulfillment_status,verification_mode,verification_status';
const hasPendingStop = (data: Record<string,unknown> | null | undefined): boolean => !!data
  && ('_pending_stop' in data || '_pending_stop_choice' in data);

async function readWinner(db: SupabaseClient, businessId: string, reference: string, phone: string): Promise<Winner | null> {
  const { data, error } = await db.from('promo_redemptions').select(WINNER_FIELDS)
    .eq('business_id', businessId).eq('claim_reference', reference).eq('outcome','winner')
    .in('phone_e164',[phone,`+${phone}`]).maybeSingle();
  return !error && data && canRequestPickup(data) ? data as Winner : null;
}

async function currentSender(db: SupabaseClient, context: PickupContext, businessId: string): Promise<Binding | null> {
  const { inbound, session, bindingVersion } = context;
  if (session.business_id !== businessId || session.whatsapp_number !== inbound.phone || !session.is_active
    || !TRUSTED.has(String(session.session_data?.biz_resolution)) || session.session_data?._inbound_channel_id !== inbound.channelId) return null;
  const binding = await readBinding(db, businessId);
  if (!binding || binding.channel.id !== inbound.channelId || binding.channel.phone_number_id !== inbound.phoneNumberId
    || binding.channel.waba_id !== inbound.wabaId || !binding.resolved.cloud?.matchesCredentials({
      accessToken: binding.credential, phoneNumberId: inbound.phoneNumberId, wabaId: inbound.wabaId,
    })) return null;
  const shared = binding.channel.channel_type === 'shared';
  if (shared ? bindingVersion === null || bindingVersion <= 0 || binding.business.wa_method !== 'shared'
      || binding.business.assigned_channel_id !== inbound.channelId
      : bindingVersion !== null || binding.channel.business_id !== businessId
        || (binding.business.assigned_channel_id || binding.business.whatsapp_channel_id) !== inbound.channelId)
    return null;
  const scope = shared ? await db.rpc('get_shared_conversation',{p_phone:inbound.phone,p_channel_id:inbound.channelId})
    : await db.rpc('get_bot_context',{p_phone:inbound.phone,p_business_id:businessId});
  const row = scope.data?.session as BotSession | null;
  if (scope.error || !row || row.id !== session.id || row.version !== session.version || row.business_id !== businessId
    || row.whatsapp_number !== inbound.phone || !row.is_active || !(Date.parse(row.expires_at || '') > Date.now())
    || row.session_data?._inbound_channel_id !== inbound.channelId || !TRUSTED.has(String(row.session_data?.biz_resolution))
    || hasPendingStop(row.session_data)
    || (shared && (scope.data?.business_id !== businessId || Number(scope.data?.version) !== bindingVersion))) return null;

  const [shop, configured, overrides, optedOut, suspended, event, receipt, tenantless] = await Promise.all([
    db.from('businesses').select('id,status,messaging_suspended,metadata,category,subscription_tier,country_code').eq('id',businessId).maybeSingle(),
    getConfiguredCapabilities(db,businessId),
    db.from('capability_overrides').select('capability').eq('business_id',businessId),
    db.from('messaging_opt_outs').select('id',{count:'exact',head:true}).in('phone',[inbound.phone,`+${inbound.phone}`])
      .or(`business_id.eq.${businessId},business_id.is.null`).eq('channel','whatsapp').is('resubscribed_at',null),
    customerSuspensionStatus(db,inbound.phone),
    db.from('processed_webhook_events').select('gateway,event_type,status,attempts,claim_token,last_attempted_at')
      .eq('event_id',`meta-${inbound.messageId}`).maybeSingle(),
    db.from('whatsapp_inbound_receipts').select('sender_phone,provider_timestamp').eq('channel_id',inbound.channelId).eq('message_id',inbound.messageId).maybeSingle(),
    db.from('bot_sessions').select('session_data').eq('whatsapp_number',inbound.phone).is('business_id',null)
      .eq('is_active',true).gt('expires_at',new Date().toISOString()).eq('session_data->>_inbound_channel_id',inbound.channelId).limit(2),
  ]);
  const eventTime = Date.parse(event.data?.last_attempted_at || '');
  if (shop.error || !shop.data || shop.data.status !== 'active' || shop.data.messaging_suspended !== false
    || !configured.ok || overrides.error || optedOut.error || optedOut.count !== 0 || suspended !== 'clear'
    // M493's normal merchant getter deliberately excludes pending STOP choices.
    // Confidential replies must still respect the active tenantless stop state.
    || tenantless.error || !Array.isArray(tenantless.data) || tenantless.data.length>1
    || tenantless.data.some(row=>hasPendingStop(row.session_data))
    || event.error || event.data?.gateway !== 'meta_cloud' || event.data.event_type !== 'text' || event.data.status !== 'processing'
    || event.data.attempts !== 1 || event.data.claim_token !== inbound.claimToken || !Number.isFinite(eventTime)
    || eventTime > Date.now() || eventTime <= Date.now() - 90_000
    || receipt.error || receipt.data?.sender_phone !== inbound.phone
    || Date.parse(receipt.data?.provider_timestamp || '') !== Date.parse(inbound.providerTimestamp)) return null;
  if (await isPhoneBlockedByShop(db,inbound.phone,shop.data)) return null;
  const trial = await resolveFeatureTrialEndsAt(db,businessId,true);
  // S10: per-country tier map (inert until an Owner save sets plan_features; else the built-in constant).
  const tierRequirements = await getResolvedTierRequirements(shop.data.country_code, { useServiceClient: true });
  const policy = getEffectiveCapabilities({configuredCapabilities:withLegacyPublicCapabilities(configured.rows,getLegacyDefaultCapabilities(shop.data.category)),
    overrides:(overrides.data || []).map(item=>item.capability),tier:shop.data.subscription_tier,trialEndsAt:trial,tierRequirements});
  if (!policy.effective.includes('promo_verification')
    || await businessChatWindowState(db,businessId,binding.channel,inbound.phone) !== 'open') return null;
  // The capability/window reads may await network. Pin the exact live sender
  // once more before returning authorization to the caller.
  const finalBinding = await readBinding(db,businessId);
  return finalBinding && sameBinding(binding,finalBinding) && eventTime+90_000>Date.now() ? binding : null;
}

/** Explicit current-chat request; the code is generated once and goes only to the exact guarded sender. */
export async function handleCustomerPickup(
  db: SupabaseClient, from: string, text: string, businessId: string, context: PickupContext | undefined,
  reply: (to:string, text:string)=>Promise<void>,
): Promise<void> {
  if (!customerPickupEnabled()) { await reply(from,UNAVAILABLE); return; }
  const reference = parsePickupReference(text);
  if (!reference) { await reply(from,GUIDANCE); return; }
  if (!context || !PHONE.test(from) || context.inbound.phone !== from || parsePickupReference(context.inbound.text) !== reference) {
    await reply(from,GUIDANCE); return;
  }
  const { inbound, session, bindingVersion } = context;
  try {
    const binding = await currentSender(db,context,businessId);
    if (!binding) return;
    const winner = await readWinner(db,businessId,reference,from);
    if (!winner) { await reply(from,UNAVAILABLE); return; }
    const campaign = await db.from('promo_campaigns').select('id').eq('business_id',businessId).eq('id',winner.campaign_id).maybeSingle();
    if (campaign.error || !campaign.data) return;
    const code = !winner.prize_id ? await db.from('promo_campaign_codes').select('prize_id').eq('id',winner.promo_code_id)
      .eq('business_id',businessId).eq('campaign_id',winner.campaign_id).maybeSingle() : null;
    if (code?.error) return;
    const prizeId = winner.prize_id || code?.data?.prize_id;
    const prize = prizeId ? await db.from('promo_prizes').select('name').eq('id',prizeId).eq('campaign_id',winner.campaign_id).maybeSingle() : null;
    if (prize?.error || !prize?.data?.name || !binding.business.name) return;
    // Never send the OTP to a translator, generic transcript, storage or log.
    const otp = generatePickupOtp();
    const hmac = hashPickupToken(businessId,winner.id,winner.phone_e164,otp);
    const current = await currentSender(db,context,businessId);
    if (!current || !sameBinding(binding,current)) return;
    const issue = await db.rpc('issue_customer_promo_pickup',{
      p_business_id:businessId,p_redemption_id:winner.id,p_campaign_id:winner.campaign_id,p_claim_reference:reference,
      p_stored_phone:winner.phone_e164,p_sender_phone:from,p_session_id:session.id,p_session_version:session.version,
      p_channel_id:inbound.channelId,p_phone_number_id:inbound.phoneNumberId,p_waba_id:inbound.wabaId,
      p_command:inbound.text.trim().toUpperCase(),p_message_id:inbound.messageId,p_provider_timestamp:inbound.providerTimestamp,
      p_claim_token:inbound.claimToken,p_binding_version:bindingVersion,p_token_hmac:hmac,
    });
    if (issue.error || issue.data?.success !== true || typeof issue.data?.verification_id !== 'string') return;
    const verificationId = issue.data.verification_id as string;
    let attemptId: string | null = null;
    const finalize = async(outcome:'sent'|'failed',wamid:string|null) => {
      await db.rpc('finalize_customer_promo_pickup',{
        p_business_id:businessId,p_redemption_id:winner.id,p_campaign_id:winner.campaign_id,p_claim_reference:reference,
        p_stored_phone:winner.phone_e164,p_sender_phone:from,p_verification_id:verificationId,p_token_hmac:hmac,
        p_channel_id:inbound.channelId,p_phone_number_id:inbound.phoneNumberId,p_waba_id:inbound.wabaId,p_message_id:inbound.messageId,
        p_attempt_id:attemptId,p_wamid:wamid,p_outcome:outcome,
      });
    };
    const readVerification = () => db.from('promo_pickup_verifications').select('id,expires_at')
      .eq('id',verificationId).eq('business_id',businessId).eq('redemption_id',winner.id)
      .eq('phone_e164',winner.phone_e164).eq('token_hmac',hmac).eq('delivery_status','pending')
      .is('used_at',null).is('invalidated_at',null).maybeSingle();
    const currentProof = async(id:string) => {
      const [latest, redemption, verification, marker, admitted] = await Promise.all([
        currentSender(db,context,businessId), readWinner(db,businessId,reference,from),
        readVerification(),
        db.from('whatsapp_inbound_receipts').select('promo_pickup_verification_id,promo_pickup_claimed_at')
          .eq('channel_id',inbound.channelId).eq('message_id',inbound.messageId).eq('sender_phone',from).maybeSingle(),
        db.from('message_send_attempts').select('id').eq('id',id).eq('business_id',businessId).eq('attempt_scope','business')
          .eq('channel_id',inbound.channelId).eq('phone_number_id',inbound.phoneNumberId).eq('recipient_phone',from)
          .eq('transaction_ref',`promo_pickup:${verificationId}`).eq('message_category','service').eq('status','sending')
          .is('template_name',null).maybeSingle(),
      ]);
      if (!latest || !sameBinding(binding,latest) || !redemption || redemption.id!==winner.id
        || redemption.campaign_id!==winner.campaign_id || redemption.phone_e164!==winner.phone_e164
        || redemption.prize_id!==winner.prize_id || redemption.promo_code_id!==winner.promo_code_id
        || verification.error || verification.data?.id!==verificationId || marker.error || !marker.data?.promo_pickup_claimed_at
        || marker.data.promo_pickup_verification_id!==verificationId || admitted.error || admitted.data?.id!==id) return null;
      const expiry=Date.parse(verification.data.expires_at);
      return Number.isFinite(expiry) && expiry>Date.now() ? {binding:latest,expiry} : null;
    };
    const sender = context.guardSender(binding.resolved.sender);
    sender.bindBusiness?.(businessId);
    const currentEmissionAllowed = async(id?:string):Promise<boolean> => {
      if (!id) return false;
      attemptId=id;
      if (!customerPickupEnabled()) return false;
      const first=await currentProof(id);
      if (!first || await businessChatWindowState(db,businessId,first.binding.channel,from)!=='open') return false;
      // Verify after the asynchronous window read, then repeat the full current
      // recipient/attempt/transport proof so a move while that read waits cannot
      // authorize the original sender. No provider work happens between proof
      // and the sender's final deadline check.
      const late=await readVerification();
      if (late.error || late.data?.id!==verificationId || !(Date.parse(late.data.expires_at)>Date.now())) return false;
      const final=await currentProof(id);
      return !!final && final.expiry>Date.now() && customerPickupEnabled()
        && sender.matchesTransport?.(inbound.channelId,businessId,{
          accessToken:final.binding.credential,phoneNumberId:inbound.phoneNumberId,wabaId:inbound.wabaId,
        })===true;
    };
    // Static local copy only. Code interpolation is the final confidential step.
    const message = `${binding.business.name} — ${prize.data.name}\nYour pickup code: ${otp}\nValid for 10 minutes. Present this code only to the sponsoring business staff when collecting your claimed prize.`;
    try {
      const result = await sender.sendText({to:from,text:message,noRetry:true,messageCategory:'service',
        transactionRef:`promo_pickup:${verificationId}`,currentEmissionAllowed});
      if (isAcceptedWhatsAppSend(result) && attemptId) await finalize('sent',result.messageId!);
    } catch (error) {
      if (error instanceof GateBlockError || (error instanceof MetaApiError && error.httpStatus>=400 && error.httpStatus<500)) await finalize('failed',null);
      // Unknown outcome remains pending. No additional reply or automatic retry.
    }
  } catch {
    // Never log the claim token, pickup code, generated HMAC or raw provider error.
    // An already issued request remains pending unless definite evidence is saved.
  }
}
