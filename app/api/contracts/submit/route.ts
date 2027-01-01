import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { generateSignedContractPdf } from '@/lib/pdf/contract-pdf-generator';
import { appendSignatureToUploadedPdf } from '@/lib/pdf/append-signature';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { esc } from '@/lib/email/templates';
import { getPoweredByHtml, isBusinessWhiteLabel } from '@/lib/whitelabel';

function generateSigRef(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return `SIG-${code}`;
}

async function sendWhatsApp(
  supabase: ReturnType<typeof createServiceClient>,
  businessId: string,
  countryCode: string,
  phone: string,
  message: string,
) {
  const cleanPhone = phone.replace(/\D/g, '');
  const resolver = new ChannelResolver(supabase);
  const resolved =
    (await resolver.resolveByBusinessId(businessId)) ||
    (await resolver.getSharedChannelForUnassignedBusiness(businessId, countryCode || 'NG'));

  if (resolved) {
    try {
      // #1710: without a category the send guard refuses it (missing_message_category).
      await resolved.sender.sendText({ to: cleanPhone, text: message, messageCategory: 'service' });
    } catch (chErr) {
      logger.warn('Channel send failed:', chErr);
    }
  } else {
    logger.warn(`[CONTRACT-SUBMIT] No WhatsApp channel configured for business ${businessId}. Message NOT delivered to ${cleanPhone}.`);
  }
}

export async function POST(request: NextRequest) {
  const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'contract-sign'), 10, 60_000);
  if (rateLimit) return rateLimit;

  try {
    const body = await request.json();
    const { token, signature_data } = body;

    if (!token || !signature_data) {
      return NextResponse.json({ error: 'token and signature_data are required' }, { status: 400 });
    }

    if (signature_data.length > 500_000) {
      return NextResponse.json({ error: 'Signature data too large' }, { status: 400 });
    }

    const supabase = createServiceClient();

    // Try contracts table first (single signer)
    const { data: contract, error } = await supabase
      .from('contracts')
      .select('id, status, token, token_expires_at, business_id, title, template_url, document_content, signer_name, signer_phone, signer_email, require_otp, otp_verified, signing_mode, cc_recipients, reference_code')
      .eq('token', token)
      .single();

    // Check if this is a multi-signer token
    let isMultiSigner = false;
    let signerRow: {
      id: string; contract_id: string; signer_name: string | null;
      signer_phone: string; signer_email: string | null; status: string;
      token_expires_at: string; signing_order: number; otp_verified: boolean;
      signature_reference: string | null;
    } | null = null;
    let parentContract: typeof contract = null;

    if (error || !contract) {
      // Look up in contract_signers
      const { data: signer } = await supabase
        .from('contract_signers')
        .select('id, contract_id, signer_name, signer_phone, signer_email, status, token_expires_at, signing_order, otp_verified, signature_reference')
        .eq('token', token)
        .single();

      if (!signer) {
        return NextResponse.json({ error: 'Contract not found' }, { status: 404 });
      }

      // Get parent contract
      const { data: parent } = await supabase
        .from('contracts')
        .select('id, status, token, token_expires_at, business_id, title, template_url, document_content, signer_name, signer_phone, signer_email, require_otp, otp_verified, signing_mode, cc_recipients, reference_code')
        .eq('id', signer.contract_id)
        .single();

      if (!parent) {
        return NextResponse.json({ error: 'Contract not found' }, { status: 404 });
      }

      isMultiSigner = true;
      signerRow = signer;
      parentContract = parent;
    }

    const activeContract = isMultiSigner ? parentContract! : contract!;
    const signerStatus = isMultiSigner ? signerRow!.status : activeContract.status;
    const signerExpiresAt = isMultiSigner ? signerRow!.token_expires_at : activeContract.token_expires_at;
    const signerName = isMultiSigner ? (signerRow!.signer_name || 'Signer') : (activeContract.signer_name || 'Signer');
    const signerPhone = isMultiSigner ? signerRow!.signer_phone : activeContract.signer_phone;
    const signerEmail = isMultiSigner ? signerRow!.signer_email : activeContract.signer_email;
    const signerToken = token;

    // Validate expiration
    if (new Date(signerExpiresAt) < new Date()) {
      if (isMultiSigner) {
        await supabase.from('contract_signers').update({ status: 'expired' }).eq('id', signerRow!.id);
      } else {
        await supabase.from('contracts').update({ status: 'expired' }).eq('id', activeContract.id);
      }
      return NextResponse.json({ error: 'This signing link has expired' }, { status: 410 });
    }

    // Allow finalization retry: signer already signed but parent contract not yet finalized
    // (e.g. PDF generation or storage failed on the first attempt)
    let isFinalizationRetry = false;
    if (signerStatus !== 'pending') {
      if (isMultiSigner && signerStatus === 'signed' && activeContract.status === 'pending') {
        isFinalizationRetry = true;
      } else {
        return NextResponse.json({ error: 'This document has already been signed or is no longer valid' }, { status: 410 });
      }
    }

    // OTP guard
    if (activeContract.require_otp) {
      const otpVerified = isMultiSigner ? signerRow!.otp_verified : activeContract.otp_verified;
      if (!otpVerified) {
        return NextResponse.json({ error: 'OTP verification required before signing' }, { status: 403 });
      }
    }

    // Capture audit trail
    const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
      || request.headers.get('x-real-ip')
      || 'unknown';
    const userAgent = request.headers.get('user-agent') || 'unknown';
    const deviceType = /mobile|android|iphone|ipad/i.test(userAgent) ? 'mobile' : 'desktop';

    const auditTrail = {
      ip,
      user_agent: userAgent,
      device_type: deviceType,
      signed_at: new Date().toISOString(),
    };

    // Upload signature as image to storage (skip on finalization retry — already stored)
    const sigSuffix = isMultiSigner ? `signer-${signerRow!.signing_order}` : 'signature';
    const signaturePath = `${activeContract.business_id}/${activeContract.id}/${sigSuffix}.png`;

    if (!isFinalizationRetry) {
      const signatureBuffer = Buffer.from(signature_data.replace(/^data:image\/\w+;base64,/, ''), 'base64');
      const { error: sigUploadError } = await supabase.storage
        .from('contracts')
        .upload(signaturePath, signatureBuffer, {
          contentType: 'image/png',
          upsert: true,
        });
      if (sigUploadError) {
        logger.error('Signature image upload failed:', sigUploadError);
        return NextResponse.json({ error: 'Failed to store signature' }, { status: 500 });
      }
    }

    // Get business info
    const { data: biz } = await supabase
      .from('businesses')
      .select('name, country_code, phone, owner_id, logo_url, subscription_tier, is_whitelabel')
      .eq('id', activeContract.business_id)
      .single();

    const businessName = biz?.name || 'Business';

    // Try to fetch business logo for PDF branding
    let logoBuffer: Buffer | undefined;
    if (biz?.logo_url) {
      try {
        const logoRes = await fetch(biz.logo_url);
        if (logoRes.ok) {
          logoBuffer = Buffer.from(await logoRes.arrayBuffer());
        }
      } catch {
        // Skip logo if fetch fails
      }
    }

    if (isMultiSigner) {
      // Generate or reuse signature reference
      const signatureReference = isFinalizationRetry
        ? (signerRow!.signature_reference || generateSigRef())
        : generateSigRef();

      // Update the signer row (skip on finalization retry — already signed)
      if (!isFinalizationRetry) {
        const { error: signerUpdateError } = await supabase
          .from('contract_signers')
          .update({
            status: 'signed',
            signature_data,
            signed_at: new Date().toISOString(),
            audit_trail: { ...auditTrail, signature_reference: signatureReference },
            signature_reference: signatureReference,
          })
          .eq('id', signerRow!.id);

        if (signerUpdateError) {
          logger.error('Failed to persist signer signature:', signerUpdateError);
          return NextResponse.json({ error: 'Failed to save signature' }, { status: 500 });
        }
      }

      // Reload all signers from DB — this is the authoritative state
      const { data: allSigners, error: signersQueryError } = await supabase
        .from('contract_signers')
        .select('id, status, signing_order, signer_phone, signer_email, signer_name, token, signature_data, signed_at, signature_reference')
        .eq('contract_id', activeContract.id)
        .order('signing_order');

      if (signersQueryError || !allSigners) {
        logger.error('Failed to reload signers after update:', signersQueryError);
        return NextResponse.json({ error: 'Failed to verify signing status' }, { status: 500 });
      }

      if (allSigners.length === 0) {
        logger.error(`No signers found for contract ${activeContract.id} after update`);
        return NextResponse.json({ error: 'Failed to verify signing status' }, { status: 500 });
      }

      // Determine completion only from persisted signer statuses — no special-casing
      const allSigned = allSigners.every(s => s.status === 'signed');
      let pdfPath: string | null = null;

      if (allSigned) {
        // Verify every signer has the required persisted signature data for PDF generation
        const missingData = allSigners.find(s => !s.signature_data);
        if (missingData) {
          logger.error(`Signer ${missingData.id} has status 'signed' but no signature_data`);
          return NextResponse.json({ error: 'Incomplete signer data — cannot finalize document' }, { status: 500 });
        }

        // Build per-signer entries from stored DB data (works for both first-pass and retry)
        const signerEntries = allSigners.map(s => ({
          signerName: s.signer_name || 'Signer',
          signatureData: s.signature_data!,
          signedAt: s.signed_at || auditTrail.signed_at,
          signatureReference: s.signature_reference || undefined,
        }));

        if (activeContract.template_url) {
          try {
            const ext = activeContract.template_url.split('.').pop()?.toLowerCase() || '';
            const { data: originalFile } = await supabase.storage
              .from('contracts')
              .download(activeContract.template_url);

            if (originalFile) {
              const originalBuffer = Buffer.from(await originalFile.arrayBuffer());

              const pdfBuffer = await appendSignatureToUploadedPdf({
                originalFileBuffer: originalBuffer,
                originalFileType: ext === 'pdf' ? 'pdf' : 'image',
                businessName,
                title: activeContract.title,
                signerName: signerEntries.map(s => s.signerName).join(', '),
                signatureData: signature_data,
                signedAt: auditTrail.signed_at,
                auditTrail,
                contractId: activeContract.id,
                referenceCode: activeContract.reference_code || undefined,
                signatureReference: signatureReference,
                verifyUrl: `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/contracts/${activeContract.id}?token=${signerToken}`,
                signers: signerEntries,
              });

              const targetPath = `${activeContract.business_id}/${activeContract.id}/signed.pdf`;
              const { error: uploadError } = await supabase.storage.from('contracts').upload(targetPath, pdfBuffer, {
                contentType: 'application/pdf',
                upsert: true,
              });
              if (uploadError) {
                throw new Error(`Storage upload failed: ${uploadError.message}`);
              }
              pdfPath = targetPath;
            }
          } catch (pdfErr) {
            logger.error('Multi-signer PDF generation failed:', pdfErr);
          }
        }

        if (!pdfPath && activeContract.document_content) {
          try {
            const pdfBuffer = await generateSignedContractPdf({
              businessName,
              title: activeContract.title,
              documentContent: activeContract.document_content,
              signerName: signerEntries.map(s => s.signerName).join(', '),
              signatureData: signature_data,
              signedAt: auditTrail.signed_at,
              auditTrail,
              contractId: activeContract.id,
              referenceCode: activeContract.reference_code || undefined,
              signatureReference: signatureReference,
              verifyUrl: `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/contracts/${activeContract.id}?token=${signerToken}`,
              signers: signerEntries,
            });

            const targetPath = `${activeContract.business_id}/${activeContract.id}/signed.pdf`;
            const { error: uploadError } = await supabase.storage.from('contracts').upload(targetPath, pdfBuffer, {
              contentType: 'application/pdf',
              upsert: true,
            });
            if (uploadError) {
              throw new Error(`Storage upload failed: ${uploadError.message}`);
            }
            pdfPath = targetPath;
          } catch (pdfErr) {
            logger.error('Multi-signer PDF generation failed:', pdfErr);
          }
        }

        // Contract must NOT transition to signed without a finalized PDF
        if (!pdfPath) {
          logger.error(`Multi-signer finalization failed for contract ${activeContract.id}: no signed PDF generated or stored`);
          return NextResponse.json({
            error: 'Document finalization failed. Your signature has been captured — please try again.',
            signature_captured: true,
            contract_id: activeContract.id,
          }, { status: 500 });
        }

        const { error: contractUpdateError } = await supabase
          .from('contracts')
          .update({
            status: 'signed',
            signed_url: pdfPath,
            signed_at: new Date().toISOString(),
          })
          .eq('id', activeContract.id);

        if (contractUpdateError) {
          logger.error('Failed to finalize contract status:', contractUpdateError);
          return NextResponse.json({
            error: 'Document finalization failed. Your signature has been captured — please try again.',
            signature_captured: true,
            contract_id: activeContract.id,
          }, { status: 500 });
        }

        // Notify owner (email + WhatsApp)
        {
          const { notifyOwnerGeneric } = await import('@/lib/bot/flows/shared/notify-owner');
          notifyOwnerGeneric({
            supabase,
            businessId: activeContract.business_id,
            subject: `Contract signed: ${activeContract.title}`,
            // Escaped, so the title shows as text in the email.
            emailHtml: `<p>All signers have signed "${esc(activeContract.title)}". View it in your dashboard.</p>${getPoweredByHtml(biz?.subscription_tier, biz?.is_whitelabel)}`,
            whatsappText: `✅ *Contract Signed*\n\n"${activeContract.title}" has been signed by all signers! View from your dashboard.${isBusinessWhiteLabel(biz?.subscription_tier, biz?.is_whitelabel) ? '' : '\n\n_Powered by Waaiio_'}`,
          }).catch(() => {});
        }
      } else if (activeContract.signing_mode === 'sequential') {
        // Advance next signer from 'waiting' to 'pending'
        const nextSigner = allSigners.find(s => s.status === 'waiting');
        if (nextSigner) {
          await supabase
            .from('contract_signers')
            .update({ status: 'pending' })
            .eq('id', nextSigner.id);

          // Send WhatsApp to next signer
          const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
          const nextSignUrl = `${appUrl}/sign/${nextSigner.token}`;
          const nextMsg = [
            `\ud83d\udcdd *Document for Signature*`,
            '',
            `${businessName} has sent you a document to sign:`,
            `\ud83d\udcc4 ${activeContract.title}`,
            '',
            `\ud83d\udc49 ${nextSignUrl}`,
            '',
            `\u23f0 Expires in 72 hours.`,
          ].join('\n');

          await sendWhatsApp(supabase, activeContract.business_id, biz?.country_code || 'NG', nextSigner.signer_phone, nextMsg);
        }
      }

      // Send confirmation to this signer
      if (signerPhone) {
        try {
          const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
          const permanentUrl = `${appUrl}/contracts/${activeContract.id}?token=${signerToken}`;
          const confirmMsg = [
            `\u2705 *Document Signed Successfully*`,
            '',
            `You have signed "${activeContract.title}" from ${businessName}.`,
            ...(activeContract.reference_code ? [`Document ID: ${activeContract.reference_code}`] : []),
            `Signature Ref: ${signatureReference}`,
            '',
            `\ud83d\udce5 Download your signed copy:`,
            permanentUrl,
            '',
            `This link is yours to keep \u2014 access your document anytime.`,
          ].join('\n');
          await sendWhatsApp(supabase, activeContract.business_id, biz?.country_code || 'NG', signerPhone, confirmMsg);
        } catch (msgErr) {
          logger.warn('Failed to send signer confirmation:', msgErr);
        }
      }

      // Email signed copy to signer (multi-signer)
      if (signerEmail && allSigned) {
        try {
          const { sendEmail } = await import('@/lib/email/client');
          const { businessFrom, wrap } = await import('@/lib/email/templates');
          const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
          const permanentUrl = `${appUrl}/contracts/${activeContract.id}?token=${signerToken}`;

          await sendEmail({
            to: signerEmail,
            from: businessFrom(businessName),
            subject: `Your signed copy \u2014 ${activeContract.title}`,
            // E3: escaped values in the shop's layout; same words.
            html: wrap(`<p>Hi ${esc(signerName)},</p><p>Your signed copy of "${esc(activeContract.title)}" from ${esc(businessName)} is ready.</p><p><a href="${permanentUrl}">Download Signed Document</a></p><p>This link does not expire \u2014 access your document anytime.</p>${getPoweredByHtml(biz?.subscription_tier, biz?.is_whitelabel)}`, { businessName: biz?.name || undefined, whitelabel: isBusinessWhiteLabel(biz?.subscription_tier, biz?.is_whitelabel), shopEmail: true }),
          });
        } catch (emailErr) {
          logger.warn('Failed to email signed copy:', emailErr);
        }
      }

      return NextResponse.json({
        success: true,
        contract_id: activeContract.id,
        has_pdf: !!pdfPath,
        reference_code: activeContract.reference_code || null,
        signature_reference: signatureReference,
      });
    }

    // ── Single signer flow (original logic) ──
    const signatureReference = generateSigRef();
    let pdfPath: string | null = null;

    if (activeContract.template_url) {
      try {
        const ext = activeContract.template_url.split('.').pop()?.toLowerCase() || '';
        const { data: originalFile } = await supabase.storage
          .from('contracts')
          .download(activeContract.template_url);

        if (originalFile) {
          const originalBuffer = Buffer.from(await originalFile.arrayBuffer());
          const pdfBuffer = await appendSignatureToUploadedPdf({
            originalFileBuffer: originalBuffer,
            originalFileType: ext === 'pdf' ? 'pdf' : 'image',
            businessName,
            title: activeContract.title,
            signerName,
            signatureData: signature_data,
            signedAt: auditTrail.signed_at,
            auditTrail,
            contractId: activeContract.id,
            logoBuffer,
            referenceCode: activeContract.reference_code || undefined,
            signatureReference,
            verifyUrl: `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/contracts/${activeContract.id}?token=${signerToken}`,
          });

          pdfPath = `${activeContract.business_id}/${activeContract.id}/signed.pdf`;
          await supabase.storage.from('contracts').upload(pdfPath, pdfBuffer, {
            contentType: 'application/pdf',
            upsert: true,
          });
        }
      } catch (pdfErr) {
        logger.error('Uploaded doc PDF generation failed:', pdfErr);
      }
    }

    if (!pdfPath && activeContract.document_content) {
      try {
        const pdfBuffer = await generateSignedContractPdf({
          businessName,
          title: activeContract.title,
          documentContent: activeContract.document_content,
          signerName,
          signatureData: signature_data,
          signedAt: auditTrail.signed_at,
          auditTrail,
          contractId: activeContract.id,
          referenceCode: activeContract.reference_code || undefined,
          signatureReference,
          verifyUrl: `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/contracts/${activeContract.id}?token=${signerToken}`,
        });

        pdfPath = `${activeContract.business_id}/${activeContract.id}/signed.pdf`;
        await supabase.storage.from('contracts').upload(pdfPath, pdfBuffer, {
          contentType: 'application/pdf',
          upsert: true,
        });
      } catch (pdfErr) {
        logger.error('PDF generation failed (signature still saved):', pdfErr);
      }
    }

    // Update contract
    const { error: updateError } = await supabase
      .from('contracts')
      .update({
        status: 'signed',
        signature_data,
        signed_url: pdfPath || signaturePath,
        signed_at: new Date().toISOString(),
        audit_trail: { ...auditTrail, signature_reference: signatureReference },
      })
      .eq('id', activeContract.id);

    if (updateError) {
      logger.error('Failed to update contract:', updateError);
      return NextResponse.json({ error: 'Failed to save signature' }, { status: 500 });
    }

    // Send WhatsApp confirmation to signer
    if (signerPhone) {
      try {
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
        const permanentUrl = `${appUrl}/contracts/${activeContract.id}?token=${signerToken}`;

        const confirmMsg = [
          `\u2705 *Document Signed Successfully*`,
          '',
          `You have signed "${activeContract.title}" from ${businessName}.`,
          ...(activeContract.reference_code ? [`Document ID: ${activeContract.reference_code}`] : []),
          `Signature Ref: ${signatureReference}`,
          '',
          `\ud83d\udce5 Download your signed copy:`,
          permanentUrl,
          '',
          `This link is yours to keep \u2014 access your document anytime.`,
        ].join('\n');

        await sendWhatsApp(supabase, activeContract.business_id, biz?.country_code || 'NG', signerPhone, confirmMsg);
      } catch (msgErr) {
        logger.warn('Failed to send signing confirmation:', msgErr);
      }
    }

    // Email signed copy to signer
    if (signerEmail && pdfPath) {
      try {
        const { sendEmail } = await import('@/lib/email/client');
        const { businessFrom, wrap } = await import('@/lib/email/templates');
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
        const permanentUrl = `${appUrl}/contracts/${activeContract.id}?token=${signerToken}`;

        await sendEmail({
          to: signerEmail,
          from: businessFrom(businessName),
          subject: `Your signed copy \u2014 ${activeContract.title}`,
          // E3: escaped values in the shop's layout; same words.
            html: wrap(`<p>Hi ${esc(signerName)},</p><p>Your signed copy of "${esc(activeContract.title)}" from ${esc(businessName)} is ready.</p><p><a href="${permanentUrl}">Download Signed Document</a></p><p>This link does not expire \u2014 access your document anytime.</p>${getPoweredByHtml(biz?.subscription_tier, biz?.is_whitelabel)}`, { businessName: biz?.name || undefined, whitelabel: isBusinessWhiteLabel(biz?.subscription_tier, biz?.is_whitelabel), shopEmail: true }),
        });
      } catch (emailErr) {
        logger.warn('Failed to email signed copy:', emailErr);
      }
    }

    // Notify business owner (email + WhatsApp)
    {
      const { notifyOwnerGeneric } = await import('@/lib/bot/flows/shared/notify-owner');
      notifyOwnerGeneric({
        supabase,
        businessId: activeContract.business_id,
        subject: `Contract signed: ${activeContract.title}`,
        // The signer name is typed by the signer: escaped, so it shows as text in the email.
        emailHtml: `<p>${esc(signerName)} signed "${esc(activeContract.title)}". View it in your dashboard.</p>${getPoweredByHtml(biz?.subscription_tier, biz?.is_whitelabel)}`,
        whatsappText: `✅ *Contract Signed*\n\n"${activeContract.title}" has been signed by ${signerName}! View from your dashboard.${isBusinessWhiteLabel(biz?.subscription_tier, biz?.is_whitelabel) ? '' : '\n\n_Powered by Waaiio_'}`,
      }).catch(() => {});
    }

    // Send CC notifications
    const ccList = activeContract.cc_recipients as { phone?: string; email?: string }[] | null;
    if (ccList && ccList.length > 0) {
      for (const cc of ccList) {
        if (cc.phone) {
          try {
            const ccMsg = `"${activeContract.title}" has been signed by ${signerName}. You were CC'd on this document.`;
            await sendWhatsApp(supabase, activeContract.business_id, biz?.country_code || 'NG', cc.phone, ccMsg);
          } catch (ccErr) {
            logger.warn('Failed to send CC notification:', ccErr);
          }
        }
      }
    }

    return NextResponse.json({
      success: true,
      contract_id: activeContract.id,
      has_pdf: !!pdfPath,
      reference_code: activeContract.reference_code || null,
      signature_reference: signatureReference,
    });
  } catch (err) {
    logger.error('Contract submit error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
