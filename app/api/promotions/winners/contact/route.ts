import { logger } from '@/lib/logger';
import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapabilityWithRole } from '@/lib/capabilities/api-guard';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { normalizeMetaCategory } from '@/lib/bot/automation/sealed-rule-actions';
import { stripPlus } from '@/lib/utils/phone';
import { MetaApiError } from '@/lib/channels/meta-api-error';

const WINNER_TEMPLATE_NAME = 'promo_winner_status_v1';
const WINNER_TEMPLATE_LANGUAGE = 'en_US';
const RATE_LIMIT_MINUTES = 10;

/**
 * POST /api/promotions/winners/contact
 *
 * Send a winner notification template to a promo winner's WhatsApp number.
 * Only owner/admin/manager can trigger. Phone is never returned in the response.
 * Rate-limited to one contact per redemption per 10 minutes.
 */
export async function POST(request: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const service = createServiceClient();
  const { businessId, campaignId, redemptionId } = body as {
    businessId?: string; campaignId?: string; redemptionId?: string;
  };

  if (!businessId || !campaignId || !redemptionId) {
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
  }

  // Owner/admin/manager only
  const guard = await requireCapabilityWithRole(service, {
    businessId, userId: user.id, capability: 'promo_verification', action: 'manage_existing',
    allowedRoles: ['owner', 'admin', 'manager'],
  });
  if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });

  // Fetch winner redemption with phone (server-side only, never returned)
  const { data: redemption } = await service
    .from('promo_redemptions')
    .select('id, phone_e164, claim_reference, promo_code_id')
    .eq('id', redemptionId)
    .eq('campaign_id', campaignId)
    .eq('business_id', businessId)
    .eq('outcome', 'winner')
    .maybeSingle();

  if (!redemption) {
    return NextResponse.json({ error: 'Winner not found' }, { status: 404 });
  }

  // Fetch business name
  const { data: bizRecord } = await service
    .from('businesses')
    .select('name')
    .eq('id', businessId)
    .maybeSingle();
  const businessName = bizRecord?.name || 'Business';

  // Fetch campaign name
  const { data: campaign } = await service
    .from('promo_campaigns')
    .select('name')
    .eq('id', campaignId)
    .maybeSingle();
  const campaignName = campaign?.name || 'Promotion';

  // Fetch prize name via code -> prize_id
  let prizeName = 'Prize';
  if (redemption.promo_code_id) {
    const { data: codeRow } = await service
      .from('promo_campaign_codes')
      .select('prize_id')
      .eq('id', redemption.promo_code_id)
      .maybeSingle();
    if (codeRow?.prize_id) {
      const { data: prize } = await service
        .from('promo_prizes')
        .select('name')
        .eq('id', codeRow.prize_id)
        .maybeSingle();
      if (prize?.name) prizeName = prize.name;
    }
  }

  const claimReference = redemption.claim_reference || 'N/A';

  // Resolve WhatsApp channel
  const resolver = new ChannelResolver(service);
  const resolved = await resolver.resolveByBusinessId(businessId);

  if (!resolved?.sender || !resolved.sender.sendTemplate) {
    logger.error('[PROMO-CONTACT] No template-capable WhatsApp channel for business', businessId);
    return NextResponse.json({ error: 'WhatsApp template delivery unavailable for this business' }, { status: 503 });
  }

  // Check template readiness on resolved WABA
  const meta = resolved.cloud;
  if (!meta) {
    return NextResponse.json({
      error: 'template_not_ready',
      message: 'WhatsApp channel does not support template management.',
    }, { status: 503 });
  }

  // #1710: the send names the approved template's own Meta category (the send guard refuses none).
  let templateCategory: ReturnType<typeof normalizeMetaCategory> = null;
  try {
    const existing = await meta.getTemplates();
    const template = (existing.data || []).find(
      (t: { name: string; language: string; status?: string }) =>
        t.name === WINNER_TEMPLATE_NAME && t.language === WINNER_TEMPLATE_LANGUAGE,
    );
    templateCategory = template?.category ? normalizeMetaCategory(template.category) : null;

    if (!template || template.status !== 'APPROVED') {
      return NextResponse.json({
        error: 'template_not_ready',
        message: 'Winner contact template pending approval. This feature will be available once the template is approved.',
      }, { status: 503 });
    }
  } catch (err) {
    logger.error('[PROMO-CONTACT] Template status check failed:', err);
    return NextResponse.json({
      error: 'template_not_ready',
      message: 'Could not verify template status.',
    }, { status: 503 });
  }

  // Claim-before-send: atomic RPC locks redemption + checks cooldown + inserts pending row
  const { data: claimResult, error: claimRpcError } = await service.rpc('claim_winner_contact_send', {
    p_redemption_id: redemptionId,
    p_business_id: businessId,
    p_campaign_id: campaignId,
    p_actor_id: user.id,
    p_template_name: WINNER_TEMPLATE_NAME,
  });

  if (claimRpcError) {
    logger.error('[PROMO-CONTACT] Claim RPC error:', claimRpcError);
    return NextResponse.json({ error: 'Contact claim failed' }, { status: 500 });
  }

  if (!claimResult?.success) {
    if (claimResult?.reason === 'cooldown') {
      return NextResponse.json({
        error: 'rate_limited',
        message: 'Winner was contacted recently. Please wait before contacting again.',
      }, { status: 429 });
    }
    return NextResponse.json({ error: 'Failed to initiate winner contact.' }, { status: 500 });
  }

  const contactId = claimResult.contact_id;

  // Send template message — noRetry: delivery-critical promo send
  let messageId: string | undefined;
  try {
    const phone = stripPlus(redemption.phone_e164);
    const result = await resolved.sender.sendTemplate({
      messageCategory: templateCategory ?? undefined,
      to: phone,
      templateName: WINNER_TEMPLATE_NAME,
      templateParams: [businessName, campaignName, prizeName, claimReference],
      noRetry: true,
    });
    messageId = result?.messageId;
  } catch (err) {
    // Classify: 4xx MetaApiError = definite rejection, everything else = ambiguous
    const isDefiniteRejection = err instanceof MetaApiError && err.httpStatus >= 400 && err.httpStatus < 500;
    if (isDefiniteRejection) {
      logger.error('[PROMO-CONTACT] WhatsApp template rejected (4xx):', err);
      // Definite failure — finalize as failed (allows future retry after cooldown)
      await service.rpc('finalize_winner_contact_send', {
        p_contact_id: contactId, p_status: 'failed', p_provider_message_id: null,
      });
      return NextResponse.json({ error: 'Failed to send winner notification. Please try again.' }, { status: 503 });
    }
    // Ambiguous: network/timeout/5xx — Meta may have accepted the message
    // Leave claim as pending (cooldown-protected, prevents duplicate send)
    logger.error('[PROMO-CONTACT] Ambiguous provider error — claim stays pending:', err);
    return NextResponse.json({ error: 'Winner notification delivery uncertain. Please wait and try again.' }, { status: 502 });
  }

  if (!messageId) {
    // No WAMID = ambiguous provider outcome (Meta may have accepted/sent the message).
    // Do NOT finalize as 'failed' — leave the claim as 'pending' so it remains
    // cooldown-eligible and prevents an immediate duplicate send.
    return NextResponse.json({ error: 'Send succeeded but no provider message ID received' }, { status: 502 });
  }

  // Finalize with WAMID
  const { data: finalizeResult, error: finalizeError } = await service.rpc('finalize_winner_contact_send', {
    p_contact_id: contactId, p_status: 'sent', p_provider_message_id: messageId,
  });

  if (finalizeError || !finalizeResult?.success) {
    logger.error('[PROMO-CONTACT] Finalization failed:', finalizeError || finalizeResult);
    return NextResponse.json({ error: 'Send tracking failed' }, { status: 500 });
  }

  // Never return phone in response
  return NextResponse.json({ sent: true });
}
