import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { MetaCloudService, type CreateTemplateInput } from '@/lib/channels/meta-cloud';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { channelAccessToken, isOwnNumber } from '@/lib/channels/channel-key';
import { logger } from '@/lib/logger';
import { observeTemplateReadiness, readCompleteTemplateInventory } from '@/lib/channels/template-inventory';

// Shared admin-origin allowlist (includes admin-staging; unknown origins get no valid header).
const corsHeaders = (origin?: string | null) => adminCorsHeaders(origin, 'GET, POST, DELETE, OPTIONS');

export async function OPTIONS(request: NextRequest) {
  return NextResponse.json({}, { headers: corsHeaders(request.headers.get('origin')) });
}

function jsonWithCors(body: unknown, init?: { status?: number }, origin?: string | null) {
  return NextResponse.json(body, { ...init, headers: corsHeaders(origin) });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const BUSINESS_BINDING_FIELDS = 'id,status,assigned_channel_id,whatsapp_channel_id,wa_method';
const CHANNEL_BINDING_FIELDS = 'id,business_id,provider,channel_type,connection_method,connection_status,is_active,waba_id,phone_number_id,meta_access_token,meta_token_expires_at';
const INVENTORY_TIMEOUT_MS = 20_000;
const META_ID_RE = /^[1-9]\d{0,31}$/;

type BusinessBinding = {
  id: string;
  status: string;
  assigned_channel_id?: string | null;
  whatsapp_channel_id?: string | null;
  wa_method?: string | null;
};
type ChannelBinding = {
  id: string;
  business_id: string;
  provider: string;
  channel_type: string;
  connection_method: string | null;
  connection_status: string | null;
  is_active: boolean;
  waba_id: string | null;
  phone_number_id: string | null;
  meta_access_token: string | null;
  meta_token_expires_at: string | null;
};

function currentDedicatedBinding(business: BusinessBinding, channel: ChannelBinding): channel is ChannelBinding & { waba_id: string; phone_number_id: string } {
  const assigned = business.assigned_channel_id || business.whatsapp_channel_id;
  return channel.business_id === business.id && channel.provider === 'meta_cloud'
    && channel.channel_type === 'dedicated' && channel.is_active && channel.connection_status === 'active'
    && Boolean(channel.id && channel.waba_id && channel.phone_number_id
      && META_ID_RE.test(channel.waba_id) && META_ID_RE.test(channel.phone_number_id))
    && (!assigned || assigned === channel.id)
    && (!channel.meta_token_expires_at || Date.parse(channel.meta_token_expires_at) > Date.now());
}

/** A hosted channel can use only the platform credential bound to its exact account. */
function boundHostedCredential(channel: ChannelBinding): string | null {
  const token = process.env.META_CLOUD_ACCESS_TOKEN?.trim();
  const account = process.env.META_CLOUD_WABA_ID;
  if (channel.connection_method !== 'waaiio_hosted' || channel.meta_access_token
    || !token || !account || !META_ID_RE.test(account) || channel.waba_id !== account) return null;
  return token;
}

function sameBusiness(before: BusinessBinding, after: BusinessBinding): boolean {
  return before.id === after.id && before.status === after.status
    && before.assigned_channel_id === after.assigned_channel_id && before.whatsapp_channel_id === after.whatsapp_channel_id
    && before.wa_method === after.wa_method;
}

function sameChannel(before: ChannelBinding, after: ChannelBinding): boolean {
  return before.id === after.id && before.business_id === after.business_id && before.provider === after.provider
    && before.channel_type === after.channel_type && before.connection_method === after.connection_method
    && before.connection_status === after.connection_status && before.is_active === after.is_active
    && before.waba_id === after.waba_id && before.phone_number_id === after.phone_number_id
    && before.meta_access_token === after.meta_access_token && before.meta_token_expires_at === after.meta_token_expires_at;
}

/**
 * GET /api/whatsapp/templates?business_id=xxx
 *
 * Two authorized paths:
 * 1. Platform admin (no business_id) → manages shared WABA templates
 * 2. Business owner (with business_id) → reads their dedicated channel templates
 *
 * An owner without a dedicated channel gets the shared WABA read-only view.
 * This is the only path where an ordinary user may observe shared templates.
 */
export async function GET(request: NextRequest) {
  const origin = request.headers.get('origin');
  try {
    const { searchParams } = new URL(request.url);
    const businessId = searchParams.get('business_id');

    // ── Path 1: Business owner reading templates ──
    if (businessId) {
      if (!UUID_RE.test(businessId)) {
        return jsonWithCors({ message: 'Invalid business_id' }, { status: 400 }, origin);
      }

      // Authenticate via cookie session
      const supabase = await createClient();
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        return jsonWithCors({ message: 'Unauthorized' }, { status: 401 }, origin);
      }

      // Verify business ownership
      const { data: business, error: bizError } = await supabase
        .from('businesses')
        .select(BUSINESS_BINDING_FIELDS)
        .eq('id', businessId)
        .eq('owner_id', user.id)
        .maybeSingle();

      if (bizError) {
        logger.error('[TEMPLATES] GET ownership check failed');
        return jsonWithCors({ message: 'Authorization check failed' }, { status: 500 }, origin);
      }
      if (!business) {
        return jsonWithCors({ message: 'Forbidden' }, { status: 403 }, origin);
      }
      if (business.status === 'suspended') {
        return jsonWithCors({ message: 'Business is suspended' }, { status: 403 }, origin);
      }

      // Look up dedicated channel
      const service = createServiceClient();
      const readChannels = () => service.from('whatsapp_channels')
        .select(CHANNEL_BINDING_FIELDS)
        .eq('business_id', businessId)
        .eq('provider', 'meta_cloud')
        .eq('channel_type', 'dedicated')
        .eq('is_active', true)
        .limit(2);
      const { data: channels, error: channelError } = await readChannels();
      if (channelError || !Array.isArray(channels)) {
        logger.error('[TEMPLATES] GET channel lookup failed');
        return jsonWithCors({ message: 'Failed to look up channel' }, { status: 500 }, origin);
      }
      if (channels.length > 1) {
        return jsonWithCors({ message: 'Connected number could not be verified' }, { status: 409 }, origin);
      }
      const channel = channels[0] as ChannelBinding | undefined;
      const hostedCredential = channel ? boundHostedCredential(channel) : null;
      // Preserve the existing shared/default view for shops without their own
      // credential or an exact hosted platform binding. An installed own
      // number must never fall back to Waaiio's key.
      if (!channel || (!channel.meta_access_token && !isOwnNumber(channel) && !hostedCredential)) {
        if (!channel) {
          const assigned = business.assigned_channel_id || business.whatsapp_channel_id;
          if (assigned) {
            // A transfer shop may intentionally be assigned a shared number.
            // The shared row is transport, not tenant authority: any stale
            // business_id on it must not be treated as an owned channel.
            const { data: pointer, error: pointerError } = await service.from('whatsapp_channels')
              .select('channel_type,connection_status')
              .eq('id', assigned)
              .eq('provider', 'meta_cloud')
              .eq('is_active', true)
              .maybeSingle();
            if (pointerError || !pointer || pointer.channel_type !== 'shared' || pointer.connection_status !== 'active') {
              return jsonWithCors({ message: 'Connected number could not be verified' }, { status: 409 }, origin);
            }
          } else if (business.wa_method === 'transfer') {
            return jsonWithCors({ message: 'Connected number could not be verified' }, { status: 409 }, origin);
          }
        }
        const result = await new MetaCloudService().getTemplates();
        return jsonWithCors({ ...result, inventoryScope: 'shared_default' }, undefined, origin);
      }
      if (!currentDedicatedBinding(business, channel)) {
        return jsonWithCors({ message: 'Connected number could not be verified' }, { status: 409 }, origin);
      }
      const accessToken = hostedCredential || channelAccessToken(channel);
      if (!accessToken) {
        logger.error('[TEMPLATES] GET channel key unusable');
        return jsonWithCors({ message: 'Failed to look up channel' }, { status: 500 }, origin);
      }
      const meta = new MetaCloudService({ accessToken, phoneNumberId: channel.phone_number_id, wabaId: channel.waba_id });
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(INVENTORY_TIMEOUT_MS)]);
      let data: Awaited<ReturnType<typeof readCompleteTemplateInventory>>;
      try {
        data = await readCompleteTemplateInventory(meta, signal);
      } catch {
        logger.warn('[TEMPLATES] Dedicated inventory could not be verified');
        return jsonWithCors({ message: 'Unable to verify templates for this connected number. Please try again.' }, { status: 502 }, origin);
      }

      // A number can move while Meta is being read. Return its inventory only
      // if the owner, current binding and exact credential source still agree.
      const { data: freshBusiness, error: freshBusinessError } = await supabase
        .from('businesses')
        .select(BUSINESS_BINDING_FIELDS)
        .eq('id', businessId)
        .eq('owner_id', user.id)
        .maybeSingle();
      const { data: freshChannels, error: freshChannelError } = await readChannels();
      const freshChannel = freshChannels?.[0] as ChannelBinding | undefined;
      if (signal.aborted || freshBusinessError || freshChannelError || !freshBusiness || !freshChannel
        || freshChannels?.length !== 1 || !sameBusiness(business, freshBusiness)
        || !sameChannel(channel, freshChannel) || !currentDedicatedBinding(freshBusiness, freshChannel)
        || (hostedCredential !== null && boundHostedCredential(freshChannel) !== hostedCredential)) {
        return jsonWithCors({ message: 'Connected number changed or could not be verified. Please try again.' }, { status: 409 }, origin);
      }
      return jsonWithCors({ data, inventoryScope: 'dedicated', readiness: observeTemplateReadiness(data) }, undefined, origin);
    }

    // ── Path 2: Platform admin managing shared WABA ──
    const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
    if (!admin) {
      return jsonWithCors({ message: 'Forbidden: platform admin required' }, { status: 403 }, origin);
    }

    const meta = new MetaCloudService();
    const result = await meta.getTemplates();
    return jsonWithCors(result, undefined, origin);
  } catch {
    logger.error('[TEMPLATES] GET failed');
    return jsonWithCors({ message: 'Internal server error' }, { status: 500 }, origin);
  }
}

/**
 * POST /api/whatsapp/templates
 *
 * Platform admin only. Creates templates on the shared WABA.
 * Business owners use POST /api/whatsapp/templates/provision instead.
 */
export async function POST(request: NextRequest) {
  const origin = request.headers.get('origin');
  try {
    // Platform admin required for all template creation via this route
    const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
    if (!admin) {
      return jsonWithCors({ message: 'Forbidden: platform admin required' }, { status: 403 }, origin);
    }

    const body = await request.json();
    const { template } = body as { template: CreateTemplateInput };

    if (!template?.name || !template?.language || !template?.category || !template?.components?.length) {
      return jsonWithCors({ message: 'Missing required template fields: name, language, category, components' }, { status: 400 }, origin);
    }

    if (!/^[a-z][a-z0-9_]*$/.test(template.name) || template.name.length > 512) {
      return jsonWithCors({ message: 'Template name must be lowercase letters, numbers, and underscores only' }, { status: 400 }, origin);
    }

    const meta = new MetaCloudService();
    const result = await meta.createTemplate(template);
    return jsonWithCors(result, undefined, origin);
  } catch (error) {
    logger.error('[TEMPLATES] POST error:', error);
    return jsonWithCors({ message: 'Internal server error' }, { status: 500 }, origin);
  }
}

/**
 * DELETE /api/whatsapp/templates?name=xxx
 *
 * Platform admin only. Deletes templates from the shared WABA.
 */
export async function DELETE(request: NextRequest) {
  const origin = request.headers.get('origin');
  try {
    // Platform admin required for all template deletion via this route
    const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
    if (!admin) {
      return jsonWithCors({ message: 'Forbidden: platform admin required' }, { status: 403 }, origin);
    }

    const { searchParams } = new URL(request.url);
    const name = searchParams.get('name');

    if (!name) {
      return jsonWithCors({ message: 'Template name is required' }, { status: 400 }, origin);
    }

    const meta = new MetaCloudService();
    const result = await meta.deleteTemplate(name);
    return jsonWithCors(result, undefined, origin);
  } catch (error) {
    logger.error('[TEMPLATES] DELETE error:', error);
    return jsonWithCors({ message: 'Internal server error' }, { status: 500 }, origin);
  }
}
