import type { SupabaseClient } from '@supabase/supabase-js';
import { MetaCloudService } from './meta-cloud';
import { MetaCloudSender, type MessageSender } from './message-sender';
import { isOwnNumber, senderAccessToken } from './channel-key';
import { logger } from '@/lib/logger';
import { eligibleRankedSharedChannel, LEGACY_SHARED_ROUTING_PRIORITY, loadPreferredSharedChannel } from './shared-routing-priority';
import type { CountryCode } from '@/lib/constants';
import {
  isStagingWhatsAppRouting,
  stagingDesignatedChannelProblem,
  STAGING_SHARED_WHATSAPP_CHANNEL,
} from './staging-whatsapp-routing';

interface ChannelRecord {
  id: string;
  country_code: CountryCode;
  phone_number: string;
  channel_type: 'shared' | 'dedicated';
  business_id: string | null;
  is_active: boolean;
  connection_status?: string | null;
  connection_method?: string | null;
  provider: 'meta_cloud';
  waba_id: string | null;
  phone_number_id: string | null;
  meta_access_token: string | null;
  meta_token_expires_at: string | null;
  shared_routing_priority: number;
}

export interface ResolvedChannel {
  channel: ChannelRecord;
  sender: MessageSender;
  cloud?: MetaCloudService;
  /** Own number left by its shop, used inside its 30-day receipt window (r5 §6.1). Only for the receipt itself. */
  retiredPass?: true;
}

/** Options of resolveByChannelIdForBusiness. */
export interface ChannelForBusinessOptions {
  /**
   * r5 §6.1, opt-in only: when the row is no longer active, accept the shop's own number that it left, while
   * the database says its receipt window is open (svc_own_number_pass, M593). Only for a WhatsApp-origin
   * payment receipt (and the ticket or document that is the receipt) and a bank-transfer result or expiry
   * notice, and the one short answer a left number gives a customer who messages it (S7, W10/W11). Never for
   * follow-ups, alerts, opt-in, saved cards, forms or web payments.
   */
  allowRetired?: boolean;
}

/**
 * #522 / #266: A shared channel is transport infrastructure, not tenant authority.
 *
 * Historical/stale shared-channel rows can carry a non-null business_id. That value
 * must never be promoted into inbound business context or sender authorization.
 * Dedicated channels remain business-authoritative.
 *
 * Explicit shared-business authority is applied later by stampBusinessId() only when
 * a caller already has an authoritative business id (resolveByBusinessId / the
 * business-authorized channel resolver).
 */
function stripSharedChannelBusinessAuthority(channel: ChannelRecord): ChannelRecord {
  if (channel.channel_type !== 'shared' || channel.business_id === null) {
    return channel;
  }

  return { ...channel, business_id: null };
}

const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const isLegacyUnboundMethod = (method: string | null | undefined): boolean =>
  !method || method === 'coexist' || method === 'own_phone';

export class ChannelResolver {
  private cache = new Map<string, { data: ChannelRecord | null; ts: number }>();
  private static readonly MAX_CACHE_SIZE = 500;

  constructor(private readonly supabase: SupabaseClient) {}

  private cacheSet(key: string, data: ChannelRecord | null) {
    // #522: Never cache a shared transport row with tenant authority attached.
    const safeData = data ? stripSharedChannelBusinessAuthority(data) : null;
    this.cache.set(key, { data: safeData, ts: Date.now() });
    // Evict oldest entries if cache exceeds max size
    if (this.cache.size > ChannelResolver.MAX_CACHE_SIZE) {
      const oldest = Array.from(this.cache.entries()).sort((a, b) => a[1].ts - b[1].ts);
      for (let i = 0; i < oldest.length - ChannelResolver.MAX_CACHE_SIZE; i++) {
        this.cache.delete(oldest[i][0]);
      }
    }
  }

  /** A dedicated row without a shop belongs to nobody: never used, in or out. */
  private hasNoShop(channel: ChannelRecord): boolean {
    if (channel.channel_type !== 'dedicated' || channel.business_id) return false;
    logger.error('[CHANNEL] Dedicated channel without a shop refused', { channelId: channel.id });
    return true;
  }

  /** May messages start on this channel? An own number without a usable key may not (no other key is tried). */
  private cannotSend(channel: ChannelRecord): boolean {
    if (this.hasNoShop(channel)) return true;
    if (!isOwnNumber(channel) || senderAccessToken(channel)) return false;
    logger.error('[CHANNEL] Own number has no usable key, resolved to nothing', { channelId: channel.id, businessId: channel.business_id });
    return true;
  }

  /**
   * Build the correct MessageSender for a channel based on its provider.
   */
  private buildResolved(inputChannel: ChannelRecord): ResolvedChannel {
    const channel = stripSharedChannelBusinessAuthority(inputChannel);

    // Warn if dedicated channel token is expired or expiring soon
    if (channel.channel_type === 'dedicated' && channel.meta_token_expires_at) {
      const expiresAt = new Date(channel.meta_token_expires_at).getTime();
      const now = Date.now();
      if (expiresAt <= now) {
        logger.error(`[CHANNEL] Token EXPIRED for channel ${channel.id} (business: ${channel.business_id}). Token expired at ${channel.meta_token_expires_at}`);
      } else if (expiresAt - now < 7 * 24 * 60 * 60 * 1000) {
        logger.warn(`[CHANNEL] Token expiring soon for channel ${channel.id} (business: ${channel.business_id}). Expires at ${channel.meta_token_expires_at}`);
      }
    }

    if (channel.provider === 'meta_cloud' && channel.phone_number_id) {
      const { sender, cloud } = this.buildMetaSender(channel, channel.phone_number_id);
      return { channel, sender, cloud };
    }
    return { channel, sender: this.buildSender(channel) };
  }

  private buildSender(inputChannel: ChannelRecord): MessageSender {
    const channel = stripSharedChannelBusinessAuthority(inputChannel);

    if (!channel.phone_number_id) {
      throw new Error(`[CHANNEL] Channel ${channel.id} has no phone_number_id — only meta_cloud channels are supported`);
    }
    return this.buildMetaSender(channel, channel.phone_number_id).sender;
  }

  private buildMetaSender(channel: ChannelRecord, phoneNumberId: string, retiredPass = false): { sender: MessageSender; cloud?: MetaCloudService } {
    const own = isOwnNumber(channel);
    const accessToken = senderAccessToken(channel);
    const cloud = new MetaCloudService({
      // Never empty for an own number: an empty key would become the platform key.
      accessToken: accessToken ?? 'no-key',
      phoneNumberId,
      wabaId: channel.waba_id || undefined,
    });
    const sender = new MetaCloudSender(cloud, this.supabase, {
      id: channel.id, phoneNumberId,
      ...(own ? { ownKey: accessToken ? channel.meta_access_token : null, shopId: channel.business_id ?? undefined } : {}),
      ...(own && retiredPass ? { retiredPass: true as const } : {}),
    });
    if (channel.channel_type === 'dedicated' && channel.business_id) {
      sender.bindBusiness(channel.business_id);
    }
    return { sender, cloud: accessToken === null ? undefined : cloud };
  }

  /**
   * Resolve a channel by the destination phone number.
   * Returns the channel record + a MessageSender configured with that channel's credentials.
   */
  async resolveByPhone(destinationPhone: string): Promise<ResolvedChannel | null> {
    if (!destinationPhone) return null;

    const normalized = destinationPhone.replace(/^\+/, '');

    const cached = this.cache.get(`phone:${normalized}`);
    if (cached && Date.now() - cached.ts < CACHE_TTL) {
      if (!cached.data) return null;
      return { channel: cached.data, sender: this.buildSender(cached.data) };
    }

    const { data } = await this.supabase
      .from('whatsapp_channels')
      .select('*')
      .eq('phone_number', normalized)
      .eq('is_active', true)
      .single();

    const record = data as ChannelRecord | null;
    if (record && this.hasNoShop(record)) return null;
    this.cacheSet(`phone:${normalized}`, record);

    if (!record) return null;
    return this.buildResolved(record);
  }

  /**
   * Resolve a channel by Meta Cloud API phone_number_id.
   * Used by the Meta Cloud webhook to find the channel.
   */
  async resolveByPhoneNumberId(phoneNumberId: string, strictReads = false): Promise<ResolvedChannel | null> {
    if (!phoneNumberId) return null;

    const cacheKey = `pnid:${phoneNumberId}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.ts < CACHE_TTL) {
      if (!cached.data) return null;
      return { channel: cached.data, sender: this.buildSender(cached.data) };
    }

    const query = this.supabase
      .from('whatsapp_channels')
      .select('*')
      .eq('phone_number_id', phoneNumberId)
      .eq('provider', 'meta_cloud')
      .eq('is_active', true);
    const { data, error } = await (strictReads ? query.maybeSingle() : query.single());
    if (strictReads && error) throw new Error('Inbound channel lookup unavailable.');

    const record = data as ChannelRecord | null;
    // An own number without a usable key still receives (STOP must be recorded); its sender refuses every send.
    if (record && this.hasNoShop(record)) return null;
    this.cacheSet(cacheKey, record);

    if (!record) return null;
    return this.buildResolved(record);
  }

  /**
   * Resolve a specific channel by its ID.
   * Used by webhooks to send on the same channel the customer was chatting on.
   */
  async resolveByChannelId(channelId: string): Promise<ResolvedChannel | null> {
    if (!channelId) return null;

    const { data } = await this.supabase
      .from('whatsapp_channels')
      .select('*')
      .eq('id', channelId)
      .eq('is_active', true)
      .maybeSingle();

    if (data) {
      const record = data as ChannelRecord;
      return this.cannotSend(record) ? null : this.buildResolved(record);
    }
    return null;
  }

  /**
   * Resolve a channel by business_id.
   * Tries the assigned channel, then the business's own dedicated channel. A 'transfer' business stops there:
   * it never falls back to a shared number. An own number without a usable key is nothing, not a fallback.
   * These answers are not cached, so a repaired number works at once.
   */
  async resolveByBusinessId(businessId: string, strictReads = false): Promise<ResolvedChannel | null> {
    if (!businessId) return null;

    const cacheKey = `biz:${businessId}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.ts < CACHE_TTL) {
      if (!cached.data) return null;
      // Propagate the REQUESTED businessId, not the channel's nullable business_id
      const resolved = { channel: cached.data, sender: this.buildSender(cached.data) };
      this.stampBusinessId(resolved, businessId);
      return resolved;
    }

    // 1. Check admin-assigned channel first (assigned_channel_id takes priority)
    const { data: bizData, error: businessReadError } = await this.supabase
      .from('businesses')
      .select('country_code, assigned_channel_id, whatsapp_channel_id, wa_method')
      .eq('id', businessId)
      .single();
    if (strictReads && businessReadError && businessReadError.code !== 'PGRST116') throw new Error('Channel business lookup unavailable.');
    if (businessReadError && businessReadError.code !== 'PGRST116') {
      // Unknown whether this is a 'transfer' business, so no number is guessed.
      logger.error('[CHANNEL] Business could not be read, resolved to nothing', { businessId });
      return null;
    }

    const channelId = bizData?.assigned_channel_id || bizData?.whatsapp_channel_id;
    if (channelId) {
      const { data: assigned, error: assignedReadError } = await this.supabase
        .from('whatsapp_channels')
        .select('*')
        .eq('id', channelId)
        .eq('is_active', true)
        .maybeSingle();
    if (strictReads && assignedReadError) throw new Error('Assigned channel lookup unavailable.');
      if (bizData?.country_code === 'NG' && assignedReadError) return null;

      // A business may only send through a shared platform number or a
      // non-shared channel it owns. A pointer to another business's channel
      // is ignored (never cached) and resolution falls through below.
      const assignedRecord = assigned as ChannelRecord | null;
      if (assignedRecord && assignedRecord.channel_type !== 'shared' && assignedRecord.business_id !== businessId) {
        console.warn('[ChannelResolver] Ignoring channel pointer not owned by business', { businessId, channelId });
      } else if (assignedRecord && assignedRecord.channel_type === 'shared' && isStagingWhatsAppRouting()
        && stagingDesignatedChannelProblem(assignedRecord) !== null) {
        // Staging sends shared traffic only through the designated number.
        console.warn('[ChannelResolver] Ignoring non-designated shared channel in staging', { businessId, channelId });
      } else if (assignedRecord) {
        if (this.cannotSend(assignedRecord) || (assignedRecord.channel_type === 'shared'
          && (assignedRecord.shared_routing_priority ?? LEGACY_SHARED_ROUTING_PRIORITY) !== LEGACY_SHARED_ROUTING_PRIORITY
          && !eligibleRankedSharedChannel(assignedRecord))) return null;
        this.cacheSet(cacheKey, assignedRecord);
        const resolved = this.buildResolved(assignedRecord);
        this.stampBusinessId(resolved, businessId);
        return resolved;
      }
    }

    // 2. Try dedicated channel
    const { data, error: dedicatedReadError } = await this.supabase
      .from('whatsapp_channels')
      .select('*')
      .eq('business_id', businessId)
      .eq('channel_type', 'dedicated')
      .eq('is_active', true)
      .maybeSingle();
    if (strictReads && dedicatedReadError) throw new Error('Dedicated channel lookup unavailable.');

    if (data) {
      const record = data as ChannelRecord;
      if (this.cannotSend(record)) return null;
      this.cacheSet(cacheKey, record);
      const resolved = this.buildResolved(record);
      this.stampBusinessId(resolved, businessId);
      return resolved;
    }

    if (bizData?.wa_method === 'transfer') {
      logger.error('[CHANNEL] Own-number shop has no usable channel, resolved to nothing', { businessId });
      return null;
    }

    // R8: fail closed — shared business without a dedicated/assigned channel cannot route
    if (bizData?.wa_method === 'shared') {
      // Shared businesses MUST have an assigned channel from allocate_shared_channel.
      // If no channelId was found above, the business has no allocation yet.
      this.cacheSet(cacheKey, null);
      return null;
    }

    // A Nigerian business whose assigned or owned number failed may not
    // silently switch to the new country default. Only unassigned legacy
    // businesses may use this existing country fallback.
    if (!isStagingWhatsAppRouting() && bizData?.country_code === 'NG'
        && (channelId || dedicatedReadError || !isLegacyUnboundMethod(bizData.wa_method) || !await this.hasNoDedicatedChannel(businessId))) return null;

    // 3. Shared channel for the business's country (no wa_method, 'coexist', 'own_phone')
    if (bizData?.country_code) {
      const shared = await this.getSharedChannelForCountry(bizData.country_code as CountryCode, strictReads);
      if (shared) {
        this.cacheSet(cacheKey, shared.channel);
        this.stampBusinessId(shared, businessId);
        return shared;
      }
      if (!isStagingWhatsAppRouting() && bizData.country_code === 'NG') {
        this.cacheSet(cacheKey, null);
        return null;
      }
    }

    // Staging never falls back to an arbitrary shared number.
    if (isStagingWhatsAppRouting()) {
      this.cacheSet(cacheKey, null);
      return null;
    }

    // Final fallback: any active shared channel (for non-shared wa_method only)
    const { data: anyShared, error: sharedReadError } = await this.supabase
      .from('whatsapp_channels')
      .select('*')
      .eq('channel_type', 'shared')
      .eq('is_active', true)
      .eq('shared_routing_priority', LEGACY_SHARED_ROUTING_PRIORITY)
      .limit(1)
      .maybeSingle();
    if (strictReads && sharedReadError) throw new Error('Shared channel lookup unavailable.');

    if (anyShared) {
      const record = anyShared as ChannelRecord;
      this.cacheSet(cacheKey, record);
      const resolved = this.buildResolved(record);
      this.stampBusinessId(resolved, businessId);
      return resolved;
    }

    this.cacheSet(cacheKey, null);
    return null;
  }

  /**
   * Resolve a channel by ID with business authorization validation.
   *
   * Unlike resolveByChannelId(), this method validates that the channel is
   * authorized for the given business before returning it. This prevents a
   * channel ID from payment metadata being used to send on a channel owned
   * by a different business.
   *
   * Authorization rules:
   * - Shared channel (channel_type='shared'): any business may use it
   *   (staging: only the designated number)
   * - Dedicated channel owned by this business: authorized, if it can send
   * - Otherwise: rejected (returns null)
   *
   * The returned sender is always stamped with the authoritative businessId
   * for correct business-scoped attempt recording.
   */
  async resolveByChannelIdForBusiness(
    channelId: string,
    authoritativeBusinessId: string,
    options: ChannelForBusinessOptions = {},
  ): Promise<ResolvedChannel | null> {
    if (!channelId || !authoritativeBusinessId) return null;

    const { data } = await this.supabase
      .from('whatsapp_channels')
      .select('*')
      .eq('id', channelId)
      .eq('is_active', true)
      .maybeSingle();

    if (!data) return options.allowRetired ? this.resolveRetiredPass(channelId, authoritativeBusinessId) : null;
    const channel = data as ChannelRecord;

    // Authorization check
    const isShared = channel.channel_type === 'shared';
    const isOwnedByBusiness = channel.business_id === authoritativeBusinessId;

    // Staging sends shared traffic only through the designated number.
    if (isShared && isStagingWhatsAppRouting() && stagingDesignatedChannelProblem(channel) !== null) {
      logger.warn('[ChannelResolver] Refusing non-designated shared channel in staging', { channelId });
      return null;
    }

    // A dedicated channel is its shop's alone, even if another shop's record points to it.
    if (!isShared && !isOwnedByBusiness) return null;
    if (this.cannotSend(channel)) return null;

    // Build the resolved channel and stamp the authoritative business identity
    const resolved = this.buildResolved(channel);
    if (resolved) {
      this.stampBusinessId(resolved, authoritativeBusinessId);
    }
    return resolved;
  }

  /**
   * r5 §6.1: the shop's own number that it left, while its receipt window is open. The database decides
   * (svc_own_number_pass: this shop's retired embedded_signup row, window not ended, key not erased).
   * The row's own key only, strict decrypt; never another shop's row, a shared number or the platform key.
   */
  private async resolveRetiredPass(channelId: string, businessId: string): Promise<ResolvedChannel | null> {
    const { data: open, error: passError } = await this.supabase.rpc('svc_own_number_pass', {
      p_channel_id: channelId, p_business_id: businessId,
    });
    if (passError || open !== 'open') {
      if (passError) logger.error('[CHANNEL] Receipt window could not be read', { channelId, businessId });
      return null;
    }
    const { data, error } = await this.supabase.from('whatsapp_channels').select('*').eq('id', channelId).maybeSingle();
    const channel = (error ? null : data) as ChannelRecord | null;
    if (!channel || !isOwnNumber(channel) || channel.business_id !== businessId || !channel.phone_number_id
        || channel.provider !== 'meta_cloud' || !senderAccessToken(channel)) {
      logger.error('[CHANNEL] Left own number not usable for its receipt', { channelId, businessId });
      return null;
    }
    const { sender, cloud } = this.buildMetaSender(channel, channel.phone_number_id, true);
    this.stampBusinessId({ channel, sender }, businessId);
    return { channel, sender, cloud, retiredPass: true };
  }

  /**
   * S-1 (#256): Stamp the authoritative requested businessId onto the sender.
   * This is separate from the channel's business_id (which is NULL for shared channels).
   * The businessId is the authorization identity for the hard-stop guard.
   */
  private stampBusinessId(resolved: ResolvedChannel, businessId: string): void {
    if (resolved.sender?.bindBusiness) {
      resolved.sender.bindBusiness(businessId);
    }
  }

  /** Absence of owned channel authority is a positive read, not an assumption. */
  private async hasNoDedicatedChannel(businessId: string): Promise<boolean> {
    const { data, error } = await this.supabase.from('whatsapp_channels').select('id')
      .eq('business_id', businessId).eq('channel_type', 'dedicated').limit(1);
    return !error && Array.isArray(data) && data.length === 0;
  }

  /** Compatibility for routes that already have a secondary country lookup.
   * A failed assigned/owned transport never becomes a newly ranked NG route.
   * Unrelated country behavior and the existing legacy sender remain intact. */
  async getSharedChannelForUnassignedBusiness(businessId: string, country: CountryCode, legacy = false): Promise<ResolvedChannel | null> {
    if (isStagingWhatsAppRouting() || country !== 'NG') return this.getSharedChannelForCountry(country, false, legacy);
    const { data: business, error } = await this.supabase.from('businesses')
      .select('country_code,assigned_channel_id,whatsapp_channel_id,wa_method').eq('id', businessId).maybeSingle();
    if (error || !business || business.assigned_channel_id || business.whatsapp_channel_id
        || !isLegacyUnboundMethod(business.wa_method) || !await this.hasNoDedicatedChannel(businessId)) return null;
    // Some older callers used NG as their last resort regardless of country.
    // Keep that legacy choice without promoting such a request to new NG routing.
    return this.getSharedChannelForCountry(country, false, legacy || business.country_code !== 'NG');
  }

  /**
   * Get the shared channel for a given country. Legacy country-based rider
   * operations use the same pre-existing sender cohort for prompt and completion.
   */
  async getSharedChannelForCountry(countryCode: CountryCode, strictReads = false, legacy = false): Promise<ResolvedChannel | null> {
    // Staging: every country uses the designated US number; a local number never wins.
    if (isStagingWhatsAppRouting()) return this.getStagingDesignatedSharedChannel(strictReads);

    const cacheKey = `shared:${countryCode}${legacy ? ':legacy' : ''}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.ts < CACHE_TTL) {
      if (!cached.data) return null;
      return { channel: cached.data, sender: this.buildSender(cached.data) };
    }

    const { data, error } = countryCode === 'NG' && !legacy
      ? await loadPreferredSharedChannel<ChannelRecord>(this.supabase, countryCode, '*')
      : await this.supabase.from('whatsapp_channels').select('*')
        .eq('country_code', countryCode).eq('channel_type', 'shared').eq('is_active', true)
        .eq('shared_routing_priority', LEGACY_SHARED_ROUTING_PRIORITY).limit(1).maybeSingle();
    if (strictReads && error) throw new Error('Shared channel lookup unavailable.');

    const record = data as ChannelRecord | null;
    if (legacy && countryCode === 'NG' && record && (record.connection_status !== 'active' || record.business_id)) {
      this.cacheSet(cacheKey, null);
      return null;
    }
    this.cacheSet(cacheKey, record);

    if (!record) return null;
    return this.buildResolved(record);
  }

  /** Staging only: the designated shared number, or null (fail closed) if it is not usable. */
  private async getStagingDesignatedSharedChannel(strictReads = false): Promise<ResolvedChannel | null> {
    const cacheKey = 'shared:staging-designated';
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.ts < CACHE_TTL) {
      if (!cached.data) return null;
      return { channel: cached.data, sender: this.buildSender(cached.data) };
    }

    const { data, error } = await this.supabase
      .from('whatsapp_channels')
      .select('*')
      .eq('id', STAGING_SHARED_WHATSAPP_CHANNEL.id)
      .maybeSingle();
    if (strictReads && error) throw new Error('Shared channel lookup unavailable.');

    const record = data as ChannelRecord | null;
    const problem = stagingDesignatedChannelProblem(record);
    if (problem || !record) {
      logger.error('[CHANNEL] Staging designated WhatsApp number unavailable', { problem });
      this.cacheSet(cacheKey, null);
      return null;
    }
    this.cacheSet(cacheKey, record);
    return this.buildResolved(record);
  }
}
