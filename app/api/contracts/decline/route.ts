import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { notifyOwnerGeneric } from '@/lib/bot/flows/shared/notify-owner';
import { createNotification } from '@/lib/bot/flows/shared/notifications';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

export async function POST(request: NextRequest) {
  const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'contract-decline'), 10, 60_000);
  if (rateLimit) return rateLimit;

  try {
    const body = await request.json();
    const { token, reason } = body;

    if (!token) {
      return NextResponse.json({ error: 'token is required' }, { status: 400 });
    }

    const supabase = createServiceClient();

    // Check single-signer contracts first
    let contract = null as { id: string; status: string; token_expires_at: string; business_id: string; title: string; signer_name: string; signer_phone: string } | null;
    let isMultiSigner = false;
    let signerId: string | null = null;

    const { data: singleContract } = await supabase
      .from('contracts')
      .select('id, status, token_expires_at, business_id, title, signer_name, signer_phone')
      .eq('token', token)
      .maybeSingle();

    if (singleContract) {
      contract = singleContract;
    } else {
      // Check multi-signer contracts
      const { data: signer } = await supabase
        .from('contract_signers')
        .select('id, contract_id, status, token_expires_at, signer_name, signer_phone')
        .eq('token', token)
        .maybeSingle();

      if (signer) {
        isMultiSigner = true;
        signerId = signer.id;
        const { data: parentContract } = await supabase
          .from('contracts')
          .select('id, status, business_id, title')
          .eq('id', signer.contract_id)
          .single();

        if (parentContract) {
          contract = {
            ...parentContract,
            token_expires_at: signer.token_expires_at,
            signer_name: signer.signer_name,
            signer_phone: signer.signer_phone,
            status: signer.status,
          };
        }
      }
    }

    if (!contract) {
      return NextResponse.json({ error: 'Contract not found' }, { status: 404 });
    }

    if (contract.status !== 'pending') {
      return NextResponse.json({ error: 'This document can no longer be declined' }, { status: 410 });
    }

    if (new Date(contract.token_expires_at) < new Date()) {
      if (isMultiSigner && signerId) {
        await supabase.from('contract_signers').update({ status: 'expired' }).eq('id', signerId);
      } else {
        await supabase.from('contracts').update({ status: 'expired' }).eq('id', contract.id);
      }
      return NextResponse.json({ error: 'This signing link has expired' }, { status: 410 });
    }

    // Update the correct table
    if (isMultiSigner && signerId) {
      const { error: updateError } = await supabase
        .from('contract_signers')
        .update({
          status: 'declined',
          declined_at: new Date().toISOString(),
          decline_reason: reason || null,
        })
        .eq('id', signerId);
      if (updateError) {
        return NextResponse.json({ error: 'Failed to decline' }, { status: 500 });
      }
      // Also mark parent contract as declined
      await supabase.from('contracts').update({ status: 'declined', declined_at: new Date().toISOString(), decline_reason: reason || null }).eq('id', contract.id);
    } else {
      const { error: updateError } = await supabase
        .from('contracts')
        .update({
          status: 'declined',
          declined_at: new Date().toISOString(),
          decline_reason: reason || null,
        })
        .eq('id', contract.id);
      if (updateError) {
        return NextResponse.json({ error: 'Failed to decline' }, { status: 500 });
      }
    }



    // Notify business owner: email + dashboard only, no WhatsApp (#1193 Q17 = A, Owner 2026-11-29).
    try {
      const signerLabel = contract.signer_name || 'The signer';
      const reasonText = reason ? ` Reason: ${reason}` : '';
      const ownerMsg = `${signerLabel} has declined "${contract.title}".${reasonText}`;
      await createNotification(supabase, { businessId: contract.business_id, type: 'contract_declined', channel: 'system',
        subject: 'Contract declined', body: ownerMsg, metadata: { contract_id: contract.id } });
      await notifyOwnerGeneric({ supabase, businessId: contract.business_id, subject: `Contract declined — ${contract.title}`,
        emailHtml: `<p>${escapeHtml(ownerMsg)}</p>`, whatsappText: ownerMsg });
    } catch (msgErr) {
      logger.warn('Failed to send decline notification to owner:', msgErr);
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    logger.error('contracts/decline error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
