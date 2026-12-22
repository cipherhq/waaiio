/** Current delivery handover facts. Codes stay in the existing secret row and local message formatting. */
import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { readBinding, sameBinding, type Binding } from '@/lib/channels/template-sender-binding';
import { isOwnNumber } from '@/lib/channels/channel-key';
import { matchesTemplateDefinition, readCompleteTemplateInventory } from '@/lib/channels/template-inventory';
import { WAAIIO_TEMPLATES } from '@/lib/channels/provision-templates';
import { isAcceptedWhatsAppSend } from '@/lib/channels/single-attempt-send';
import { MetaApiError } from '@/lib/channels/meta-api-error';
import { GateBlockError } from '@/lib/channels/attempt-recording';
import { verifiedOrderRecipient } from '@/lib/channels/order-status-template';
import { customerMayGetUpdates, windowEnd, windowOpen, WINDOW_MS, WINDOW_MARGIN_MS } from './recipients';
import { customerButton } from './ids';
import { CUSTOMER_WA, DISPATCH_TEMPLATES, riderFirstName } from './whatsapp-copy';
import { customerDispatchClaim } from './on-way-dispatch';
import { recordSend, type OutboxRow, type RenderContext, type RowOutcome } from './outbox';
import type { JobView } from './job-view';
import type { Translate } from './localize';
import type { MessageSender } from '@/lib/channels/message-sender';
import { logger } from '@/lib/logger';

const PURPOSE = 'delivery_update' as const;
const CODE_PLACEHOLDER = 'WAAIIO_HANDOVER_CODE';
const statusTemplate = {
  name: 'delivery_status_track_v1', language: 'en_US', category: 'UTILITY', components: [
    { type: 'BODY', text: 'Order {{1}} from {{2}} is out for delivery. Your assigned rider is {{3}}. Tap Track for your order status and handover instructions.' },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Track' }] },
  ],
} as const;
const legacyTemplate = WAAIIO_TEMPLATES.find(template => template.name === DISPATCH_TEMPLATES.onTheWay);
const LIVE_HANDOVER = ['picked_up', 'awaiting_code'];
type Mode = 'service' | 'utility';

interface HandoverFacts {
  scope: Record<string, string | number | null>;
  binding: Binding;
  code: string;
  token: string;
  noThanks: boolean;
  order: { id: string; business_id: string; user_id: string | null; channel: string | null; reference_code: string };
}
const normalizePhone = (value: unknown) => typeof value === 'string' ? value.replace(/\D/g, '') : '';

async function currentBinding(db: SupabaseClient, businessId: string): Promise<Binding | null> {
  const binding = await readBinding(db, businessId);
  if (!binding?.resolved.cloud || !binding.resolved.cloud.matchesCredentials({ accessToken: binding.credential,
    phoneNumberId: binding.channel.phone_number_id!, wabaId: binding.channel.waba_id! })) return null;
  return binding;
}

async function readHandover(db: SupabaseClient, business: string, job: string, order: string, phone: string, mode: Mode): Promise<HandoverFacts | null> {
  try {
    const [binding, jobRes, orderRes, secretRes, shopRes] = await Promise.all([
      currentBinding(db, business),
      db.from('delivery_jobs').select('id,business_id,order_id,source,status,version,rider_id,rider_staff_id,rider_phone,rider_name,customer_no_thanks_at')
        .eq('id', job).eq('business_id', business).eq('order_id', order).maybeSingle(),
      db.from('orders').select('id,business_id,status,delivery_phone,user_id,channel,reference_code').eq('id', order).eq('business_id', business).maybeSingle(),
      db.from('delivery_job_secrets').select('delivery_code,code_attempts,code_locked_at,awaiting_code_until,customer_token,updated_at').eq('job_id', job).maybeSingle(),
      db.from('businesses').select('status,messaging_suspended').eq('id',business).maybeSingle(),
    ]);
    const j = jobRes.data, o = orderRes.data, s = secretRes.data;
    if (!binding || jobRes.error || orderRes.error || secretRes.error || shopRes.error || shopRes.data?.status !== 'active'
      || shopRes.data.messaging_suspended !== false || !j || !o || !s
      || j.id !== job || j.business_id !== business || j.order_id !== order || !LIVE_HANDOVER.includes(j.status)
      || o.status !== 'shipped' || normalizePhone(o.delivery_phone) !== phone || !/^[1-9][0-9]{6,14}$/.test(phone)
      || !/^[0-9]{4}$/.test(s.delivery_code ?? '') || s.code_attempts >= 5 || s.code_locked_at || !s.customer_token
      || (j.status === 'awaiting_code' && !(Date.parse(s.awaiting_code_until ?? '') > Date.now()))) return null;
    let assignment: string | null = null, assignVersion: number | null = null;
    let courierId: string | null = null, courierCompany: string | null = null;
    if (j.source === 'pool_order') {
      const pool = await db.from('waaiio_delivery_jobs').select('assignment,assign_version').eq('job_id', job).eq('order_id', order).eq('business_id', business).maybeSingle();
      if (pool.error || !pool.data || pool.data.assign_version == null) return null;
      assignment = pool.data.assignment; assignVersion = pool.data.assign_version;
      if (assignment === 'courier') {
        const event = await db.from('waaiio_delivery_job_events').select('details').eq('job_id', job).eq('order_id', order)
          .eq('business_id', business).eq('kind', 'courier_booked').order('id', { ascending: false }).limit(1).maybeSingle();
        if (event.error || !event.data?.details?.courier_id) return null;
        const courier = await db.from('waaiio_delivery_couriers').select('id,company').eq('job_id', job).eq('id', event.data.details.courier_id).maybeSingle();
        if (courier.error || !courier.data || courier.data.company !== j.rider_name) return null;
        courierId = courier.data.id; courierCompany = courier.data.company;
      } else if (assignment !== 'rider' || !j.rider_id || !j.rider_phone) return null;
    } else if (j.source !== 'shop_order' || !j.rider_id || !j.rider_staff_id || !j.rider_phone) return null;
    const c = binding.channel;
    const own = isOwnNumber(c);
    if (own && !c.meta_access_token) return null;
    const scope = {
      source: j.source, jobVersion: j.version, riderId: j.rider_id, staffId: j.rider_staff_id,
      riderPhone: j.rider_phone, riderName: j.rider_name, assignment, assignVersion, courierId, courierCompany,
      channel: c.id, account: c.waba_id, providerPhone: c.phone_number_id, connectionMethod: c.connection_method ?? null,
      credentialSource: own ? 'merchant' : 'platform',
      credentialFingerprint: own ? createHash('sha256').update(c.meta_access_token!).digest('hex') : null,
      credentialExpiry: c.meta_token_expires_at ?? null, secretUpdatedAt: s.updated_at, mode, recipient: phone,
    };
    return { scope, binding, code: s.delivery_code, token: s.customer_token, noThanks: !!j.customer_no_thanks_at, order: o };
  } catch { return null; }
}

function sameFacts(a: HandoverFacts, b: HandoverFacts): boolean {
  return JSON.stringify(a.scope) === JSON.stringify(b.scope) && a.code === b.code && a.token === b.token && a.noThanks === b.noThanks
    && a.order.reference_code === b.order.reference_code && a.order.user_id === b.order.user_id && a.order.channel === b.order.channel
    && sameBinding(a.binding, b.binding);
}

async function approvedTemplate(facts: HandoverFacts): Promise<string | null> {
  try {
    const templates = await readCompleteTemplateInventory(facts.binding.resolved.cloud!, AbortSignal.timeout(8000));
    const approved = templates.filter(template => template.status === 'APPROVED' && template.category === 'UTILITY');
    if (approved.some(template => matchesTemplateDefinition(template, statusTemplate))) return statusTemplate.name;
    return legacyTemplate && approved.some(template => matchesTemplateDefinition(template, legacyTemplate)) ? legacyTemplate.name : null;
  } catch { return null; }
}

async function localizedCode(t: Translate, english: string, protect: string[], code: string): Promise<string> {
  const translated = await t(english, [...protect, CODE_PLACEHOLDER]);
  const safe = translated.split(CODE_PLACEHOLDER).length === 2 ? translated : english;
  return safe.replace(CODE_PLACEHOLDER, code);
}

/** Exact current job, claim lease, sender and actual admitted message attempt fence this one notice. */
export async function sendOnTheWayNotice(db: SupabaseClient, row: OutboxRow, ctx: RenderContext, view: JobView, t: Translate): Promise<RowOutcome> {
  const claim = customerDispatchClaim(row);
  const phone = view.order.customerPhone;
  if (!claim || !phone || !ctx.customer_token || !ctx.delivery_code) return { done: true, note: 'dispatch_scope_unverified' };
  if (row.attempts > 1 && !row.last_error?.startsWith('pre_fence:')) return { done: true, note: 'dispatch_unproven_prior_attempt' };
  const initial = await currentBinding(db, claim.business);
  if (!initial) return { done: false, error: 'no_channel' };
  const end = await windowEnd(db, initial.channel.id, phone);
  if (end === 'unknown') return { done: false, error: 'window_unknown' };
  const mode: Mode = windowOpen(end) && !view.job.customerNoThanksAt ? 'service' : 'utility';
  const facts = await readHandover(db, claim.business, claim.job, claim.order, phone, mode);
  if (!facts || facts.token !== ctx.customer_token || facts.code !== ctx.delivery_code || facts.scope.jobVersion !== ctx.job_version
    || !sameBinding(initial, facts.binding) || facts.noThanks !== !!view.job.customerNoThanksAt) return { done: true, note: 'dispatch_scope_changed' };
  const selected = mode === 'utility' ? await approvedTemplate(facts) : null;
  if (mode === 'utility' && !selected) return { done: true, note: 'approved_delivery_template_unavailable' };
  const sender = facts.binding.resolved.sender;
  const rider = riderFirstName(facts.scope.riderName as string | null);
  const reference = facts.order.reference_code;
  const shop = facts.binding.business.name;
  const body = mode === 'service' ? await localizedCode(t, CUSTOMER_WA.onTheWay(reference, shop, rider, CODE_PLACEHOLDER), [reference, shop, rider], facts.code) : null;
  const buttons = mode === 'service' ? await Promise.all([
    { id: customerButton(facts.token, 'track'), title: CUSTOMER_WA.buttons.track },
    { id: customerButton(facts.token, 'all_good'), title: CUSTOMER_WA.buttons.allGood },
  ].map(async button => ({ ...button, title: await t(button.title) }))) : [];
  let attempt: string | undefined;
  let fencedAt: string | undefined;
  const currentEmissionAllowed = async (attemptId?: string) => {
    if (!attemptId || !await customerMayGetUpdates(db, claim.business, phone)) return false;
    if (selected && await approvedTemplate(facts) !== selected) return false;
    const window = await windowEnd(db, facts.binding.channel.id, phone);
    if (window === 'unknown' || (windowOpen(window) && !facts.noThanks ? 'service' : 'utility') !== mode) return false;
    const fresh = await readHandover(db, claim.business, claim.job, claim.order, phone, mode);
    if (!fresh || !sameFacts(facts, fresh) || sender.matchesTransport?.(fresh.binding.channel.id, claim.business, {
      accessToken: fresh.binding.credential, phoneNumberId: fresh.binding.channel.phone_number_id!, wabaId: fresh.binding.channel.waba_id!,
    }) !== true) return false;
    if (!await customerMayGetUpdates(db, claim.business, phone)
      || !await noCurrentStopChoice(db,claim.business,facts.binding.channel.id,phone)) return false;
    attempt = attemptId;
    const { data, error } = await db.rpc('svc_dispatch_customer_on_way_begin', { p_claim: claim, p_scope: facts.scope, p_attempt: attemptId });
    if (error || data?.id !== claim.id || data?.attempt !== attemptId || typeof data?.fencedAt !== 'string'
      || Date.parse(data.lease) !== Date.parse(claim.lease) || !/^[0-9a-f]{64}$/.test(data.scopeSha256 ?? '')) return false;
    fencedAt = data.fencedAt;
    // The lock can have waited. Re-read all volatile authority after the one-way fence.
    const [finalWindow,finalFacts,allowed,stopClear] = await Promise.all([
      windowEnd(db,facts.binding.channel.id,phone),readHandover(db,claim.business,claim.job,claim.order,phone,mode),
      customerMayGetUpdates(db,claim.business,phone),noCurrentStopChoice(db,claim.business,facts.binding.channel.id,phone),
    ]);
    return allowed && stopClear && finalWindow !== 'unknown' && (windowOpen(finalWindow) && !facts.noThanks ? 'service' : 'utility') === mode
      && !!finalFacts && sameFacts(facts,finalFacts)
      && sender.matchesTransport?.(finalFacts.binding.channel.id,claim.business,{accessToken:finalFacts.binding.credential,
        phoneNumberId:finalFacts.binding.channel.phone_number_id!,wabaId:finalFacts.binding.channel.waba_id!}) === true
      && Date.parse(claim.lease) > Date.now() && (mode !== 'service' || windowOpen(finalWindow));
  };
  const finish = async (outcome: string, wamid: string | null) => {
    if (!attempt || !fencedAt) return;
    const { data, error } = await db.rpc('svc_dispatch_customer_on_way_finish', { p_claim: claim, p_scope: facts.scope,
      p_attempt: attempt, p_fenced_at: fencedAt, p_outcome: outcome, p_wamid: wamid });
    if (error || data !== true) logger.warn('[RIDER-DISPATCH] Customer notice outcome not verified');
  };
  const options = { to: phone, noRetry: true, billingPurpose: PURPOSE, currentEmissionAllowed,
    transactionRef: `delivery-on-way:${row.id}:${row.attempts}`, messageCategory: mode };
  try {
    const result = body ? await sender.sendButtons({ ...options, body, buttons })
      : await sender.sendTemplate?.({ ...options, templateName: selected!, languageCode: 'en_US',
        templateParams: selected === statusTemplate.name ? [reference, shop, rider] : [reference, shop, rider, facts.code],
        quickReplyPayloads: [customerButton(facts.token, 'track')] });
    if (!fencedAt) return { done: false, error: 'dispatch_fence_unconfirmed' };
    if (isAcceptedWhatsAppSend(result)) {
      const id = result!.messageId!;
      await recordSend(db, { kind: row.kind, jobId: claim.job, offerId: null, recipient: phone, messageId: id, failed: false });
      const referenceResult = await db.from('delivery_message_refs').select('meta_message_id').eq('meta_message_id', id)
        .eq('business_id', claim.business).eq('job_id', claim.job).eq('recipient_phone', phone).eq('kind', row.kind).maybeSingle();
      await finish(!referenceResult.error && referenceResult.data ? 'accepted' : 'accepted_reference_unavailable', id);
    }
    return { done: true, fenced: true };
  } catch (error) {
    if (!fencedAt) return { done: false, error: 'dispatch_not_proven' };
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) await finish('provider_not_accepted', null);
    else if (error instanceof GateBlockError) await finish('known_no_emission', null);
    return { done: true, fenced: true };
  }
}

interface TrackTap { from: string; channelId: string; tappedMessageId: string | null; token: string; inboundMessageId?: string }

/** Positive original acceptance and the authentic current tap grant only this exact buyer's live code. */
async function noCurrentStopChoice(db: SupabaseClient, business: string, channel: string, phone: string): Promise<boolean> {
  const { data, error } = await db.from('bot_sessions').select('session_data')
    .eq('whatsapp_number',phone).eq('is_active',true).gt('expires_at',new Date().toISOString())
    .or(`business_id.eq.${business},business_id.is.null`).eq('session_data->>_inbound_channel_id',channel).limit(3);
  return !error && Array.isArray(data) && data.length <= 2 && !data.some(row => row.session_data
    && ('_pending_stop' in row.session_data || '_pending_stop_choice' in row.session_data));
}

async function trackAuthorized(db: SupabaseClient, view: JobView, tap: TrackTap): Promise<HandoverFacts | null> {
  if (!tap.tappedMessageId || !tap.inboundMessageId) return null;
  const { job } = view;
  const facts = await readHandover(db, job.businessId, job.id, job.orderId, tap.from, 'service');
  if (!facts || facts.token !== tap.token || facts.binding.channel.id !== tap.channelId
    || !await customerMayGetUpdates(db, job.businessId, tap.from) || !await noCurrentStopChoice(db,job.businessId,tap.channelId,tap.from)
    || !await verifiedOrderRecipient(db, facts.order, tap.from)) return null;
  const [ref, original, receipt] = await Promise.all([
    db.from('delivery_message_refs').select('kind').eq('meta_message_id', tap.tappedMessageId).eq('business_id', job.businessId)
      .eq('job_id', job.id).eq('recipient_phone', tap.from).maybeSingle(),
    db.from('message_send_attempts').select('id,template_name,message_category,status,meta_accepted_at,phone_number_id,billing_purpose,attempt_scope')
      .eq('meta_message_id', tap.tappedMessageId).eq('business_id', job.businessId).eq('recipient_phone', tap.from).eq('channel_id', tap.channelId).limit(2),
    db.from('whatsapp_inbound_receipts').select('provider_timestamp').eq('channel_id', tap.channelId).eq('sender_phone', tap.from)
      .eq('message_id', tap.inboundMessageId).maybeSingle(),
  ]);
  const a = original.data?.length === 1 ? original.data[0] : null;
  const kind = ref.data?.kind;
  if (ref.error || original.error || receipt.error || !receipt.data || !a || a.status !== 'accepted' || !a.meta_accepted_at
    || a.attempt_scope !== 'business' || a.billing_purpose !== PURPOSE || a.phone_number_id !== facts.binding.channel.phone_number_id
    || !['customer_accepted', 'customer_on_the_way'].includes(kind)
    || !(a.message_category === 'service' && !a.template_name || kind === 'customer_on_the_way' && a.message_category === 'utility'
      && [statusTemplate.name, DISPATCH_TEMPLATES.onTheWay].includes(a.template_name))) return null;
  const received = Date.parse(receipt.data.provider_timestamp);
  const now = Date.now();
  if (!(received <= now && received + WINDOW_MS - WINDOW_MARGIN_MS > now)) return null;
  const [fresh,allowed,stopClear,verified] = await Promise.all([
    readHandover(db,job.businessId,job.id,job.orderId,tap.from,'service'),customerMayGetUpdates(db,job.businessId,tap.from),
    noCurrentStopChoice(db,job.businessId,tap.channelId,tap.from),verifiedOrderRecipient(db,facts.order,tap.from),
  ]);
  return fresh && sameFacts(facts,fresh) && allowed && stopClear && verified
    && received + WINDOW_MS - WINDOW_MARGIN_MS > Date.now() ? fresh : null;
}

async function noOtherTrackAttempt(db: SupabaseClient, business: string, reference: string, currentAttempt?: string): Promise<boolean> {
  const query = db.from('message_send_attempts').select('id', { count: 'exact', head: true })
    .eq('business_id', business).eq('transaction_ref', reference);
  const { count, error } = await (currentAttempt ? query.neq('id',currentAttempt) : query);
  return !error && count === 0;
}

export async function sendTrackHandover(db: SupabaseClient, sender: MessageSender, view: JobView, tap: TrackTap,
  t: Translate, track: { text: string; protect: string[] }): Promise<boolean> {
  try {
    if (!tap.inboundMessageId) return false;
    const transactionRef = `delivery-track:${view.job.id}:${tap.inboundMessageId}`;
    if (!await noOtherTrackAttempt(db,view.job.businessId,transactionRef)) return true;
    const facts = await trackAuthorized(db, view, tap);
    if (!facts) return false;
    const text = await localizedCode(t, `${track.text}\n\nYour delivery code is *${CODE_PLACEHOLDER}*. Give it to the rider only when you have your order.`, track.protect, facts.code);
    await sender.sendText({ to: tap.from, text, messageCategory: 'service', noRetry: true, billingPurpose: PURPOSE,
      transactionRef,
      currentEmissionAllowed: async (attemptId?: string) => {
        if (!attemptId || sender.boundBusinessId !== view.job.businessId) return false;
        const attempt = await db.from('message_send_attempts').select('status,attempt_scope,business_id,channel_id,phone_number_id,recipient_phone,transaction_ref,message_category,template_name,billing_purpose,meta_message_id,meta_accepted_at')
          .eq('id', attemptId).maybeSingle();
        if (attempt.error || attempt.data?.status !== 'sending' || attempt.data.attempt_scope !== 'business'
          || attempt.data.business_id !== view.job.businessId || attempt.data.channel_id !== tap.channelId
          || attempt.data.phone_number_id !== facts.binding.channel.phone_number_id || attempt.data.recipient_phone !== tap.from
          || attempt.data.transaction_ref !== transactionRef || attempt.data.message_category !== 'service' || attempt.data.template_name !== null
          || attempt.data.billing_purpose !== PURPOSE || attempt.data.meta_message_id !== null || attempt.data.meta_accepted_at !== null
          || !await noOtherTrackAttempt(db,view.job.businessId,transactionRef,attemptId)) return false;
        const current = await trackAuthorized(db, view, tap);
        return !!current && sameFacts(facts, current) && sender.matchesTransport?.(tap.channelId, view.job.businessId, {
          accessToken: current.binding.credential, phoneNumberId: current.binding.channel.phone_number_id!, wabaId: current.binding.channel.waba_id!,
        }) === true;
      } });
    return true;
  } catch { return true; } // an uncertain provider outcome must never cause a second send
}
