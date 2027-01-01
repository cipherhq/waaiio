import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { templateCategory } from '@/lib/channels/send-with-template';
import { logger } from '@/lib/logger';

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { contract_id } = body;

    if (!contract_id) {
      return NextResponse.json({ error: 'contract_id is required' }, { status: 400 });
    }

    const service = createServiceClient();

    const { data: contract, error } = await service
      .from('contracts')
      .select('id, business_id, title, signer_phone, signer_name, status')
      .eq('id', contract_id)
      .single();

    if (error || !contract) {
      return NextResponse.json({ error: 'Contract not found' }, { status: 404 });
    }

    // Verify user owns the business
    const { data: biz } = await supabase
      .from('businesses')
      .select('id, name, owner_id, country_code')
      .eq('id', contract.business_id)
      .single();

    if (!biz || biz.owner_id !== user.id) {
      return NextResponse.json({ error: 'Business not found' }, { status: 403 });
    }

    if (contract.status !== 'pending') {
      return NextResponse.json({ error: 'Only pending contracts can be revoked' }, { status: 400 });
    }

    const { error: updateError } = await service
      .from('contracts')
      .update({ status: 'revoked' })
      .eq('id', contract.id);

    if (updateError) {
      logger.error('Failed to revoke contract:', updateError);
      return NextResponse.json({ error: 'Failed to revoke contract' }, { status: 500 });
    }

    // Notify signer via WhatsApp
    if (contract.signer_phone) {
      try {
        const message = `The document "${contract.title}" from ${biz.name} has been cancelled.`;
        const phone = contract.signer_phone.replace(/\D/g, '');

        const resolver = new ChannelResolver(service);
        const resolved =
          (await resolver.resolveByBusinessId(contract.business_id)) ||
          (await resolver.getSharedChannelForUnassignedBusiness(contract.business_id, biz.country_code || 'NG'));

        let sent = false;
        if (resolved) {
          // Try template first (revoke can be days after signing request)
          // #1710: the template goes only with its Meta category (the send guard refuses one without it).
          const category = resolved.sender.sendTemplate ? await templateCategory(resolved.cloud, 'document_signature_request') : null;
          if (resolved.sender.sendTemplate && category) {
            try {
              const r = await resolved.sender.sendTemplate({ messageCategory: category, to: phone, templateName: 'document_signature_request', templateParams: [biz.name || 'Business', contract.title || 'Document', 'This document has been voided.'] });
              sent = r.success !== false;
            } catch { /* template failed */ }
          }
          if (!sent) {
            try {
              const result = await resolved.sender.sendText({ messageCategory: 'service', to: phone, text: message });
              sent = result.success !== false;
            } catch (chErr) {
              logger.warn('Channel send failed for revoke notification:', chErr);
            }
          }
        }
      } catch (msgErr) {
        logger.warn('Failed to send revoke notification:', msgErr);
      }
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    logger.error('contracts/revoke error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
