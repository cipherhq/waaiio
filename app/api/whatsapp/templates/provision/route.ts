import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { MetaCloudService } from '@/lib/channels/meta-cloud';
import { CAPABILITIES } from '@/lib/capabilities/types';
import { REQUIRED_TEMPLATES } from '@/lib/channels/capability-template-definitions';
import { provisionOrderStatus } from '@/lib/channels/order-status-provision';
import { isWithheldTemplateName, readWithheldTemplateInventory, withheldTemplateResult } from '@/lib/channels/template-creation-eligibility';
import { channelAccessToken, isOwnNumber } from '@/lib/channels/channel-key';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

const VALID_CAPABILITY_IDS = new Set<string>(CAPABILITIES.map(c => c.id));

/**
 * POST /api/whatsapp/templates/provision
 *
 * Auto-provisions required WhatsApp message templates on a business's WABA
 * when they enable capabilities that need them (e.g. WhatsApp Sign).
 *
 * Body: { business_id: string, capability: string }
 */

/** Template statuses that indicate readiness for use. */
const READY_STATUSES = new Set(['APPROVED']);
/** Template statuses that should NOT be recreated (waiting for Meta review). */
const PENDING_STATUSES = new Set(['PENDING']);

export async function POST(request: NextRequest) {
  const deadline = Date.now() + 20_000;
  try {
    // 1. Authenticate
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    // 2. Parse and validate request
    let body: { business_id?: unknown; capability?: unknown };
    try { body = await request.json(); } catch {
      return NextResponse.json({ message: 'Invalid request body' }, { status: 400 });
    }

    const { business_id, capability } = body;

    if (!business_id || typeof business_id !== 'string') {
      return NextResponse.json({ message: 'Missing or invalid business_id' }, { status: 400 });
    }
    if (!capability || typeof capability !== 'string') {
      return NextResponse.json({ message: 'Missing or invalid capability' }, { status: 400 });
    }

    // 3. Validate business_id format (UUID)
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_RE.test(business_id)) {
      return NextResponse.json({ message: 'Invalid business_id format' }, { status: 400 });
    }

    // 4. Validate capability against canonical registry
    if (!VALID_CAPABILITY_IDS.has(capability)) {
      return NextResponse.json({ message: 'Unknown capability' }, { status: 400 });
    }

    // 5. Check if this capability has templates to provision (valid cap, just no templates)
    const templateDefs = REQUIRED_TEMPLATES[capability];
    if (!templateDefs?.length) {
      return NextResponse.json({ message: 'No template provisioning needed', provisioned: false });
    }

    // 5. Verify business ownership using authenticated context (RLS-aware)
    // This is the SECURITY BOUNDARY — must occur BEFORE any service-role operation.
    const { data: business, error: bizError } = await supabase
      .from('businesses')
      .select('id, status')
      .eq('id', business_id)
      .eq('owner_id', user.id)
      .maybeSingle();

    if (bizError) {
      // Fail closed on authorization lookup error
      logger.error('[PROVISION] Business authorization lookup failed:', bizError.message);
      return NextResponse.json({ message: 'Authorization check failed' }, { status: 500 });
    }

    if (!business) {
      // User is authenticated but NOT authorized for this business
      logger.warn(`[PROVISION] Denied: user=${user.id} business=${business_id} reason=not_owner`);
      return NextResponse.json({ message: 'Forbidden' }, { status: 403 });
    }

    // 6. Validate business status
    if (business.status === 'suspended') {
      return NextResponse.json({ message: 'Business is suspended' }, { status: 403 });
    }

    // ─── AUTHORIZATION PASSED ───
    // Only AFTER proving ownership may we use service-role for privileged channel data.

    const service = createServiceClient();
    const { data: channel, error: channelError } = await service
      .from('whatsapp_channels')
      .select('id, waba_id, phone_number_id, meta_access_token, provider, channel_type, connection_method')
      .eq('business_id', business_id)
      .eq('provider', 'meta_cloud')
      .eq('is_active', true)
      .single();

    const withheld = templateDefs.filter(definition => isWithheldTemplateName(definition.name));
    const allWithheld = withheld.length === templateDefs.length;
    // Distinguish: no rows found (legitimate) vs database error (fail closed)
    if (!allWithheld && channelError && channelError.code !== 'PGRST116') {
      logger.error('[PROVISION] Channel lookup error:', channelError.message);
      return NextResponse.json({ message: 'Failed to look up channel' }, { status: 500 });
    }

    let withheldInventory: Awaited<ReturnType<typeof readWithheldTemplateInventory>> = null;
    if (withheld.length && channel && !channelError) {
      const readToken = channel.connection_method === 'waaiio_hosted'
        ? process.env.META_CLOUD_ACCESS_TOKEN
        : channelAccessToken(channel);
      if (readToken && channel.waba_id) {
        withheldInventory = await readWithheldTemplateInventory(channel.waba_id, readToken, {
          kind: 'dedicated', scope: { db: service, businessId: business_id, ownerId: user.id,
            channelId: channel.id, wabaId: channel.waba_id, phoneId: channel.phone_number_id, token: readToken,
            expectedStoredToken: channel.meta_access_token ?? undefined, deadline, signal: request.signal },
        });
      }
    }
    if (allWithheld) {
      return NextResponse.json({
        message: `Provisioned 0/${templateDefs.length} templates`,
        provisioned: false,
        results: withheld.map(definition => withheldTemplateResult(definition, withheldInventory)),
      });
    }

    if (!channel?.waba_id || (!channel.meta_access_token && !isOwnNumber(channel))) {
      // No dedicated channel — they'll use the shared WABA which already has the template
      return NextResponse.json({
        message: 'Business uses shared channel, no provisioning needed',
        provisioned: false,
        shared: true,
      });
    }

    const accessToken = channelAccessToken(channel);
    if (!accessToken) {
      logger.error('[PROVISION] Channel key unusable');
      return NextResponse.json({ message: 'Failed to look up channel' }, { status: 500 });
    }

    // Ordering uses the current account's exact compatible definition and ownership proof.
    // Other capability provisioning paths retain their existing behavior.
    if (capability === 'ordering') {
      const result = await provisionOrderStatus({ db: service, businessId: business_id, ownerId: user.id,
        channelId: channel.id, wabaId: channel.waba_id, phoneId: channel.phone_number_id, token: accessToken,
        expectedStoredToken: channel.meta_access_token, deadline, signal: request.signal });
      const created = result.action === 'created' ? 1 : 0;
      // Preserve the capability route's existing distinction between a ready or pending template and one needing attention.
      const action = result.action === 'skipped' && result.readiness === 'needs_attention' ? 'needs_attention' : result.action;
      return NextResponse.json({ message: `Provisioned ${created}/${templateDefs.length} templates`, provisioned: created > 0, results: [{ ...result, action }] });
    }

    const meta = new MetaCloudService({
      accessToken,
      phoneNumberId: '',
      wabaId: channel.waba_id,
    });

    // Fetch existing templates once — track status for readiness awareness
    const existing = await meta.getTemplates();
    const existingMap = new Map<string, string>();
    for (const t of (existing.data || [])) {
      existingMap.set(`${t.name}:${t.language}`, t.status || 'UNKNOWN');
    }

    const results: Array<{ name: string; status: string; action: string; readiness?: string }> = [];

    for (const templateDef of templateDefs) {
      if (isWithheldTemplateName(templateDef.name)) {
        results.push(withheldTemplateResult(templateDef, withheldInventory));
        continue;
      }
      const key = `${templateDef.name}:${templateDef.language}`;
      const existingStatus = existingMap.get(key);

      if (existingStatus) {
        if (READY_STATUSES.has(existingStatus) || PENDING_STATUSES.has(existingStatus)) {
          // APPROVED or PENDING — do not recreate
          results.push({ name: templateDef.name, status: existingStatus, action: 'skipped' });
          continue;
        }
        // REJECTED / PAUSED / DISABLED / unknown — report status, do not auto-delete
        // Destructive recreation requires explicit operator action, not incidental side-effect
        results.push({ name: templateDef.name, status: existingStatus, action: 'needs_attention' });
        continue;
      }

      try {
        const result = await meta.createTemplate({
          name: templateDef.name,
          language: templateDef.language,
          category: templateDef.category,
          components: templateDef.components as any,
          allow_category_change: true,
        });

        // Log success without exposing tokens
        logger.info(`[PROVISION] Created template "${templateDef.name}" on WABA ${channel.waba_id} for business ${business_id}, status=${result.status}`);
        results.push({ name: templateDef.name, status: result.status, action: 'created' });
      } catch (err) {
        // Log error safely — never include meta_access_token or raw provider response
        logger.withContext({ op: 'provision.create-template', ...safeLogErrorContext(err) }).error(`[PROVISION] Failed to create "${templateDef.name}" for business ${business_id}`);
        results.push({ name: templateDef.name, status: 'error', action: 'creation_failed' });
      }
    }

    const created = results.filter(r => r.action === 'created').length;

    return NextResponse.json({
      message: `Provisioned ${created}/${templateDefs.length} templates`,
      provisioned: created > 0,
      results,
    });
  } catch (error) {
    logger.withContext({ op: 'provision', ...safeLogErrorContext(error) }).error('[PROVISION] Error');
    return NextResponse.json(
      { message: 'Internal server error' },
      { status: 500 },
    );
  }
}
