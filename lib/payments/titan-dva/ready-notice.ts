import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver, type ResolvedChannel } from '@/lib/channels/channel-resolver';
import { customerMayGetUpdates } from '@/lib/rider-dispatch/recipients';
import { buildMerchantLink } from '@/lib/url';
import { TitanDvaAccountService, type TitanDvaCustomerScope } from './account-service';
import { titanDvaEntryEnabled, titanDvaStagingConfig } from './config';
import { TitanDvaPaystack } from './paystack';

/** Reviewed Utility contract. Bank/account details remain in the private bot. */
export const DVA_READY_TEMPLATE = 'titan_dva_account_ready_v1';
export const DVA_READY_LANGUAGE = 'en_US';
export const DVA_READY_BODY = 'Your account number for {{1}} is ready. Tap Open shop, then Send. Choose My Account, then My account number to see it.';
export const DVA_PENDING_PROMISE = "Setting up your account number… we'll message you here in a moment.";
export const DVA_PENDING_CHECK = 'Your account number is still being set up. Check My account number later.';
export const DVA_REVIEW_CHECK = 'We need to check a few details before we can set up your account number. You can check My account number again later.';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const E164 = /^\+[1-9]\d{7,14}$/;
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

type Scope = TitanDvaCustomerScope & { accountId: string };
type Pin = { channelId: string; wabaId: string; phoneNumberId: string; resolved: ResolvedChannel };
type Prompt = { status: 'manual' | 'active' | 'notice' } | { status: 'pending' | 'inline'; token: string };
type Candidate = { account_id: string; business_id: string; customer_id: string; phone: string };

const enabled = () => titanDvaEntryEnabled() && process.env.TITAN_DVA_READY_NOTICES_ENABLED === 'true';

function validScope(scope: Scope): boolean {
  return UUID.test(scope.accountId) && UUID.test(scope.businessId) && UUID.test(scope.customerId) && E164.test(scope.phone);
}

/** Reject a resolver fallback past a bad assigned pointer. The SQL barrier
 * independently reasserts the same current bound channel, WABA and phone id. */
async function resolvePin(db: SupabaseClient, businessId: string, expectedChannel?: string): Promise<Pin | null> {
  try {
    const { data: shop, error } = await db.from('businesses')
      .select('id,assigned_channel_id,whatsapp_channel_id').eq('id',businessId).maybeSingle();
    if (error || !shop || shop.id !== businessId) return null;
    const resolved = await new ChannelResolver(db).resolveByBusinessId(businessId, true);
    if (!resolved || !resolved.cloud || !resolved.sender.sendTemplate) return null;
    const w = resolved.channel;
    const assigned = shop.assigned_channel_id || shop.whatsapp_channel_id;
    if ((assigned ? w.id !== assigned : w.channel_type !== 'dedicated' || w.business_id !== businessId)
      || (expectedChannel && w.id !== expectedChannel)
      || !w.is_active || w.connection_status !== 'active' || w.provider !== 'meta_cloud'
      || !w.waba_id || !/^\d+$/.test(w.waba_id) || !w.phone_number_id || !/^\d+$/.test(w.phone_number_id)
      || (w.channel_type === 'dedicated' ? w.business_id !== businessId : w.business_id !== null)
      || resolved.retiredPass) return null;
    // Shared resolver strips stale business authority; check the exact database
    // row as well, rather than trusting its sanitized resolver representation.
    const { data: current, error: rowError } = await db.from('whatsapp_channels')
      .select('id,business_id,waba_id,phone_number_id,channel_type,is_active,connection_status,provider')
      .eq('id',w.id).maybeSingle();
    if (rowError || !current || current.business_id !== w.business_id || current.waba_id !== w.waba_id
      || current.phone_number_id !== w.phone_number_id || current.channel_type !== w.channel_type
      || !current.is_active || current.connection_status !== 'active' || current.provider !== 'meta_cloud') return null;
    return { channelId: w.id, wabaId: w.waba_id, phoneNumberId: w.phone_number_id, resolved };
  } catch { return null; }
}

function matchesTemplate(t: { name?: unknown; language?: unknown; category?: unknown; status?: unknown; parameter_format?: unknown; components?: unknown }): boolean {
  if (t.name !== DVA_READY_TEMPLATE || t.language !== DVA_READY_LANGUAGE || t.category !== 'UTILITY'
    || t.status !== 'APPROVED' || (t.parameter_format !== undefined && t.parameter_format !== 'POSITIONAL') || !Array.isArray(t.components) || t.components.length !== 2) return false;
  const body = t.components.find(c => c?.type === 'BODY');
  const buttons = t.components.find(c => c?.type === 'BUTTONS');
  const button = buttons?.buttons?.[0];
  return body?.text === DVA_READY_BODY && Array.isArray(buttons?.buttons) && buttons.buttons.length === 1
    && button?.type === 'URL' && button.text === 'Open shop' && button.url === buildMerchantLink('{{1}}');
}

/** Provider readiness is account-scoped; no speculative fallback or create.
 * Each existing Meta GET is bounded; cap the number of pages and lookup time. */
async function approvedTemplate(pin: Pin): Promise<boolean> {
  const cloud = pin.resolved.cloud;
  if (!cloud) return false;
  const seen = new Set<string>();
  const deadline = Date.now() + 12_000;
  let after: string | undefined;
  let found = false;
  try {
    for (let page=0; page<3 && Date.now()<deadline; page++) {
      const response = await cloud.getTemplates({limit:100,fields:'name,language,category,status,parameter_format,components',...(after ? {after} : {})});
      if (!Array.isArray(response.data)) return false;
      for (const row of response.data) {
        if (!row || typeof row.name !== 'string' || typeof row.language !== 'string') return false;
        if (row.name !== DVA_READY_TEMPLATE || row.language !== DVA_READY_LANGUAGE) continue;
        if (found || !matchesTemplate(row)) return false;
        found = true;
      }
      if (!response.paging?.next) return found;
      after = response.paging.cursors?.after;
      if (!after || seen.has(after)) return false;
      seen.add(after);
    }
    return false;
  } catch { return false; }
}

function args(scope: Scope, pin: Pin, integrationId: number) {
  return {p_account_id:scope.accountId,p_business_id:scope.businessId,p_customer_id:scope.customerId,
    p_phone:scope.phone,p_integration_id:integrationId,p_channel_id:pin.channelId,p_waba_id:pin.wabaId,
    p_phone_number_id:pin.phoneNumberId};
}

async function call(db: SupabaseClient, name: string, input: Record<string,unknown>): Promise<Record<string,unknown> | null> {
  try {
    const {data,error}=await db.rpc(name,input);
    return !error && data && typeof data==='object' && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

function promptResult(value: Record<string,unknown> | null): Prompt {
  if (value?.status==='active' || value?.status==='notice') return {status:value.status};
  if ((value?.status==='pending' || value?.status==='inline') && typeof value.token==='string' && UUID.test(value.token))
    return {status:value.status,token:value.token};
  return {status:'manual'};
}

/** Admit a promise only while all real prerequisites hold, then recheck
 * before rendering. The leased prompt prevents an async send overtaking it. */
export async function prepareDvaReadyPrompt(db: SupabaseClient, scope: Scope, channelId: string): Promise<Prompt> {
  if (!enabled() || !validScope(scope)) return {status:'manual'};
  const config=titanDvaStagingConfig();
  if (!config) return {status:'manual'};
  const pin=await resolvePin(db,scope.businessId,channelId);
  if (!pin || !await customerMayGetUpdates(db,scope.businessId,scope.phone) || !await approvedTemplate(pin))
    return {status:'manual'};
  const input=args(scope,pin,config.provider.integrationId);
  const first=promptResult(await call(db,'svc_dva_ready_prompt',{...input,p_prompt_token:null}));
  if (first.status!=='pending') return first;
  const second=promptResult(await call(db,'svc_dva_ready_prompt',{...input,p_prompt_token:first.token}));
  if (second.status==='manual') await completeDvaPendingPrompt(db,scope.accountId,first.token);
  return second;
}

/** Reconciliation on an explicit open may have won the pending→active race.
 * Claim the inline alternative if an unattempted ready intent exists. */
export async function prepareDvaInlineReady(db: SupabaseClient, scope: Scope, channelId: string): Promise<Prompt> {
  if (!validScope(scope)) return {status:'manual'};
  const config=titanDvaStagingConfig();
  if (!config) return {status:'manual'};
  const pin=await resolvePin(db,scope.businessId,channelId);
  if (!pin || !await customerMayGetUpdates(db,scope.businessId,scope.phone)) return {status:'manual'};
  return promptResult(await call(db,'svc_dva_ready_prompt',{...args(scope,pin,config.provider.integrationId),p_prompt_token:null}));
}

/** Finish the inline claim only after the caller's final private-session and
 * account checks. An unavailable session leaves the unattempted claim recoverable. */
export async function authorizeDvaInlineReady(db: SupabaseClient, scope: Scope, channelId: string,
  token: string, checkCurrentSession: () => Promise<boolean>): Promise<boolean> {
  if (!validScope(scope) || !UUID.test(token)) return false;
  const config=titanDvaStagingConfig();
  if (!config) return false;
  const pin=await resolvePin(db,scope.businessId,channelId);
  if (!pin || !await customerMayGetUpdates(db,scope.businessId,scope.phone) || !await checkCurrentSession()) return false;
  const dispatch=await call(db,'svc_dva_ready_dispatch',{...args(scope,pin,config.provider.integrationId),p_token:token});
  return dispatch?.status==='authorized';
}

export async function completeDvaPendingPrompt(db: SupabaseClient, accountId: string, token: string): Promise<void> {
  try { await db.rpc('svc_dva_ready_prompt_done',{p_account_id:accountId,p_token:token}); } catch { /* Lease expires safely. */ }
}

export async function completeDvaReadyAttempt(db: SupabaseClient, accountId: string, token: string,
  outcome: 'pending'|'review'|'sent'|'indeterminate', messageId?: string): Promise<boolean> {
  // The only automatic recovery after dispatch is evidence, never another POST.
  try {
    const {data,error}=await db.rpc('svc_dva_ready_finish',{
      p_account_id:accountId,p_token:token,p_outcome:outcome,p_message_id:messageId ?? null,
    });
    return !error && data===true;
  } catch { return false; }
}

function candidate(value: unknown): value is Candidate {
  if (!value || typeof value!=='object') return false;
  const c=value as Candidate;
  return validScope({accountId:c.account_id,businessId:c.business_id,customerId:c.customer_id,phone:c.phone});
}

/** One bounded candidate per recovery invocation; read-only provider recovery
 * uses the original create claim and never starts another account. */
export async function sweepTitanDvaReadyNotices(db: SupabaseClient): Promise<{processed:number;failed:number}> {
  const config=titanDvaStagingConfig();
  if (!enabled() || !config) return {processed:0,failed:0};
  try {
    const {data,error}=await db.rpc('svc_dva_ready_candidates',{p_integration_id:config.provider.integrationId,p_limit:1});
    if (error || !Array.isArray(data) || data.length>1) return {processed:0,failed:1};
    if (!data.length) return {processed:0,failed:0};
    if (!candidate(data[0])) return {processed:0,failed:1};
    const c=data[0],scope={accountId:c.account_id,businessId:c.business_id,customerId:c.customer_id,phone:c.phone};
    let pin=await resolvePin(db,scope.businessId);
    if (!pin || !await customerMayGetUpdates(db,scope.businessId,scope.phone)) return {processed:0,failed:0};
    const input=args(scope,pin,config.provider.integrationId);
    const claim=await call(db,'svc_dva_ready_claim',input);
    if (claim?.status!=='claimed' || typeof claim.token!=='string' || !UUID.test(claim.token)) return {processed:0,failed:0};
    const token=claim.token;
    const release=async()=>({processed:1,failed:await completeDvaReadyAttempt(db,scope.accountId,token,'pending')?0:1});
    if (claim.account_status==='pending') {
      const service=new TitanDvaAccountService(db,new TitanDvaPaystack(config.provider),config.emailHmacSecret);
      const result=await service.reconcile(scope,scope.accountId);
      if (result.status==='review') {
        return {processed:1,failed:await completeDvaReadyAttempt(db,scope.accountId,token,'review')?0:1};
      }
      if (result.status!=='active' || result.accountId!==scope.accountId) return release();
    } else if (claim.account_status!=='active') return release();

    // Fresh strict sender resolution, actual approved template and recipient
    // checks immediately before the SQL lock/dispatch boundary.
    pin=await resolvePin(db,scope.businessId,input.p_channel_id);
    if (!pin || pin.phoneNumberId!==input.p_phone_number_id || pin.wabaId!==input.p_waba_id
      || !enabled() || !await customerMayGetUpdates(db,scope.businessId,scope.phone) || !await approvedTemplate(pin))
      return release();
    const dispatch=await call(db,'svc_dva_ready_dispatch',{...input,p_token:token});
    if (dispatch?.status!=='authorized' || !nonempty(dispatch.shop)) return release();
    // No repeat Meta POST even when an exception or status write is ambiguous.
    try {
      const sent=await pin.resolved.sender.sendTemplate!({to:scope.phone.slice(1),templateName:DVA_READY_TEMPLATE,
        languageCode:DVA_READY_LANGUAGE,templateParams:[dispatch.shop],buttonParams:[scope.businessId],
        messageCategory:'utility',noRetry:true});
      if (sent.success!==false && nonempty(sent.messageId)) {
        return {processed:1,failed:await completeDvaReadyAttempt(db,scope.accountId,token,'sent',sent.messageId)?0:1};
      }
    } catch { /* Do not log provider/contact/account payloads or resend. */ }
    await completeDvaReadyAttempt(db,scope.accountId,token,'indeterminate');
    return {processed:1,failed:1};
  } catch { return {processed:0,failed:1}; }
}
