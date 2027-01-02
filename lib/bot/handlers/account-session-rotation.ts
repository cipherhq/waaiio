import type { SupabaseClient } from '@supabase/supabase-js';
import type { BotSession, BusinessRecord } from '../bot-types';
import { isPhoneBlockedByShop } from '../card-pin-guard';

export type AccountChannelScope = {
  channelId: string;
  phoneNumberId: string | null;
  wabaId: string | null;
  businessId: string;
  kind: 'shared' | 'dedicated';
  sharedVersion: number | null;
};

type Shop = BusinessRecord & {
  status: string; messaging_suspended: boolean; wa_method: string;
  assigned_channel_id: string | null; whatsapp_channel_id: string | null;
};

const shopFields = 'id,name,slug,category,flow_type,subscription_tier,trial_ends_at,metadata,operating_hours,country_code,payment_gateway,status,messaging_suspended,wa_method,assigned_channel_id,whatsapp_channel_id';

export async function currentAccountChannel(db: SupabaseClient, scope: AccountChannelScope) {
  const { data: channel, error } = await db.from('whatsapp_channels')
    .select('id,channel_type,business_id,is_active,connection_status,provider,phone_number_id,waba_id').eq('id', scope.channelId).maybeSingle();
  if (error || !channel || !channel.is_active || channel.connection_status !== 'active' || channel.provider !== 'meta_cloud'
    || channel.channel_type !== scope.kind || !scope.phoneNumberId || !scope.wabaId
    || channel.phone_number_id !== scope.phoneNumberId || channel.waba_id !== scope.wabaId) return null;
  return channel;
}

async function currentShop(db: SupabaseClient, from: string, scope: AccountChannelScope): Promise<Shop | null> {
  const [{ data: shop, error: shopError }, channel] = await Promise.all([
    db.from('businesses').select(shopFields).eq('id', scope.businessId).maybeSingle(),
    currentAccountChannel(db, scope),
  ]);
  if (shopError || !shop || !channel || shop.status !== 'active' || shop.messaging_suspended !== false
      || (scope.kind === 'shared' ? shop.wa_method !== 'shared' || shop.assigned_channel_id !== scope.channelId
        : channel.business_id !== shop.id || (shop.assigned_channel_id || shop.whatsapp_channel_id) !== scope.channelId)
      || await isPhoneBlockedByShop(db, from, shop)) return null;
  return shop as Shop;
}

function exactSession(session: BotSession | null | undefined, from: string, profileId: string, businessId: string): session is BotSession {
  return !!session && session.whatsapp_number === from && session.user_id === profileId
    && session.business_id === businessId && session.is_active && Date.parse(session.expires_at) > Date.now()
    && Number.isSafeInteger(session.version);
}

async function context(db: SupabaseClient, from: string, scope: AccountChannelScope) {
  const result = scope.kind === 'shared'
    ? await db.rpc('get_shared_conversation', { p_phone: from, p_channel_id: scope.channelId })
    : await db.rpc('get_bot_context', { p_phone: from, p_business_id: scope.businessId });
  if (result.error || !result.data || (scope.kind === 'shared'
    && (result.data.business_id !== scope.businessId || result.data.version !== scope.sharedVersion || result.data.moved === true))) return null;
  return result.data as { session?: BotSession | null };
}

async function bindingMatches(db: SupabaseClient, from: string, scope: AccountChannelScope, sessionId: string | null): Promise<boolean> {
  if (scope.kind !== 'shared') return true;
  const { data, error } = await db.from('bot_conversation_bindings').select('business_id,session_id,version')
    .eq('whatsapp_number', from).eq('channel_id', scope.channelId).maybeSingle();
  return !error && !!data && data.business_id === scope.businessId && data.session_id === sessionId && data.version === scope.sharedVersion;
}

/** Normal session rotation, with the exact old-row CAS used by session recovery. */
async function retireExact(db: SupabaseClient, old: BotSession, beforeDelete: () => Promise<boolean>): Promise<boolean> {
  const { data: ended, error } = await db.from('bot_sessions').update({ is_active: false, version: old.version + 1 })
    .eq('id', old.id).eq('whatsapp_number', old.whatsapp_number).eq('business_id', old.business_id!)
    .eq('user_id', old.user_id!).eq('version', old.version).eq('is_active', true)
    .eq('current_step', old.current_step).eq('session_data', JSON.stringify(old.session_data))
    .gt('expires_at', new Date().toISOString()).select('id,version').maybeSingle();
  if (error || ended?.id !== old.id || ended.version !== old.version + 1 || !await beforeDelete()) return false;
  const { data: removed, error: deleteError } = await db.from('bot_sessions').delete()
    .eq('id', old.id).eq('whatsapp_number', old.whatsapp_number).eq('business_id', old.business_id!)
    .eq('user_id', old.user_id!).eq('version', ended.version).eq('is_active', false)
    .eq('current_step', old.current_step).eq('session_data', JSON.stringify(old.session_data)).select('id').maybeSingle();
  return !deleteError && removed?.id === old.id;
}

export async function currentMerchantSession(db: SupabaseClient, from: string, profileId: string, scope: AccountChannelScope,
  session: { id: string; version: number }, expectedStep?: string): Promise<boolean> {
  const shop = await currentShop(db, from, scope);
  const live = shop ? (await context(db, from, scope))?.session : null;
  return exactSession(live, from, profileId, scope.businessId) && live.id === session.id && live.version === session.version
    && live.session_data._inbound_channel_id === scope.channelId && (!expectedStep || live.current_step === expectedStep);
}

/** Global shortcut starts a fresh purchase identity and retains the selected channel. */
export async function rotateMerchantAccountSession(db: SupabaseClient, from: string, profileId: string,
  scope: AccountChannelScope, old: BotSession): Promise<{ session: BotSession; shop: Shop; guard: (session: { id: string; version: number }) => Promise<boolean> } | null> {
  if (!exactSession(old, from, profileId, scope.businessId) || old.session_data._inbound_channel_id !== scope.channelId
      || !await currentShop(db, from, scope)) return null;
  const live = (await context(db, from, scope))?.session;
  if (!exactSession(live, from, profileId, scope.businessId) || live.id !== old.id || live.version !== old.version
      || live.session_data._inbound_channel_id !== scope.channelId || !await bindingMatches(db, from, scope, old.id)) return null;

  const vacant = async (oldId: string | null) => {
    if (!await currentShop(db, from, scope) || !await bindingMatches(db, from, scope, oldId)) return false;
    const current = await context(db, from, scope);
    return !!current && !current.session;
  };
  if (!await retireExact(db, old, () => vacant(old.id)) || !await vacant(null)) return null;
  const shop = await currentShop(db, from, scope);
  if (!shop) return null;
  const { data: created, error } = await db.from('bot_sessions').insert({
    whatsapp_number: from, user_id: profileId, business_id: scope.businessId,
    current_step: 'my_account_menu', is_active: true,
    expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    session_data: {
      active_capability: 'my_account', _inbound_channel_id: scope.channelId,
      business_id: scope.businessId, business_name: shop.name, business_category: shop.category,
      ...(Array.isArray(live.session_data.capabilities) ? { capabilities: live.session_data.capabilities } : {}),
      ...(typeof live.session_data._detected_language === 'string' ? { _detected_language: live.session_data._detected_language } : {}),
      ...(['pre_resolved','dedicated_number','bot_code','fuzzy','returning_customer'].includes(String(live.session_data.biz_resolution))
        ? { biz_resolution: live.session_data.biz_resolution } : {}),
    },
  }).select().single();
  if (error || !created || !exactSession(created as BotSession, from, profileId, scope.businessId)
      || created.id === old.id || created.session_data?._inbound_channel_id !== scope.channelId) return null;
  const newScope = { ...scope };
  if (scope.kind === 'shared') {
    if (!await vacant(null)) return null;
    const selected = await db.rpc('select_shared_conversation', {
      p_phone: from, p_channel_id: scope.channelId, p_session_id: created.id, p_expected_version: scope.sharedVersion,
      p_picker_id: null, p_picker_version: null,
    });
    if (selected.error || selected.data !== true || scope.sharedVersion === null) return null;
    newScope.sharedVersion = scope.sharedVersion + 1;
  }
  const guard = (session: { id: string; version: number }) => currentMerchantSession(db, from, profileId, newScope, session, 'my_account_menu');
  return await guard(created) ? { session: created as BotSession, shop, guard } : null;
}

/** Only the historical typed-account session shape, never general unbound sessions. */
export function isLegacyUnboundAccountSession(session: BotSession | null | undefined): session is BotSession {
  if (!session || session.current_step !== 'my_account_menu' || !session.is_active || Date.parse(session.expires_at) <= Date.now()) return false;
  const data = session.session_data;
  return data.active_capability === 'my_account' && Object.keys(data).every(k => k === 'active_capability' || k === '_step_history')
    && (!('_step_history' in data) || (Array.isArray(data._step_history) && data._step_history.length === 1 && data._step_history[0] === 'my_account_menu'));
}

/**
 * True only when nothing is linked to the session: no order, booking or reservation points at it,
 * and the customer has no active custom flow at this business. Any read error counts as linked.
 */
export async function sessionHasNoLinkedWork(db: SupabaseClient, sessionId: string, businessId: string, from: string): Promise<boolean> {
  // Ticket purchases and one-time payment requests use bookings/reservations.
  const [linked, custom] = await Promise.all([
    Promise.all(['orders','bookings','reservations'].map(table =>
      db.from(table).select('id', { count: 'exact', head: true }).eq('bot_session_id', sessionId))),
    db.from('custom_flow_sessions').select('id', { count: 'exact', head: true })
      .eq('business_id', businessId).eq('whatsapp_number', from).eq('is_active', true),
  ]);
  return !custom.error && custom.count === 0 && linked.every(result => !result.error && result.count === 0);
}

/** Called only by existing explicit merchant-entry or authenticated picker path. */
export async function retireLegacyUnboundAccountSession(db: SupabaseClient, from: string, profileId: string,
  scope: AccountChannelScope, old: BotSession, picker?: { id?: string; version?: number }): Promise<boolean> {
  if (!isLegacyUnboundAccountSession(old) || !exactSession(old, from, profileId, scope.businessId)) return false;
  const authorized = async () => {
    if (!await currentShop(db, from, scope) || !await bindingMatches(db, from, scope, null)) return false;
    const selected = await context(db, from, scope);
    if (!selected) return false;
    if (scope.kind === 'shared') {
      if (picker) {
        const p = selected.session;
        if (!p || p.id !== picker.id || p.version !== picker.version || p.business_id !== null || p.whatsapp_number !== from
            || !p.is_active || Date.parse(p.expires_at) <= Date.now() || p.session_data._inbound_channel_id !== scope.channelId
            || p.session_data._pending_stop || p.session_data._pending_stop_choice
            || String(p.session_data._conversation_version) !== String(scope.sharedVersion)
            || !['select_business_suggestion','directory_search','directory_results'].includes(p.current_step)) return false;
        const choices = ['suggestions', '_directory_results', '_directory_suggestions'].flatMap(key =>
          Array.isArray(p.session_data[key]) ? p.session_data[key] as Array<{ id?: string; businessId?: string }> : []);
        if (!choices.some(choice => (choice.id || choice.businessId) === scope.businessId)) return false;
      } else if (selected.session) return false;
    } else if (selected.session && (selected.session.id !== old.id || selected.session.version !== old.version)) return false;
    return true;
  };
  const noLinkedWork = () => sessionHasNoLinkedWork(db, old.id, scope.businessId, from);
  if (!await authorized() || !await noLinkedWork() || !await authorized()) return false;
  return retireExact(db, old, async () => await noLinkedWork() && await authorized());
}
