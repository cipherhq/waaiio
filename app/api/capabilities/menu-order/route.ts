import { createHash } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { getConfiguredCapabilities } from '@/lib/capabilities/service';
import { getLegacyDefaultCapabilities, withLegacyPublicCapabilities } from '@/lib/capabilities/legacy-defaults';
import { getEffectiveCapabilities } from '@/lib/capabilities/policy';
import { getResolvedTierRequirements } from '@/lib/capabilities/tier-requirements';
import { getCapabilityLabel } from '@/lib/capabilities/labels';
import { isSelfServiceCapabilityId } from '@/lib/capabilities/types';
import { resolveFeatureTrialEndsAt } from '@/lib/trial-status';
import { resolveCustomerBotCapabilities } from '@/lib/genuine/bot-menu';
import { loadCapabilityMenuData } from '@/lib/bot/capability-menu-data';
import { applyMenuOrder, readMenuOrder } from '@/lib/bot/capability-menu-order';
import { FLOW_START_PREFIX } from '@/lib/bot/custom-flow/menu';
import { BusinessMetadataConflictError, mergeBusinessMetadata } from '@/lib/business-metadata/merge';
import { EnrollmentError, mutationBody, uuid } from '@/lib/merchant-notifications/enrollment';
import { getRateLimitKey, rateLimitResponseAsync } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

const KEY = 'bot_menu_order';

function revision(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
}

async function handle(request: NextRequest, write: boolean) {
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'bot-menu-order'), 60, 60_000);
    if (rateLimit) return rateLimit;

    const body = write ? await mutationBody(request) : undefined;
    const businessId = uuid(body ? body.businessId : request.nextUrl.searchParams.get('businessId'));
    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
    if (auth instanceof NextResponse) return auth;
    const { service, user } = auth;
    const { data: business, error } = await service.from('businesses')
      .select('id, category, country_code, subscription_tier, status, metadata')
      .eq('id', businessId).eq('owner_id', user.id).maybeSingle();
    if (error) throw error;
    if (!business) throw new EnrollmentError('Business not found.', 404);
    if (business.status === 'suspended') throw new EnrollmentError('Business suspended.', 403);

    const [configured, overrides, trialEndsAt] = await Promise.all([
      getConfiguredCapabilities(service, businessId),
      service.from('capability_overrides').select('capability').eq('business_id', businessId),
      resolveFeatureTrialEndsAt(service, businessId, true),
    ]);
    if (!configured.ok || overrides.error) throw new Error('Capability settings unavailable.');
    // S10: per-country tier map (inert until an Owner save sets plan_features; else the built-in constant).
    const tierRequirements = await getResolvedTierRequirements(business.country_code, { useServiceClient: true });
    const { effective } = getEffectiveCapabilities({
      configuredCapabilities: withLegacyPublicCapabilities(configured.rows, getLegacyDefaultCapabilities(business.category)),
      overrides: (overrides.data ?? []).map(row => row.capability),
      tier: business.subscription_tier,
      trialEndsAt,
      tierRequirements,
    });
    const capabilities = await resolveCustomerBotCapabilities(service, effective);
    const { userFacing, customLabels, customFlows, unavailable } = await loadCapabilityMenuData(service, capabilities, businessId, business.country_code, true);
    const nativeItems = userFacing.filter(isSelfServiceCapabilityId).map(capability => ({
      id: `cap_${capability}`,
      kind: 'capability' as const,
      capability,
      title: getCapabilityLabel(capability, business.category, customLabels[capability]),
      defaultLabel: getCapabilityLabel(capability, business.category),
      customLabel: customLabels[capability] ?? null,
    }));
    const items = [...nativeItems, ...customFlows.map(flow => ({
      id: `${FLOW_START_PREFIX}${flow.id}`, kind: 'custom_flow' as const, title: flow.name,
    }))];
    const unavailableItems = unavailable.filter(isSelfServiceCapabilityId).map(capability => ({
      id: `cap_${capability}`, title: getCapabilityLabel(capability, business.category, customLabels[capability]),
    }));
    const stored = business.metadata?.[KEY];
    const currentRevision = revision(stored);
    if (!body) return NextResponse.json({ items: applyMenuOrder(items, readMenuOrder(stored)), unavailable: unavailableItems, revision: currentRevision });

    const order = readMenuOrder(body.order);
    if (!order || typeof body.revision !== 'string') throw new EnrollmentError('Invalid menu order.');
    if (body.revision !== currentRevision || order.length !== items.length || !items.every(item => order.includes(item.id))) {
      throw new BusinessMetadataConflictError();
    }
    const saved = await mergeBusinessMetadata(service, businessId, current => {
      if (revision(current[KEY]) !== currentRevision) throw new BusinessMetadataConflictError();
      return { set: { [KEY]: order } };
    }, { ownerId: user.id });
    if (!saved) throw new BusinessMetadataConflictError();
    return NextResponse.json({ items: applyMenuOrder(items, order), unavailable: unavailableItems, revision: revision(saved[KEY]) });
  } catch (error) {
    if (error instanceof EnrollmentError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof BusinessMetadataConflictError) return NextResponse.json({ error: 'Menu changed. Reload and try again.' }, { status: 409 });
    logger.error('[BOT-MENU-ORDER] request failed', { message: error instanceof Error ? error.message : String(error) });
    return NextResponse.json({ error: 'Could not load or save menu order. Please try again.' }, { status: 503 });
  }
}

export function GET(request: NextRequest) { return handle(request, false); }
export function POST(request: NextRequest) { return handle(request, true); }
