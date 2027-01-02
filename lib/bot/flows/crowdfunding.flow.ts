import type { FlowDefinition, FlowStepConfig, FlowContext, PromptMessage, ValidationResult } from './types';
import { getFlowCopy } from './flow-localization';
import { formatCurrency, getCurrencyCode, type CountryCode } from '@/lib/constants';
import { analyzeReceipt, receiptMatchesExpected } from '@/lib/bot/receipt-ocr';
import { parseIvePaidInput, isIvePaidInput } from '@/lib/bot/flows/shared/ive-paid-input';
import { checkBankTransferEligibility, createPendingTransfer, formatBankTransferBlock, submitTransferProof, BANK_ONLY_BUTTONS } from './shared/bank-transfer';
import { awaitTransferProof, bankTransferPaymentPrompt } from './shared/bank-transfer-proof';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { notifyOwnerNewDonation } from './shared/notify-owner';
import { createNotification } from './shared/notifications';
import { checkTierLimit } from '@/lib/tier-limits';
// handlePostCompletion and recordPlatformFee removed from I've Paid path (#173)
// Stage 2 (processSuccessfulPayment) and Stage 3 (sendProactiveConfirmation) now own these effects
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { getPoweredByFooter } from '@/lib/whitelabel';
import { isToggleColumnMissing } from '@/lib/utils/campaign-column-fallback';
import { buildSavedCardOffer, handleSavedCardInput } from './shared/saved-card-flow';
import { buildListItem } from '../utils/truncate';
import { randomUUID } from 'crypto';
import { canonicalPublicOrigin } from '@/lib/url';
import { encodePaymentId } from '@/lib/payments/pay-link-code';
import { campaignAttemptPaymentId, campaignAttemptShortReference } from '@/lib/campaigns/donation-attempt-ref';

/**
 * One online checkout per donation attempt. The key is made on the server when the donor
 * confirms, and kept while the same attempt is shown again. The short reference is checked
 * against this business's donation records; on a clash with another payment a new key is drawn.
 */
async function resolveDonationAttempt(ctx: FlowContext): Promise<{ key: string; paymentId: string; ref: string } | null> {
  const sd = ctx.session.session_data;
  const businessId = ctx.business?.id;
  const campaignId = sd.campaign_id as string | undefined;
  if (!businessId || !campaignId) return null;
  let key = sd.donation_attempt_key as string | undefined;
  for (let tries = 0; tries < 3; tries++) {
    if (!key) key = randomUUID();
    const paymentId = campaignAttemptPaymentId(businessId, campaignId, key);
    const ref = campaignAttemptShortReference(paymentId);
    const { data, error } = await ctx.supabase.from('campaign_donations')
      .select('payment_id').eq('business_id', businessId).eq('reference_code', ref).limit(5);
    if (error) return null;
    const rows = (data || []) as Array<{ payment_id: string | null }>;
    if (rows.length === 0 || rows.some(r => r.payment_id === paymentId)) {
      sd.donation_attempt_key = key;
      return { key, paymentId, ref };
    }
    key = undefined;
  }
  return null;
}

const EXPANDED_CAMPAIGN_SELECT = 'id, title, description, goal_amount, raised_amount, donor_count, end_date, allow_after_end_date, allow_after_goal_met' as const;
const LEGACY_CAMPAIGN_SELECT = 'id, title, description, goal_amount, raised_amount, donor_count, end_date' as const;

const selectCampaignStep: FlowStepConfig = {
  id: 'select_campaign',

  async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
    if (!ctx.business) return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];

    const today = new Date().toISOString().split('T')[0];

    // Try expanded select including donation-continuation toggles (Migration 199).
    // If the toggle columns don't exist yet, fall back to legacy select.
    // The ?? true fallback in the filter below defaults both toggles to "allow"
    // (preserving current behaviour for pre-migration databases).
    let { data: allCampaigns, error: queryError } = await ctx.supabase
      .from('campaigns')
      .select(EXPANDED_CAMPAIGN_SELECT)
      .eq('business_id', ctx.business.id)
      .eq('status', 'active')
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(20);

    if (queryError) {
      if (isToggleColumnMissing(queryError)) {
        // Migration 199 not applied — retry without toggle columns
        const legacy = await ctx.supabase
          .from('campaigns')
          .select(LEGACY_CAMPAIGN_SELECT)
          .eq('business_id', ctx.business.id)
          .eq('status', 'active')
          .is('deleted_at', null)
          .order('created_at', { ascending: false })
          .limit(20);
        if (legacy.error) {
          logger.withContext({ op: 'crowdfunding.select-campaign', ...safeLogErrorContext(legacy.error) })
            .error('[CROWDFUNDING] Legacy campaign query failed');
          return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'crowdfunding.load_error') }];
        }
        allCampaigns = legacy.data as typeof allCampaigns;
      } else {
        // Unrelated error (auth, RLS, network, etc.) — do not show "no campaigns"
        logger.withContext({ op: 'crowdfunding.select-campaign', ...safeLogErrorContext(queryError) })
          .error('[CROWDFUNDING] Campaign query failed');
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'crowdfunding.load_error') }];
      }
    }

    // Filter: exclude campaigns past end date or that met their goal.
    // When toggle columns are absent (legacy fallback), ?? true preserves
    // current behaviour — all donations allowed.
    const campaigns = (allCampaigns || []).filter(c => {
      const allowAfterEnd = (c as Record<string, unknown>).allow_after_end_date ?? true;
      const allowAfterGoal = (c as Record<string, unknown>).allow_after_goal_met ?? true;
      if (c.end_date && c.end_date < today && !allowAfterEnd) return false;
      if (c.goal_amount > 0 && c.raised_amount >= c.goal_amount && !allowAfterGoal) return false;
      return true;
    }).slice(0, 10);

    if (!campaigns || campaigns.length === 0) {
      return [{
        type: 'buttons',
        body: getFlowCopy(ctx.copyLang, 'crowdfunding.no_campaigns'),
        buttons: [
          { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.back_to_menu') },
        ],
      }];
    }

    const country = (ctx.business.country_code || 'NG') as CountryCode;

    // Store campaign titles in session for BotService step-owned input matching
    ctx.session.session_data._campaign_titles = campaigns.map(c => c.title);

    return [{
      type: 'list',
      title: getFlowCopy(ctx.copyLang, 'crowdfunding.active_campaigns'),
      body: getFlowCopy(ctx.copyLang, 'crowdfunding.select_campaign'),
      buttonLabel: getFlowCopy(ctx.copyLang, 'crowdfunding.view_campaigns'),
      items: campaigns.map(c => {
        const progress = c.goal_amount > 0
          ? Math.round((c.raised_amount / c.goal_amount) * 100)
          : 0;
        return buildListItem({
          name: c.title,
          detail: `${formatCurrency(c.raised_amount, country)} raised (${progress}%) - ${c.donor_count} donors`,
          postbackText: `campaign_${c.id}`,
        });
      }),
    }];
  },

  async validate(input: string, ctx: FlowContext) {
    if (input === 'go_back') {
      return { valid: true, data: { _campaign_action: 'back_to_menu' } };
    }

    if (!ctx.business) {
      return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic') };
    }

    // Try postback ID first (campaign_<uuid>)
    let campaign: Record<string, unknown> | null = null;
    if (input.startsWith('campaign_')) {
      const campaignId = input.replace('campaign_', '');
      // Tenant-scoped: must belong to ctx.business.id
      const { data, error } = await ctx.supabase
        .from('campaigns')
        .select('*')
        .eq('id', campaignId)
        .eq('business_id', ctx.business.id)
        .single();
      if (!error && data) campaign = data as Record<string, unknown>;
    }

    // Fallback: name match or numeric index against business-scoped eligible campaigns
    if (!campaign) {
      const todayFetch = new Date().toISOString().split('T')[0];
      const { data: allCampaigns } = await ctx.supabase
        .from('campaigns')
        .select('*')
        .eq('business_id', ctx.business.id)
        .eq('status', 'active')
        .is('deleted_at', null)
        .order('created_at', { ascending: false })
        .limit(20);

      const eligible = (allCampaigns || []).filter((c: Record<string, unknown>) => {
        const allowEnd = (c.allow_after_end_date ?? true) as boolean;
        const allowGoal = (c.allow_after_goal_met ?? true) as boolean;
        if (c.end_date && (c.end_date as string) < todayFetch && !allowEnd) return false;
        if ((c.goal_amount as number) > 0 && (c.raised_amount as number) >= (c.goal_amount as number) && !allowGoal) return false;
        return true;
      });

      if (eligible.length > 0) {
        const lower = input.trim().toLowerCase();
        // Numeric index (1, 2, 3…)
        const numIdx = parseInt(lower, 10) - 1;
        if (!isNaN(numIdx) && numIdx >= 0 && numIdx < eligible.length) {
          campaign = eligible[numIdx] as Record<string, unknown>;
        }
        if (!campaign) {
          // Exact name match
          const exactMatch = eligible.find((c: Record<string, unknown>) => (c.title as string).toLowerCase() === lower);
          if (exactMatch) {
            campaign = exactMatch as Record<string, unknown>;
          } else {
            // Substring match — unique only (fail closed on ambiguity)
            const subMatches = eligible.filter((c: Record<string, unknown>) => {
              const title = (c.title as string).toLowerCase();
              return title.includes(lower) || lower.includes(title);
            });
            if (subMatches.length === 1) {
              campaign = subMatches[0] as Record<string, unknown>;
            } else if (subMatches.length > 1) {
              const names = subMatches.map((c: Record<string, unknown>) => `• ${c.title}`).join('\n');
              return { valid: false, errorMessage: `Multiple campaigns match. Which one?\n\n${names}` };
            }
          }
        }
      }
    }

    if (!campaign) {
      return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'crowdfunding.not_found') };
    }

    // Re-check eligibility (campaign state may have changed)
    const todayStr = new Date().toISOString().split('T')[0];
    const allowAfterEnd = (campaign.allow_after_end_date ?? true) as boolean;
    const allowAfterGoal = (campaign.allow_after_goal_met ?? true) as boolean;
    if (campaign.end_date && (campaign.end_date as string) < todayStr && !allowAfterEnd) {
      return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'crowdfunding.campaign_ended') };
    }
    if ((campaign.goal_amount as number) > 0 && (campaign.raised_amount as number) >= (campaign.goal_amount as number) && !allowAfterGoal) {
      return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'crowdfunding.campaign_reached_goal') };
    }

    return {
      valid: true,
      data: {
        campaign_id: campaign.id,
        campaign_title: campaign.title,
        campaign_goal: campaign.goal_amount,
        campaign_raised: campaign.raised_amount,
        campaign_donors: campaign.donor_count,
        campaign_min_donation: campaign.min_donation ?? null,
        campaign_max_donation: campaign.max_donation ?? null,
        campaign_allow_after_goal_met: allowAfterGoal,
      },
    };
  },

  async next(ctx: FlowContext) {
    if (ctx.session.session_data._campaign_action === 'back_to_menu') {
      delete ctx.session.session_data._campaign_action;
      return 'select_capability';
    }
    return 'campaign_view';
  },
};

const campaignViewStep: FlowStepConfig = {
  id: 'campaign_view',

  async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
    const sd = ctx.session.session_data;
    const country = (ctx.business?.country_code || 'NG') as CountryCode;
    const goal = sd.campaign_goal as number;
    const raised = sd.campaign_raised as number;
    const donors = sd.campaign_donors as number;
    const progress = goal > 0 ? Math.round((raised / goal) * 100) : 0;

    // Text progress bar
    const barLength = 20;
    const filled = Math.min(barLength, Math.round((Math.min(progress, 100) / 100) * barLength));
    const bar = '█'.repeat(filled) + '░'.repeat(Math.max(0, barLength - filled));

    const message = [
      `*${sd.campaign_title}*`,
      '',
      `${bar} ${progress}%`,
      `${formatCurrency(raised, country)} of ${formatCurrency(goal, country)} goal`,
      `${donors} donor${donors !== 1 ? 's' : ''}`,
    ].join('\n');

    return [
      { type: 'text', text: message },
      {
        type: 'buttons',
        body: getFlowCopy(ctx.copyLang, 'crowdfunding.donate_prompt'),
        buttons: [
          { id: 'donate_yes', title: getFlowCopy(ctx.copyLang, 'crowdfunding.donate_now') },
          { id: 'donate_back', title: getFlowCopy(ctx.copyLang, 'crowdfunding.back_to_campaigns') },
        ],
      },
    ];
  },

  async validate(input: string, ctx: FlowContext) {
    const lower = input.toLowerCase().trim();
    if (lower === 'donate_yes' || lower === 'donate' || lower === 'yes') return { valid: true, data: {} };
    if (lower === 'donate_back' || lower === 'back') return { valid: true, data: { go_back: true } };
    return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'crowdfunding.donate_hint') };
  },

  async next(ctx: FlowContext) {
    if (ctx.session.session_data.go_back) {
      delete ctx.session.session_data.go_back;
      return 'select_campaign';
    }
    return 'enter_donation_amount';
  },
};

const enterDonationAmountStep: FlowStepConfig = {
  id: 'enter_donation_amount',

  async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
    const cc = (ctx.business?.country_code || 'NG') as CountryCode;
    const sd = ctx.session.session_data;
    const minDonation = (sd.campaign_min_donation as number) || null;
    const maxDonation = (sd.campaign_max_donation as number) || null;

    let hint = 'Enter the amount:';
    if (minDonation && maxDonation) {
      hint = `Enter an amount between ${formatCurrency(minDonation, cc)} and ${formatCurrency(maxDonation, cc)}:`;
    } else if (minDonation) {
      hint = `Enter the amount (minimum ${formatCurrency(minDonation, cc)}):`;
    } else if (maxDonation) {
      hint = `Enter the amount (maximum ${formatCurrency(maxDonation, cc)}):`;
    }

    return [{ type: 'text', text: `How much would you like to donate? ${hint}\n\n_Type *cancel* to go back._` }];
  },

  async validate(input: string, ctx: FlowContext) {
    // Escape hatch: allow user to go back or cancel
    const lower = input.toLowerCase().trim();
    if (lower === 'cancel' || lower === 'back' || lower === 'exit') {
      return { valid: true, data: { _donation_back: true } };
    }

    const amount = Math.round(parseFloat(input.replace(/[^0-9.]/g, '')) * 100) / 100;
    const cc = (ctx.business?.country_code || 'NG') as CountryCode;
    const sd = ctx.session.session_data;
    const minDonation = (sd.campaign_min_donation as number) || 1;
    const maxDonation = (sd.campaign_max_donation as number) || null;

    if (!amount || isNaN(amount) || amount < minDonation) {
      return { valid: false, errorMessage: `Please enter a valid amount (minimum ${formatCurrency(minDonation, cc)}).` };
    }
    // Platform-wide hard cap (prevents accidental huge entries)
    const platformMax = 10_000_000;
    const effectiveMax = maxDonation ? Math.min(maxDonation, platformMax) : platformMax;
    if (amount > effectiveMax) {
      return { valid: false, errorMessage: maxDonation
        ? `Maximum donation for this campaign is ${formatCurrency(maxDonation, cc)}.`
        : `Maximum amount is ${formatCurrency(platformMax, cc)}.` };
    }

    // Re-check goal in case it was reached while user was typing
    if (sd.campaign_allow_after_goal_met === false) {
      const { data: fresh } = await ctx.supabase
        .from('campaigns')
        .select('raised_amount, goal_amount')
        .eq('id', sd.campaign_id as string)
        .single();
      if (fresh && fresh.goal_amount > 0 && fresh.raised_amount >= fresh.goal_amount) {
        return { valid: false, errorMessage: 'This campaign just reached its goal and is no longer accepting donations. Thank you!' };
      }
    }

    return { valid: true, data: { donation_amount: amount } };
  },

  async next(ctx: FlowContext) {
    if (ctx.session.session_data._donation_back) {
      delete ctx.session.session_data._donation_back;
      return 'campaign_view';
    }
    return 'enter_donor_name';
  },
};

const enterDonorNameStep: FlowStepConfig = {
  id: 'enter_donor_name',

  async skipIf(ctx: FlowContext): Promise<boolean> {
    // Skip if user already has a profile with a name
    if (ctx.session.user_id) {
      const { data: profile } = await ctx.supabase
        .from('profiles')
        .select('first_name')
        .eq('id', ctx.session.user_id)
        .maybeSingle();
      if (profile?.first_name) {
        ctx.session.session_data.donor_display_name = `${profile.first_name}`;
        return true;
      }
    }
    return false;
  },

  async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
    return [{
      type: 'buttons',
      body: getFlowCopy(ctx.copyLang, 'crowdfunding.name_ask'),
      buttons: [
        { id: 'donate_anonymous', title: getFlowCopy(ctx.copyLang, 'crowdfunding.stay_anonymous') },
      ],
    }];
  },

  async validate(input: string, ctx: FlowContext) {
    if (input === 'donate_anonymous') {
      return { valid: true, data: { donor_display_name: null } };
    }
    const name = input.trim();
    if (!name || name.length < 2) {
      return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'crowdfunding.name_hint') };
    }
    return { valid: true, data: { donor_display_name: name } };
  },

  async next() {
    return 'confirm_donation';
  },
};

const confirmDonationStep: FlowStepConfig = {
  id: 'confirm_donation',

  async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
    const sd = ctx.session.session_data;
    const country = (ctx.business?.country_code || 'NG') as CountryCode;

    return [{
      type: 'buttons',
      body: `Donate ${formatCurrency(sd.donation_amount as number, country)} to *${sd.campaign_title}*?`,
      buttons: [
        { id: 'confirm_yes', title: getFlowCopy(ctx.copyLang, 'crowdfunding.confirm') },
        { id: 'confirm_cancel', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
      ],
    }];
  },

  async validate(input: string, ctx: FlowContext) {
    // Each confirmed donation is its own attempt, with its own checkout.
    if (input === 'confirm_yes') return { valid: true, data: { donation_attempt_key: randomUUID(), donation_attempt_payment_id: null } };
    if (input === 'confirm_cancel') return { valid: true, data: { cancelled: true } };
    return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'crowdfunding.confirm_hint') };
  },

  async next(ctx: FlowContext) {
    if (ctx.session.session_data.cancelled) {
      await ctx.sender.sendText({ to: ctx.from, text: getFlowCopy(ctx.copyLang, 'crowdfunding.donation_cancelled') });
      return null; // End flow
    }
    return 'donation_payment';
  },
};

const donationPaymentStep: FlowStepConfig = {
  id: 'donation_payment',

  // #1714 (ACC-008): once the prompt has shown the payment buttons, the session waits on await_donation_payment, so the
  // first "I've Sent Transfer" / "I've Paid" tap is handled there. The executor saves current_step after the prompt,
  // which overwrote the old direct bot_sessions write. The saved-card offer, the PIN wait and failures stay here.
  nextAfterPrompt(ctx: FlowContext) {
    const sd = ctx.session.session_data;
    if (!sd._donation_await_next) return undefined;
    delete sd._donation_await_next;
    return 'await_donation_payment';
  },

  async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
    const sd = ctx.session.session_data;
    // #393: Suppress re-prompt while awaiting saved-card PIN entry
    if (sd._awaiting_card_pin) return [];
    const amount = sd.donation_amount as number;
    const country = (ctx.business?.country_code || 'NG') as CountryCode;

    // CAP-001 Point C: Verify CURRENT capability before CREATE_NEW donation
    if (ctx.business) {
      const { requireCurrentCapability } = await import('./shared/capability-guard');
      const capGuard = await requireCurrentCapability(ctx.supabase, {
            session: { id: ctx.session.id, version: ctx.session.version, session_data: ctx.session.session_data },
        businessId: ctx.business.id,
        capability: 'crowdfunding',
        action: 'create_new',
      });
      if (!capGuard.allowed) { if (capGuard.recoveryStatus === 'stale') return [];
        return [{ type: 'text' as const, text: await ctx.t(capGuard.customerMessage) }];
      }
    }

    // ── Tier limit check for giving/donations ──
    if (ctx.business) {
      const tierResult = await checkTierLimit(
        ctx.supabase,
        ctx.business.id,
        'giving',
        ctx.business.subscription_tier,
      );
      if (!tierResult.allowed) {
        return [{ type: 'text', text: await ctx.t('⚠️ This account has reached its monthly limit.\n💬 Please contact the business owner.') }];
      }
      if (tierResult.softBlock) {
        createNotification(ctx.supabase, {
          businessId: ctx.business.id,
          type: 'tier_limit_warning',
          channel: 'in_app',
          subject: 'Donation limit approaching',
          body: `You've received ${tierResult.current}/${tierResult.limit} donations this month. Upgrade for more.`,
        }).catch(err => logger.withContext({ op: 'crowdfunding.tier-limit-notify', ...safeLogErrorContext(err) }).error('[CROWDFUNDING] Failed to create tier limit notification'));
      }
    }

    // Generate reference (the online checkout below uses the attempt's own reference)
    let refCode = `DON-${Date.now().toString(36).toUpperCase()}`;

    // Use name from the donor name step (or profile if skipped)
    const donorName = (sd.donor_display_name as string) || '';

    // #389: Saved-card offer — check BEFORE payment link
    const savedCardOffer = await buildSavedCardOffer(ctx, amount, { transactionCategory: 'giving' });
    if (savedCardOffer) {
      sd._saved_method_id = savedCardOffer.display.id;
      sd._pending_deposit = amount;
      sd.donation_ref_code = refCode;
      sd.donation_attempt_payment_id = null;
      sd.donor_name = donorName;
      return [savedCardOffer.prompt];
    }

    // Initialize payment, bound to this donor's attempt
    const attempt = await resolveDonationAttempt(ctx);
    if (attempt) refCode = attempt.ref;
    const { initializePayment } = await import('./shared/payment');
    const result = !attempt ? null : await initializePayment(ctx.supabase, {
      userId: ctx.session.user_id || '',
      amount,
      referenceCode: refCode,
      campaignAttemptKey: attempt.key,
      donationReferenceCode: attempt.ref,
      businessName: ctx.business?.name || '',
      phone: ctx.from,
      countryCode: country,
      gatewayOverride: ctx.business?.payment_gateway || null,
      businessId: ctx.business?.id,
      campaignId: sd.campaign_id as string,
      donorName,
      inboundChannelId: ctx.session.session_data._inbound_channel_id as string | undefined,
      confirmationOrigin: 'whatsapp' as const,
      transactionCategory: 'giving',
    });

    // Store reference for verification
    sd.donation_ref_code = refCode;
    sd.donation_attempt_payment_id = attempt?.paymentId ?? null;
    sd.donor_name = donorName;

    // Check if business qualifies for direct bank transfer
    const { qualifies: _btQualifies, bankAccount, platformSettings: ps } = await checkBankTransferEligibility(ctx.supabase, {
      businessId: ctx.business!.id,
      countryCode: country,
      subscriptionTier: ctx.business?.subscription_tier || 'free',
      amount,
    });

    if (!result) {
      // Payment gateway failed — but bank transfer may still be available
      if (bankAccount) {
        const transferRef = await createPendingTransfer(ctx.supabase, {
          businessId: ctx.business!.id,
          entityId: { campaign_id: sd.campaign_id as string },
          customerPhone: ctx.from,
          customerName: donorName || 'Anonymous',
          amount,
          countryCode: country,
          transferExpiryHours: ps.transfer_expiry_hours,
        });
        if (!transferRef) return [{ type: 'text' as const, text: await ctx.t('⚠️ Unable to create bank transfer.\n👉 Please try again or use the online payment link.') }];
        sd.bank_transfer_reference = transferRef;
        sd.bank_transfer_offered = true;
        sd.bank_transfer_amount = amount;

        // #1714 (ACC-008): the move to the await step is made by nextAfterPrompt; a direct write here was overwritten.
        sd._donation_await_next = true;

        return [
          {
            type: 'text',
            text: [
              `🏦 *Bank Transfer Payment*`,
              '',
              `*Campaign:* ${sd.campaign_title}`,
              `*Amount:* ${formatCurrency(amount, country)}`,
              `*Ref:* ${refCode}`,
              '',
              `Transfer to:`,
              formatBankTransferBlock(bankAccount, formatCurrency(amount, country), transferRef),
            ].join('\n'),
          },
          {
            type: 'buttons',
            body: 'Tap below after transferring:',
            buttons: [...BANK_ONLY_BUTTONS],
          },
        ];
      }

      return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'crowdfunding.link_failed') }];
    }

    // Gateway succeeded — store payment reference
    sd.payment_reference = result.reference;
    // Donors always get the waaiio.com pay link for their own payment.
    // A result exists only when an attempt was resolved above.
    const payUrl = `${canonicalPublicOrigin()}/api/pay?ref=${encodePaymentId(attempt!.paymentId)}`;

    if (bankAccount) {
      // Dual-option: online + bank transfer. The transfer names the online
      // checkout so it closes once that is paid (Owner 2026-12-06, M589).
      const transferRef = await createPendingTransfer(ctx.supabase, {
        businessId: ctx.business!.id,
        entityId: { campaign_id: sd.campaign_id as string },
        customerPhone: ctx.from,
        customerName: donorName || 'Anonymous',
        amount,
        countryCode: country,
        transferExpiryHours: ps.transfer_expiry_hours,
        metadata: { online_payment_reference: result.reference },
      });
      if (!transferRef) return [{ type: 'text' as const, text: await ctx.t('⚠️ Unable to create bank transfer.\n👉 Please try again or use the online payment link.') }];
      sd.bank_transfer_reference = transferRef;
      sd.bank_transfer_offered = true;
      sd.bank_transfer_amount = amount;

      // #1714 (ACC-008): the move to the await step is made by nextAfterPrompt; a direct write here was overwritten.
      sd._donation_await_next = true;

      return [
        {
          type: 'text',
          text: [
            `Thank you for your generosity! 🙏`,
            '',
            `*Campaign:* ${sd.campaign_title}`,
            `*Amount:* ${formatCurrency(amount, country)}`,
            `*Ref:* ${refCode}`,
            '',
            `*Option 1 — Pay Online* 👇`,
            payUrl,
            '',
            `*Option 2 — Bank Transfer* 🏦`,
            formatBankTransferBlock(bankAccount, formatCurrency(amount, country), transferRef),
          ].join('\n'),
        },
        {
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'payment.complete_payment'),
          buttons: [
            { id: sd.payment_reference ? `i_paid_ref:${sd.payment_reference}` : 'i_paid_online', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid_online') },
            { id: 'sent_transfer', title: getFlowCopy(ctx.copyLang, 'payment.ive_sent_transfer') },
            { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
          ],
        },
      ];
    }

    // Standard online-only flow
    // #1714 (ACC-008): the move to the await step is made by nextAfterPrompt; a direct write here was overwritten.
    sd._donation_await_next = true;

    return [
      {
        type: 'text',
        text: [
          `Thank you for your generosity! 🙏`,
          '',
          `*Campaign:* ${sd.campaign_title}`,
          `*Amount:* ${formatCurrency(amount, country)}`,
          `*Ref:* ${refCode}`,
          '',
          `Pay here 👇`,
          payUrl,
          '',
          `⚠️ Your confirmation will arrive automatically after payment.`,
        ].join('\n'),
      },
      {
        type: 'buttons',
        body: getFlowCopy(ctx.copyLang, 'payment.tap_after_transfer'),
        buttons: [
          { id: sd.payment_reference ? `i_paid_ref:${sd.payment_reference}` : 'i_paid', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid') },
          { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
        ],
      },
    ];
  },

  async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
    // #389: Handle saved-card input
    const d = ctx.session.session_data;
    if (d._saved_method_id || d._awaiting_card_pin) {
      const donRef = d.donation_ref_code as string || 'DON';
      // #389 B5: Generate reference ONCE, persist in session for PIN/retry reuse
      let savedCardRef = d._saved_card_attempt_ref as string | undefined;
      if (!savedCardRef) {
        savedCardRef = `${donRef}-saved-${Date.now().toString(36)}`;
        d._saved_card_attempt_ref = savedCardRef;
      }
      const savedResult = await handleSavedCardInput(input, ctx, {
        amount: d._pending_deposit as number || d.donation_amount as number,
        reference: savedCardRef,
        entityId: { campaignId: d.campaign_id as string },
        transactionCategory: 'giving',
        donorName: (d.donor_name as string) || null,
      });
      if (savedResult) return savedResult;
    }
    return { valid: true };
  },

  async next(ctx: FlowContext) {
    const d = ctx.session.session_data;
    // Stay on step while awaiting saved-card PIN
    if (d._awaiting_card_pin) return 'donation_payment';
    // #389: Saved-card outcomes
    if (d._saved_card_paid) {
      delete d._saved_card_attempt_ref; // #389 B5: Clear stable ref on success
      const paymentId = d._saved_card_payment_id as string;
      if (paymentId) {
        // #389 B4: Donation intent now created INSIDE the adapter (charge-saved.ts / saved-payment-adapter.ts)
        // before provider dispatch — no after-charge call needed here.

        const { reconcilePayment } = await import('@/lib/payments/reconcile');
        const result = await reconcilePayment(ctx.supabase, paymentId, 'saved_card');
        const isComplete = result.lifecycle?.status === 'completed'
          || result.lifecycle?.status === 'already_completed'
          || result.lifecycle?.status === 'not_deliverable';
        if (!isComplete) {
          d.payment_reference = `${d.donation_ref_code as string}-saved`;
          return 'await_donation_payment';
        }
      }
      return null;
    }
    if (d._saved_card_indeterminate || d._saved_card_requires_auth) {
      d.payment_reference = `${d.donation_ref_code as string}-saved`;
      return 'await_donation_payment';
    }
    if (d._saved_card_cancelled) {
      delete d._saved_card_attempt_ref; // #389 B5: Clear stable ref on cancel
      // CAS: cancel donation only while still pending
      const donRef = d.donation_ref_code as string;
      if (donRef) {
        await ctx.supabase.from('campaign_donations')
          .update({ status: 'cancelled' })
          .eq('reference_code', donRef)
          .in('status', ['pending']);
      }
      await ctx.sender.sendText({ to: ctx.from, text: getFlowCopy(ctx.copyLang, 'crowdfunding.donation_cancelled') });
      return null;
    }
    if (d._skip_saved_card && d._saved_method_id) {
      delete d._saved_method_id;
      delete d._saved_card_attempt_ref; // #389 B5: Clear stable ref when switching to new card
      return 'donation_payment';
    }
    return 'await_donation_payment';
  },
};

const awaitDonationPaymentStep: FlowStepConfig = {
  id: 'await_donation_payment',
  acceptsMedia: true,

  async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
    const sd = ctx.session.session_data;
    const pRef = sd.payment_reference as string | undefined;
    if (sd.bank_transfer_offered) {
      return [await bankTransferPaymentPrompt(sd, ctx.copyLang, ctx.t)];
    }
    return [{
      type: 'buttons',
      body: getFlowCopy(ctx.copyLang, 'payment.tap_after_transfer'),
      buttons: [
        { id: pRef ? `i_paid_ref:${pRef}` : 'i_paid', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid') },
        { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
      ],
    }];
  },

  async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
    const text = input.toLowerCase();
    const sd = ctx.session.session_data;

    if ((text === 'cancel' || text === 'go_back')) {
      // CAS guard: cancel donation only while still pending (#173)
      const refCode = sd.donation_ref_code as string;
      // An online attempt's donation is matched by its own payment as well as its reference.
      const attemptPaymentId = sd.donation_attempt_payment_id as string | null | undefined;
      if (refCode) {
        let cancelQuery = ctx.supabase
          .from('campaign_donations')
          .update({ status: 'cancelled' })
          .eq('reference_code', refCode);
        if (attemptPaymentId) cancelQuery = cancelQuery.eq('payment_id', attemptPaymentId);
        const { data: cancelResult, error: cancelErr } = await cancelQuery
          .in('status', ['pending'])
          .select('id');

        if (cancelErr) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic_retry') };
        }

        if (!cancelResult?.length) {
          let donQuery = ctx.supabase.from('campaign_donations')
            .select('status').eq('reference_code', refCode);
          if (attemptPaymentId) donQuery = donQuery.eq('payment_id', attemptPaymentId);
          const { data: don } = await donQuery.maybeSingle();
          if (don?.status === 'success') {
            // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
            return { valid: true, data: { _action: 'already_confirmed' } };
          }
          if (don?.status === 'cancelled') {
            // Already cancelled — treat as established
          } else {
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic_retry') };
          }
        }

        if (sd.bank_transfer_reference) {
          await ctx.supabase
            .from('pending_transfers')
            .update({ status: 'cancelled' })
            .eq('reference_code', sd.bank_transfer_reference as string);
        }
      }
      await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(`❌ Donation to *${ctx.business?.name || 'organization'}* cancelled.\n👉 Send *Hi* to start over.`) });
      return { valid: true, data: { _action: 'cancel' } };
    }

    // ── Bank transfer proof: image uploaded ──
    if (ctx.mediaType === 'image' && ctx.mediaUrl && sd.bank_transfer_reference) {
      const transferRef = sd.bank_transfer_reference as string;
      const expectedAmount = sd.bank_transfer_amount as number;
      const cc = (ctx.business?.country_code || 'NG') as CountryCode;
      const currency = getCurrencyCode(cc);

      const ocr = await analyzeReceipt(ctx.mediaUrl, expectedAmount, transferRef, currency);
      const ocrMatches = receiptMatchesExpected(ocr, expectedAmount, transferRef);

      // #736 Finding 2: Route through atomic submit_transfer_proof RPC
      const proofResult = await submitTransferProof(ctx.supabase, {
        referenceCode: transferRef, businessId: ctx.business!.id,
        proofType: 'screenshot', proofImageUrl: ctx.mediaUrl, proofText: null,
        ocrResult: ocr.confidence > 0 ? { amount: ocr.amount, reference: ocr.reference,
          sender_name: ocr.senderName, bank_name: ocr.bankName, date: ocr.date,
          confidence: ocr.confidence, fields_match: ocrMatches } : null,
        verifiedByOcr: ocrMatches,
      });
      if (!proofResult.submitted) {
        return { valid: false, errorMessage: 'This transfer has expired. Please start a new donation.' };
      }

      if (ctx.business) {
        const donorName = (sd.donor_display_name as string) || 'Anonymous';
        notifyOwnerNewDonation({
          supabase: ctx.supabase,
          sender: ctx.sender,
          businessId: ctx.business.id,
          businessName: ctx.business.name,
          countryCode: cc,
          referenceCode: transferRef,
          donorName,
          amount: expectedAmount,
          campaignTitle: `${sd.campaign_title as string} (Bank Transfer)`,
        }).catch(err => logger.withContext({ op: 'crowdfunding.transfer-notify', ...safeLogErrorContext(err) }).error('[CROWDFUNDING] Transfer notify error'));

        createNotification(ctx.supabase, {
          businessId: ctx.business.id,
          type: 'transfer_proof_received',
          channel: 'whatsapp',
          body: `Transfer proof received from ${donorName} for ${formatCurrency(expectedAmount, cc)} donation. Ref: ${transferRef}. Confirm in Dashboard → Pending Transfers.`,
        }).catch(err => logger.withContext({ op: 'crowdfunding.transfer-notification', ...safeLogErrorContext(err) }).error('[CROWDFUNDING] Transfer notification error'));
      }

      const ocrHint = ocrMatches ? `\n\n🤖 _Receipt details match your payment reference._` : '';
      await ctx.sender.sendText({
        to: ctx.from,
        text: await ctx.t(`✅ Payment proof received. *${ctx.business?.name || 'The organization'}* will review and confirm your donation shortly.\n\nRef: *${transferRef}*${ocrHint}\n\nSend *Hi* to continue.`),
      });
      return { valid: true, data: { _action: 'transfer_proof_sent' } };
    }

    // ── "I've Sent Transfer" button ──
    if (text === 'sent_transfer' || text === "i've sent transfer" || text === 'i_sent_transfer') {
      if (!sd.bank_transfer_reference) {
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.no_bank_ref') };
      }
      return awaitTransferProof(sd);
    }

    // ── Text proof after tapping "I've Sent Transfer" ──
    // #736 Finding 2: Route typed proof through atomic RPC
    if (sd._awaiting_transfer_proof && text && !isIvePaidInput(text)) {
      const textProofResult = await submitTransferProof(ctx.supabase, {
        referenceCode: sd.bank_transfer_reference as string, businessId: ctx.business!.id,
        proofType: 'text', proofImageUrl: null, proofText: input.trim(),
        ocrResult: null, verifiedByOcr: false,
      });
      if (!textProofResult.submitted) {
        return { valid: false, errorMessage: 'This transfer has expired. Please start a new donation.' };
      }
      await ctx.sender.sendText({
        to: ctx.from,
        text: await ctx.t(`✅ Transfer reference received. *${ctx.business?.name || 'The organization'}* will review and confirm your donation shortly.\n\nRef: *${sd.bank_transfer_reference}*\n\nSend *Hi* to continue.`),
      });
      return { valid: true, data: { _action: 'transfer_proof_sent' } };
    }

    const ivePaidResult = parseIvePaidInput(text);
    if (ivePaidResult.recognized) {
      const ref = ctx.session.session_data.payment_reference as string;

      // #219: If locator doesn't match active session reference, route through
      // recoverByPaymentReference — do NOT substitute the active session's reference.
      if (ivePaidResult.paymentRef && ref && ivePaidResult.paymentRef !== ref) {
        const { recoverByPaymentReference } = await import('@/lib/payments/stale-payment-recovery');
        const { data: recBiz } = await ctx.supabase.from('businesses')
          .select('country_code').eq('id', ctx.session.business_id).single();
        const cc = (recBiz?.country_code || 'NG') as import('@/lib/constants').CountryCode;
        const recoveryResult = await recoverByPaymentReference(
          { supabase: ctx.supabase, businessId: ctx.session.business_id!, userId: ctx.session.user_id || null, phone: ctx.from, countryCode: cc },
          ivePaidResult.paymentRef,
        );
        await ctx.sender.sendText({ to: ctx.from, text: recoveryResult.message });
        // #219: Keep active session at current step — do not end Payment B because of old Payment A button
        return { valid: false };
      }

      // Transfer-only payment: nothing online to verify, so ask for the receipt.
      if (!ref && sd.bank_transfer_reference) return awaitTransferProof(sd);
      if (!ref) return { valid: false, errorMessage: "We couldn't verify your donation. If you've already paid, please contact the organization." };

      // Converge through canonical Payment Authority (#173)
      const { verifyAndReconcilePayment } = await import('@/lib/payments/bot-recovery');
      const recovery = await verifyAndReconcilePayment(ctx.supabase, ref);

      if (recovery.outcome === 'completed' || recovery.outcome === 'not_deliverable') {
        // #389: Stage-3 owns customer confirmation — flow only sets action flag
        return { valid: true, data: { _action: 'payment_confirmed' } };
      }

      if (recovery.outcome === 'processing' || recovery.outcome === 'retryable') {
        await ctx.sender.sendText({
          to: ctx.from,
          text: await ctx.t('✅ Donation received! Your donation is being processed.\n\nYou\'ll get a confirmation shortly. If not, tap *I\'ve Paid* again.'),
        });
        return { valid: true, data: { _action: 'payment_processing' } };
      }

      if (recovery.outcome === 'not_paid') {
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.not_received') };
      }

      if (recovery.outcome === 'provider_error') {
        return { valid: false, errorMessage: "We couldn't verify your donation right now. If you've already paid, tap *I've Paid* again in a moment." };
      }

      return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic_retry') };
    }

    return { valid: false, errorMessage: "Tap *I've Paid* or *Cancel*." };
  },

  async next(ctx: FlowContext) {
    if (ctx.session.session_data._action === 'payment_processing') {
      return 'await_donation_payment';
    }
    return null;
  },
};

export const crowdfundingFlow: FlowDefinition = {
  type: 'payment', // Uses payment infrastructure
  steps: [
    selectCampaignStep,
    campaignViewStep,
    enterDonationAmountStep,
    enterDonorNameStep,
    confirmDonationStep,
    donationPaymentStep,
    awaitDonationPaymentStep,
  ],
};
