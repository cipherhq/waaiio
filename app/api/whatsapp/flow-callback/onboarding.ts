import { isSelfServiceCapabilityId } from '@/lib/capabilities/types';
import { channelOperationsEnabled, CHANNEL_OPERATIONS_UNAVAILABLE } from '@/lib/channels/operation-admission';
import { createServiceClient } from '@/lib/supabase/service';
import { initCapabilities } from '@/lib/capabilities/service';
import { logger } from '@/lib/logger';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { eligibleRankedSharedChannel } from '@/lib/channels/shared-routing-priority';
import { isStagingWhatsAppRouting, stagingDesignatedChannelProblem } from '@/lib/channels/staging-whatsapp-routing';
import type { CapabilityId } from '@/lib/capabilities/types';
import { formatCurrency, waaiioFeeWords, type CountryCode } from '@/lib/constants';
import { resolveExpectedPlanPrice } from '@/lib/payments/subscription-expected-price';
import { liveTierFeePercentage } from '@/lib/getPlatformFees';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { loadPlatformSettings } from '@/lib/platformSettings';
import { allocateSharedChannelForNewBusiness, SHARED_CHANNEL_FALLBACK_COUNTRIES } from '@/lib/onboarding/whatsapp-readiness';
import { newPasswordProblem, weakPasswordMessage } from '@/lib/password-policy';
import { authUserExists } from '@/lib/onboarding/auth-user';

const WEBSITE_SIGNUP_URL = 'https://www.waaiio.com/get-started';

/**
 * #1175 Q13 A: tell the merchant in WhatsApp why the password was refused,
 * with a link to finish on the website. Sent from the shared channel for the
 * country (same routing as the confirmation message below), inside the
 * conversation the merchant just had with the Flow.
 */
async function findExistingAccountId(
  supabase: ReturnType<typeof createServiceClient>,
  email: string,
): Promise<string | null> {
  const { data: existing } = await supabase
    .from('profiles')
    .select('id')
    .eq('email', email)
    .single();
  return existing?.id ?? null;
}

async function sendPasswordRefusedNotice(
  supabase: ReturnType<typeof createServiceClient>,
  country: CountryCode,
  customerPhone: string,
  reason: string,
): Promise<void> {
  try {
    const resolver = new ChannelResolver(supabase);
    let resolved = await resolver.getSharedChannelForCountry(country);
    if (!resolved) {
      for (const fb of SHARED_CHANNEL_FALLBACK_COUNTRIES[country] || []) {
        resolved = await resolver.getSharedChannelForCountry(fb as CountryCode);
        if (resolved) break;
      }
    }
    if (!resolved) {
      logger.warn('[WA-ONBOARD] No channel to send the password notice');
      return;
    }
    const to = customerPhone.startsWith('+') ? customerPhone.slice(1) : customerPhone;
    await resolved.sender.sendText({ to, text: `${reason}\n\n${WEBSITE_SIGNUP_URL}` });
  } catch (err) {
    logger.error('[WA-ONBOARD] Password notice error:', err);
  }
}

/**
 * Process a completed WhatsApp Flows onboarding submission.
 *
 * Creates: auth user, business, whatsapp_config, capabilities, profile update.
 * Sends: welcome email + WhatsApp confirmation.
 */
export async function handleOnboardingComplete(
  flowToken: string,
  data: Record<string, unknown>,
): Promise<{ success: boolean; error?: string }> {
  // Not admitted by ENABLE_FIRST_SHARED_ASSIGNMENT: M507 covers the register/verify
  // signup path only. This Flow path stays behind the broad switch.
  if (!channelOperationsEnabled()) return { success: false, error: CHANNEL_OPERATIONS_UNAVAILABLE.message };
  const customerPhone = flowToken.split(':')[1] || '';

  const firstName = (data.first_name as string || '').trim();
  const lastName = (data.last_name as string || '').trim();
  const email = (data.email as string || '').trim().toLowerCase();
  const password = data.password as string || '';
  const businessName = (data.business_name as string || '').trim();
  const category = (data.category as string || 'other');
  const country = (data.country as string || 'NG') as CountryCode;
  const city = (data.city as string || '').trim();
  const requestedCapabilities = Array.isArray(data.capabilities) ? data.capabilities : ['scheduling'];
  if (requestedCapabilities.some(capability => !isSelfServiceCapabilityId(capability))) return { success: false, error: 'Invalid self-service capability' };
  const capabilities = requestedCapabilities.filter(isSelfServiceCapabilityId);

  if (!firstName || !email || !password || !businessName) {
    return { success: false, error: 'Missing required fields' };
  }

  // Signup gate: block new user/business creation when signup is closed
  const { isSignupOpen } = await import('@/lib/signup-gate');
  if (!(await isSignupOpen())) {
    return { success: false, error: 'Public signup is not yet open. Check back at launch.' };
  }

  const supabase = createServiceClient();

  try {
    // 1. Create user via admin API (skip email confirmation — WhatsApp verified)
    let userId: string;
    const passwordProblem = newPasswordProblem(password);
    if (passwordProblem) {
      // #1175 F6: a new account needs the new-password rule. The current Flow
      // checks this on its owner-details screen; an older published Flow does
      // not, so check again here. When an auth account with this email already
      // exists, keep today's "already registered" path exactly; the auth
      // record, not the profile row, decides that.
      if (!(await authUserExists(supabase, email))) {
        await sendPasswordRefusedNotice(supabase, country, customerPhone, passwordProblem);
        return { success: false, error: 'Password does not meet the rule' };
      }
      const existingId = await findExistingAccountId(supabase, email);
      if (!existingId) {
        return { success: false, error: 'Email already registered. Please log in at waaiio.com' };
      }
      userId = existingId;
    } else {
      const { data: authData, error: authErr } = await supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { first_name: firstName, last_name: lastName },
      });

      const weakPassword = authErr ? weakPasswordMessage(authErr) : null;
      if (weakPassword) {
        // #1175 Q13 A: Supabase refused the password (for example, known from
        // breach lists). Supabase reports an existing email before it checks
        // the password, so this is a new account: tell the merchant in
        // WhatsApp, with the website link. Nothing is attached or created.
        await sendPasswordRefusedNotice(supabase, country, customerPhone, weakPassword);
        return { success: false, error: 'Password refused' };
      }
      if (authErr) {
        // If user exists, try to find them
        if (authErr.message?.includes('already been registered') || authErr.message?.includes('already exists')) {
          const { data: existing } = await supabase
            .from('profiles')
            .select('id')
            .eq('email', email)
            .single();
          if (existing) {
            userId = existing.id;
          } else {
            return { success: false, error: 'Email already registered. Please log in at waaiio.com' };
          }
        } else {
          logger.error('[WA-ONBOARD] Auth error:', authErr);
          return { success: false, error: 'Failed to create account' };
        }
      } else {
        userId = authData.user.id;
      }
    }

    // 2. Check business count limit (prevent abuse — same as web onboarding)
    const { count: bizCount } = await supabase
      .from('businesses')
      .select('id', { count: 'exact', head: true })
      .eq('owner_id', userId)
      .in('status', ['active', 'pending']);
    const settings = await loadPlatformSettings({ useServiceClient: true });
    if ((bizCount || 0) >= settings.max_businesses_per_user) {
      return { success: false, error: `Maximum number of businesses reached (${settings.max_businesses_per_user}).` };
    }

    // 3. Generate slug and bot_code with collision handling
    const baseSlug = businessName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 50);
    let slug = baseSlug;
    let botCode = businessName
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 20);

    let identityAllocated = false;
    for (let i = 0; i < 5; i++) {
      const suffix = i > 0 ? `-${Math.random().toString(36).slice(2, 6)}` : '';
      const trySlug = baseSlug + suffix;
      const tryCode = botCode + (i > 0 ? suffix.replace('-', '').toUpperCase() : '');

      const { data: collision, error: collisionError } = await supabase
        .from('businesses')
        .select('id')
        .or(`slug.eq.${sanitizeFilterValue(trySlug)},bot_code.eq.${sanitizeFilterValue(tryCode)}`)
        .limit(1)
        .maybeSingle();

      if (collisionError) return { success: false, error: 'Failed to validate business identity' };
      if (!collision) {
        // S9: also check retired bot codes (genuine-check reserved)
        const { data: retired, error: retiredError } = await supabase
          .from('retired_bot_codes')
          .select('bot_code')
          .eq('bot_code', tryCode.toUpperCase())
          .maybeSingle();
        if (retiredError) return { success: false, error: 'Failed to validate business identity' };
        if (retired) continue;

        slug = trySlug;
        botCode = tryCode;
        identityAllocated = true;
        break;
      }
    }
    if (!identityAllocated) return { success: false, error: 'Failed to allocate business identity' };

    // 4. Determine flow_type from category
    const GIVING_CATEGORIES = ['church', 'mosque', 'school', 'ngo', 'crowdfunding_org'];
    const flowType = GIVING_CATEGORIES.includes(category) ? 'payment' : 'scheduling';

    // 5. Create business. No hand-set trial: the free credit starts only
    // through activate_trial_if_eligible once the owner verifies a phone on
    // /dashboard/claim-credit (Owner decision 2026-11-07). The number in the
    // flow token is not treated as verified.
    const { data: biz, error: bizErr } = await supabase
      .from('businesses')
      .insert({
        owner_id: userId,
        name: businessName,
        slug,
        bot_code: botCode,
        category,
        flow_type: flowType,
        country_code: country,
        city,
        address: city,
        phone: customerPhone.startsWith('+') ? customerPhone : `+${customerPhone}`,
        wa_method: 'shared',
        subscription_tier: 'free',
        status: 'pending',
        verification_level: 'unverified',
      })
      .select('id, name, bot_code')
      .single();

    if (bizErr || !biz) {
      if (bizErr?.code === '23514' && bizErr.message === 'Bot code is already taken. Please choose a different one.') {
        return { success: false, error: bizErr.message };
      }
      logger.error('[WA-ONBOARD] Business creation error:', bizErr);
      return { success: false, error: 'Failed to create business' };
    }

    // #266 R7/R10: Allocate shared channel then activate (with GH→NG fallback)
    let allocationSucceeded = false;
    let verifiedAssignedChannelId: string | null = null;
    const { data: allocation, error: allocError } = await allocateSharedChannelForNewBusiness(
      supabase,
      biz.id,
      country,
    );
    if (allocError || !allocation || !allocation.allocated) {
      logger.warn('[WA-ONBOARD] Shared channel allocation failed for business:', biz.id, allocError?.message || allocation?.reason || 'unknown');
    } else {
      // Allocation succeeded — activate the business and verify the row
      const { data: activated, error: activateError } = await supabase
        .from('businesses')
        .update({ status: 'active' })
        .eq('id', biz.id)
        .select('id, status, assigned_channel_id')
        .single();
      if (activateError || !activated || activated.status !== 'active' || !activated.assigned_channel_id) {
        logger.error('[WA-ONBOARD] Business activation verification failed:', biz.id,
          activateError?.message || `status=${activated?.status} assigned=${activated?.assigned_channel_id}`);
        // allocationSucceeded stays false — do not claim live
      } else {
        // P1-1: Verify the assigned channel's connection_status before
        // treating the business as live. M430 checks is_active but not
        // connection_status — a provisioning channel must not be live.
        const { data: verifiedCh } = await supabase
          .from('whatsapp_channels')
          .select('connection_status')
          .eq('id', activated.assigned_channel_id)
          .eq('is_active', true)
          .eq('connection_status', 'active')
          .maybeSingle();
        if (verifiedCh) {
          allocationSucceeded = true;
          verifiedAssignedChannelId = activated.assigned_channel_id;
        } else {
          logger.warn('[WA-ONBOARD] Assigned channel not connection-ready:', biz.id, activated.assigned_channel_id);
        }
      }
    }

    // 6. Create WhatsApp config with default greeting
    try {
      await supabase
        .from('whatsapp_config')
        .insert({
          business_id: biz.id,
          greeting_template: `Welcome to ${businessName}! How can I help you today?`,
          confirmation_template: [
            `✅ Your booking at ${businessName} is confirmed!`,
            `📅 {{date}} at {{time}}`,
            `👥 {{quantity}} {{quantityLabel}}`,
            `🔑 Ref: {{reference_code}}`,
          ].join('\n'),
        });
    } catch {
      // Non-critical — config can be set later from dashboard
    }

    // 7. Initialize capabilities
    const capIds = capabilities.map(c => c as CapabilityId);
    await initCapabilities(supabase, biz.id, category, capIds).catch(err => {
      logger.error('[WA-ONBOARD] Capability init error:', err);
    });

    // 8. Update profile
    try {
      await supabase
        .from('profiles')
        .update({
          first_name: firstName,
          last_name: lastName,
          role: 'restaurant_owner',
          phone: customerPhone.startsWith('+') ? customerPhone : `+${customerPhone}`,
        })
        .eq('id', userId);
    } catch {
      // Non-critical — profile can be updated later
    }

    // 9. Send welcome email (non-blocking) — only if business is actually live
    if (allocationSucceeded) {
      try {
        const { sendEmail } = await import('@/lib/email/client');
        const { escText } = await import('@/lib/email/escape');
        const { wrap } = await import('@/lib/email/layout');
        // E3: values typed in the WhatsApp form are escaped; the shared layout; same words.
        await sendEmail({
          to: email,
          subject: `Welcome to Waaiio — ${businessName} is live!`,
          html: wrap([
            `<p>Hi ${escText(firstName)},</p>`,
            `<p>Your business <strong>${escText(businessName)}</strong> is now set up on Waaiio!</p>`,
            `<p><strong>Dashboard:</strong> <a href="https://www.waaiio.com/dashboard">waaiio.com/dashboard</a></p>`,
            `<p><strong>Bot Code:</strong> ${escText(biz.bot_code)}</p>`,
            `<p><strong>Login:</strong> ${escText(email)}</p>`,
            `<p>Your 14-day free trial of Pro and Premium features is active — explore them all!</p>`,
            `<p style="color:#999;font-size:12px">Powered by Waaiio</p>`,
          ].join('')),
        });
      } catch {
        // Email failure is non-critical
      }
    }

    // 10. Send WhatsApp confirmation (non-blocking) — use fallback-aware routing
    try {
      const resolver = new ChannelResolver(supabase);
      // An NG or GH allocation may already be bound to a particular sender.
      // A failed verification or unknown allocation result must not move the
      // confirmation to another chat. Only a definite unallocated result may
      // use the country default for the pending registration notice.
      const rankedSignup = country === 'NG' || country === 'GH';
      const requireAssigned = rankedSignup && (allocation?.allocated || !!allocError || !allocation);
      let resolved: Awaited<ReturnType<ChannelResolver['resolveByChannelId']>> = null;
      if (requireAssigned) {
        if (verifiedAssignedChannelId) {
          const assigned = await resolver.resolveByChannelId(verifiedAssignedChannelId);
          if (assigned?.channel.id === verifiedAssignedChannelId
              && eligibleRankedSharedChannel(assigned.channel)
              && (!isStagingWhatsAppRouting() || !stagingDesignatedChannelProblem(assigned.channel))) {
            resolved = assigned;
          }
        }
      } else {
        resolved = await resolver.getSharedChannelForCountry(country);
      }
      if (!resolved && !requireAssigned) {
        const fallbacks = SHARED_CHANNEL_FALLBACK_COUNTRIES[country];
        if (fallbacks) {
          for (const fb of fallbacks) {
            resolved = await resolver.getSharedChannelForCountry(fb as CountryCode);
            if (resolved) break;
          }
        }
      }
      if (resolved) {
        const phone = customerPhone.startsWith('+') ? customerPhone.slice(1) : customerPhone;
        // #266: Only say "is live" if allocation succeeded. Pending businesses are not live.
        const confirmationText = allocationSucceeded
          ? [
              `✅ *${businessName} is live on Waaiio!*`,
              '',
              'Your business is set up and ready to go.',
              '',
              `📱 *Dashboard:* https://www.waaiio.com/dashboard`,
              `🔑 *Bot Code:* ${biz.bot_code}`,
              `📧 *Login:* ${email}`,
              '',
              'Your 14-day free trial includes all Pro and Premium features.',
              '',
              '_Need help? Type *help* anytime._',
            ].join('\n')
          : [
              `⏳ *${businessName} registration received!*`,
              '',
              'Your business has been registered but WhatsApp setup is still being completed.',
              '',
              `📱 *Dashboard:* https://www.waaiio.com/dashboard`,
              `📧 *Login:* ${email}`,
              '',
              'We\'ll notify you when everything is ready.',
              '',
              '_Need help? Type *help* anytime._',
            ].join('\n');
        await resolved.sender.sendText({
          to: phone,
          text: confirmationText,
        });

        // Send upsell message after a short delay — only if business is live
        if (allocationSucceeded) setTimeout(async () => {
          try {
            const cc = (country || 'NG') as CountryCode;
            // Price display fix (2026-12-29): the prices and fee here are the live ones checkout charges
            // (resolveExpectedPlanPrice, country_fee, tier fee), never the hard-coded constants. If a live
            // price cannot be read, no upsell is sent rather than a wrong figure.
            const [growthLive, bizLive, liveSettings] = await Promise.all([
              resolveExpectedPlanPrice(supabase, biz.id, 'growth', 'month'),
              resolveExpectedPlanPrice(supabase, biz.id, 'business', 'month'),
              loadPlatformSettings({ useServiceClient: true }),
            ]);
            if (!growthLive.ok || !bizLive.ok) {
              logger.warn('[WA-ONBOARD] Upsell skipped: live plan price unavailable for business:', biz.id);
              return;
            }
            const growthPrice = formatCurrency(growthLive.amountMinor / 100, cc);
            const bizPrice = formatCurrency(bizLive.amountMinor / 100, cc);
            const growthFeeWords = waaiioFeeWords(liveTierFeePercentage(liveSettings, cc, 'growth'));

            await resolved.sender.sendButtons({
              to: phone,
              body: [
                `💡 *Unlock more with a paid plan*`,
                '',
                `You're on the free plan with a 14-day trial of Pro and Premium features. Upgrade anytime to get:`,
                '',
                `*Pro* — ${growthPrice}/mo`,
                '• Up to 1,000 bookings/month',
                '• Broadcast messages',
                '• Reminders & recurring payments',
                `• ${growthFeeWords}`,
                '',
                `*Premium* — ${bizPrice}/mo`,
                '• Unlimited bookings',
                '• Loyalty & referral programs',
                '• White-label bot',
                '• Queue & waitlist management',
                '',
                `_Upgrade from your dashboard anytime._`,
              ].join('\n'),
              buttons: [
                { id: 'upgrade_now', title: 'Upgrade Now' },
              ],
            });
          } catch (upsellErr) {
            logger.warn('[WA-ONBOARD] Upsell message error:', upsellErr);
          }
        }, 5000);
      }
    } catch (err) {
      logger.error('[WA-ONBOARD] Confirmation message error:', err);
    }

    // #266: Return truthful result. The caller (route.ts) returns 200 to Meta regardless,
    // but logs the result. WhatsApp confirmation message already reflects the correct status.
    if (allocationSucceeded) {
      return { success: true };
    }
    return { success: false, error: 'Business registered but shared channel allocation pending. Business is not yet live.' };
  } catch (err) {
    logger.error('[WA-ONBOARD] Onboarding error:', err);
    return { success: false, error: 'Internal error' };
  }
}
