import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from './message-sender';
import { sendEmail } from '@/lib/email/client';
import { logger } from '@/lib/logger';
import { sendBusinessSms } from '@/lib/sms/send';
import { customerEmailSendBlocked } from '@/lib/customer-block';
import type { BillingPurpose } from '@/lib/messaging/reply-fair-use';
import { isAcceptedWhatsAppSend } from './single-attempt-send';

interface SendOrEmailOpts {
  supabase: SupabaseClient;
  sender: MessageSender;
  to: string; // phone number
  text: string; // WhatsApp message text
  email?: {
    address: string;
    subject: string;
    html: string;
  } | null;
  /** Business name — used in fallback alert */
  businessName?: string;
  /** If true, send email alongside WhatsApp (not just as fallback) */
  alwaysEmail?: boolean;
  /**
   * SMS as the final fallback when both WhatsApp and email fail (NG/GH only).
   * Charged to the business's messaging credit and skipped when credit is
   * short (Owner decision 2026-11-18, #1131). The key makes it send once.
   */
  smsFallback?: { businessId: string; idempotencyKey: string; purpose?: 'reminder' | 'notice' };
  /** WhatsApp message classification per Meta policy (utility, marketing, service). Callers should set this explicitly. */
  messageCategory?: string;
  /**
   * #1166 F15/F16: set only by reminder, marketing, invite and follow-up sends
   * (the r7 S9 "skip" list). The email copy is then skipped when the address or
   * the phone is blocked, and the send carries on exactly as if the customer had
   * no email ('no_address'), so a clear phone still gets the SMS fallback when
   * WhatsApp fails (Owner Q16 A, 2026-11-27). Money and transactional sends
   * never set this. Named exception, not through this helper: the refund-request
   * rejection notice, Owner Q7 = C, 2026-12-08, checks the block itself.
   */
  emailBlock?: { send: string; businessId?: string | null; countryCode?: string | null };
  /** M598: why the WhatsApp text is sent (lib/messaging/reply-fair-use.ts); only allowlisted call sites set it. */
  billingPurpose?: BillingPurpose;
  /** Opt-in when the caller requires actual provider acceptance and can independently authorize fallback. */
  strictAcceptance?: { sendWhatsApp: boolean; beforeEmail: () => Promise<boolean> };
}

interface SendOrEmailResult {
  whatsapp: 'sent' | 'failed';
  email: 'sent' | 'skipped' | 'failed' | 'no_address';
  sms?: 'sent' | 'failed' | 'skipped' | 'not_eligible';
}

/**
 * Send a proactive message via WhatsApp with email fallback/dual-delivery.
 *
 * Strategy:
 * 1. Attempt WhatsApp unless a strict-acceptance caller has already denied it
 * 2. If `alwaysEmail` is true AND email address exists → send email too (dual delivery)
 * 3. If WhatsApp fails AND email address exists → send email as fallback
 * 4. Returns result so caller can alert business if both fail
 *
 * Use this for ALL proactive/outbound messages (reminders, confirmations,
 * notifications sent outside the bot conversation flow).
 */
export async function sendOrEmail(opts: SendOrEmailOpts): Promise<SendOrEmailResult> {
  const { sender, to, text, email, alwaysEmail } = opts;
  const result: SendOrEmailResult = {
    whatsapp: 'sent',
    email: email?.address ? 'skipped' : 'no_address',
  };

  // 1. Try WhatsApp — inspect both thrown errors AND resolved {success:false}
  if (opts.strictAcceptance?.sendWhatsApp === false) {
    result.whatsapp = 'failed';
  } else {
    try {
      const waResult = await sender.sendText({ to, text, messageCategory: opts.messageCategory, billingPurpose: opts.billingPurpose,
        ...(opts.strictAcceptance ? { noRetry: true } : {}) });
      result.whatsapp = opts.strictAcceptance ? (isAcceptedWhatsAppSend(waResult) ? 'sent' : 'failed')
        : (waResult && waResult.success === false) ? 'failed' : 'sent';
      if (result.whatsapp === 'failed') {
        logger.warn(opts.strictAcceptance
          ? `[SEND_OR_EMAIL] WhatsApp sendText did not confirm acceptance for ${to}`
          : `[SEND_OR_EMAIL] WhatsApp sendText returned success:false for ${to}`);
      }
    } catch (err) {
      result.whatsapp = 'failed';
      logger.warn(`[SEND_OR_EMAIL] WhatsApp failed for ${to}:`, err instanceof Error ? err.message : err);
    }
  }

  // 2. Send email if: always-email mode, OR WhatsApp failed (fallback)
  //    Inspect both thrown errors AND resolved {success:false}
  const wantsEmail = !!email?.address && (alwaysEmail || result.whatsapp === 'failed');
  const emailBlocked = wantsEmail && !!opts.emailBlock
    && await customerEmailSendBlocked(opts.supabase, { ...opts.emailBlock, email: email!.address, phone: to });
  if (emailBlocked) result.email = 'no_address';
  if (email?.address && wantsEmail && !emailBlocked) {
    try {
      if (opts.strictAcceptance && !await opts.strictAcceptance.beforeEmail()) return result;
      const emailResult = await sendEmail({
        to: email.address,
        subject: email.subject,
        html: email.html,
      });
      result.email = opts.strictAcceptance
        ? (emailResult?.success === true && !('dev' in emailResult && emailResult.dev) && 'id' in emailResult && typeof emailResult.id === 'string' && !!emailResult.id.trim() ? 'sent' : 'failed')
        : (emailResult && emailResult.success === false) ? 'failed' : 'sent';
      if (result.email === 'failed') {
        logger.error(`[SEND_OR_EMAIL] sendEmail returned success:false for ${email.address}`);
      }
    } catch (err) {
      result.email = 'failed';
      logger.error(`[SEND_OR_EMAIL] Email also failed for ${email.address}:`, err);
    }
  }

  // 3. SMS fallback — attempt when both WhatsApp and email failed (NG/GH only, charged).
  //    A blocked email counts as no email (Q16 A); sendBusinessSms itself skips a blocked phone.
  if (opts.smsFallback && result.whatsapp === 'failed' && (result.email === 'failed' || result.email === 'no_address')) {
    const sms = await sendBusinessSms(opts.supabase, {
      businessId: opts.smsFallback.businessId,
      phone: to,
      text,
      purpose: opts.smsFallback.purpose || 'reminder',
      idempotencyKey: opts.smsFallback.idempotencyKey,
    });
    if (sms.status === 'sent') {
      result.sms = 'sent';
      logger.info('[SEND_OR_EMAIL] SMS fallback succeeded');
    } else if (sms.status === 'skipped' && (sms.reason === 'not_sms_number' || sms.reason === 'other_country' || sms.reason === 'business_not_eligible')) {
      result.sms = 'not_eligible';
      logger.error(`[SEND_OR_EMAIL] Both WhatsApp and email failed (${opts.businessName || 'unknown business'}). SMS not eligible.`);
    } else {
      result.sms = sms.status === 'skipped' || sms.status === 'duplicate' ? 'skipped' : 'failed';
      logger.error(`[SEND_OR_EMAIL] All channels failed: WA, email, SMS (${sms.status === 'skipped' ? sms.reason : sms.status})`);
    }
  } else if (result.whatsapp === 'failed' && (result.email === 'failed' || result.email === 'no_address')) {
    logger.error(`[SEND_OR_EMAIL] Both WhatsApp and email failed for ${to} (${opts.businessName || 'unknown business'}). Message lost.`);
  }

  return result;
}

/**
 * Look up a customer's email from customer_profiles, then bookings.
 * Returns the first email found, or null. (Orders hold no email column, so
 * there is nothing to look up there; small-fixes item 41.)
 */
export async function findCustomerEmail(
  supabase: SupabaseClient,
  phone: string,
  businessId: string,
): Promise<string | null> {
  // 1. Check customer_profiles first (most reliable)
  const { data: profile } = await supabase
    .from('customer_profiles')
    .select('email')
    .eq('business_id', businessId)
    .eq('phone', phone)
    .not('email', 'is', null)
    .maybeSingle();

  if (profile?.email) return profile.email;

  // 2. Check recent bookings
  const { data: booking } = await supabase
    .from('bookings')
    .select('guest_email')
    .eq('business_id', businessId)
    .or(`guest_phone.eq.${phone},guest_phone.eq.+${phone}`)
    .not('guest_email', 'is', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (booking?.guest_email) return booking.guest_email;

  return null;
}
