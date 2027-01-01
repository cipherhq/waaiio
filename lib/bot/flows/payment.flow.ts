import { bookingListRows, bookingPageSelection } from './shared/booking-list-pages';
import type { FlowDefinition, FlowContext, PromptMessage, ValidationResult } from './types';
import { getFlowCopy } from './flow-localization';
import { formatCurrency, getCurrencyCode, type CountryCode } from '@/lib/constants';
import { getCategoryLabels } from '@/lib/categoryConfig';
import { createWhatsAppUser, findUserByPhone } from './shared/user';
import { initializePayment } from './shared/payment';
import { getTermsPrompt, getBusinessTermsUrl } from './shared/terms';
import { notifyOwnerNewPayment } from './shared/notify-owner';
import { createNotification } from './shared/notifications';
import { getAuthorization, createPlan as createPaystackPlan, createSubscription as createPaystackSubscription } from '@/lib/payments/paystack-recurring';
import { createRecurringCheckout } from '@/lib/payments/stripe-recurring';
import { encodePaymentId } from '@/lib/payments/pay-link-code';
import { getCardToken } from '@/lib/payments/flutterwave-recurring';
import { checkBankTransferEligibility, createPendingTransfer, formatBankTransferBlock, submitTransferProof, BANK_ONLY_BUTTONS } from './shared/bank-transfer';
import { awaitTransferProof, bankTransferPaymentPrompt } from './shared/bank-transfer-proof';
import { parseIvePaidInput, isIvePaidInput } from '@/lib/bot/flows/shared/ive-paid-input';
import { analyzeReceipt, receiptMatchesExpected } from '@/lib/bot/receipt-ocr';
import { aiReceiptCheckLine } from './shared/ai-receipt-check';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { buildSavedCardOffer, handleSavedCardInput } from './shared/saved-card-flow';
import { safeButtons } from './shared/safe-interactive';
import { buildListItem } from '../utils/truncate';
import { canonicalPublicOrigin } from '@/lib/url';
import { getPoweredByFooter } from '@/lib/whitelabel';
import { customerFeeLinesInstead, customerFeeOnlineLines, customerFeePriceInstead } from '@/lib/payments/customerFeeDisplay';

export const paymentFlow: FlowDefinition = {
  type: 'payment',
  steps: [
    // ── Select Category (Tithe, Offering, etc.) ──
    {
      id: 'select_category',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        if (!ctx.business) return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];

        // Filter by service_type: giving capability → giving services, payment → all non-giving
        const isGiving = ctx.session.session_data.active_capability === 'giving';
        let query = ctx.supabase
          .from('services')
          .select('id, name, billing_type, recurring_interval, price')
          .eq('business_id', ctx.business.id)
          .eq('is_active', true);
        if (isGiving) {
          query = query.eq('service_type', 'giving');
        } else {
          query = query.neq('service_type', 'giving');
        }
        const { data: services } = await query.order('sort_order');

        if (!services || services.length === 0) {
          return [{ type: 'text', text: isGiving ? `No giving categories are set up yet. Please contact ${ctx.business?.name || 'the business'}.` : `No payment categories are set up yet. Please contact ${ctx.business?.name || 'the business'}.` }];
        }

        const cc = (ctx.business.country_code || 'NG') as CountryCode;
        const title = isGiving ? getFlowCopy(ctx.copyLang, 'payment.giving_title') : getFlowCopy(ctx.copyLang, 'payment.payment_title');
        const body = isGiving ? getFlowCopy(ctx.copyLang, 'payment.select_giving') : getFlowCopy(ctx.copyLang, 'payment.select_payment');
        return [{
          type: 'list',
          title,
          body,
          buttonLabel: getFlowCopy(ctx.copyLang, 'nav.choose'),
          items: bookingListRows(ctx, '_payment_category_list_page', services.map(s => {
            if (s.billing_type === 'recurring' && s.recurring_interval && s.price > 0) {
              const suffix = s.recurring_interval === 'weekly' ? '/week' : '/month';
              return buildListItem({
                name: s.name,
                detail: `${formatCurrency(s.price, cc)}${suffix}`,
                postbackText: s.id,
              });
            }
            return buildListItem({ name: s.name, postbackText: s.id });
          })),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const page = await bookingPageSelection(input, ctx, '_payment_category_list_page', this.prompt);
        if (page) return page;
        const exactRepeat = ctx.session.session_data._repeat_selection_id === input;
        delete ctx.session.session_data._repeat_selection_id;
        // First try exact ID match (list postback)
        const { data: service } = await ctx.supabase
          .from('services')
          .select('id, name, billing_type, recurring_interval, price, service_type, is_active')
          .eq('id', input)
          .eq('business_id', ctx.business!.id)
          .maybeSingle();

        if (exactRepeat && (!service?.is_active || (ctx.session.session_data.active_capability === 'giving' && service.service_type !== 'giving'))) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'invalidSelection') };
        }
        if (service) {
          return {
            valid: true,
            data: {
              service_id: service.id,
              service_name: service.name,
              service_billing_type: service.billing_type || 'one_time',
              service_recurring_interval: service.recurring_interval || null,
              service_price: service.price || 0,
            },
          };
        }

        // Fuzzy fallback: match by name (exact, substring) or numbered selection
        const isGiving = ctx.session.session_data.active_capability === 'giving';
        let allQuery = ctx.supabase
          .from('services')
          .select('id, name, billing_type, recurring_interval, price')
          .eq('business_id', ctx.business!.id)
          .eq('is_active', true);
        if (isGiving) {
          allQuery = allQuery.eq('service_type', 'giving');
        } else {
          allQuery = allQuery.neq('service_type', 'giving');
        }
        const { data: allServices } = await allQuery.order('sort_order');

        if (allServices && allServices.length > 0) {
          const lower = input.trim().toLowerCase();
          // Numbered selection (1, 2, 3…)
          const numIdx = parseInt(input.trim(), 10) - 1;
          if (!isNaN(numIdx) && numIdx >= 0 && numIdx < allServices.length) {
            const matched = allServices[numIdx];
            return {
              valid: true,
              data: {
                service_id: matched.id,
                service_name: matched.name,
                service_billing_type: matched.billing_type || 'one_time',
                service_recurring_interval: matched.recurring_interval || null,
                service_price: matched.price || 0,
              },
            };
          }
          // Exact name match (case-insensitive)
          let matched = allServices.find(s => s.name.toLowerCase() === lower);
          // Substring match
          if (!matched) matched = allServices.find(s => s.name.toLowerCase().includes(lower) || lower.includes(s.name.toLowerCase()));
          if (matched) {
            return {
              valid: true,
              data: {
                service_id: matched.id,
                service_name: matched.name,
                service_billing_type: matched.billing_type || 'one_time',
                service_recurring_interval: matched.recurring_interval || null,
                service_price: matched.price || 0,
              },
            };
          }
        }

        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'invalidSelection') };
      },
      async next(ctx: FlowContext) {
        delete ctx.session.session_data._payment_category_list_page;
        return 'enter_amount';
      },
    },

    // ── Enter Amount ──
    {
      id: 'enter_amount',
      async skipIf(ctx: FlowContext): Promise<boolean> {
        // Skip if service has a fixed price
        const price = ctx.session.session_data.service_price as number;
        if (price && price > 0) {
          ctx.session.session_data.amount = price;
          return true;
        }
        // Skip if smart intent pre-filled an amount (e.g., "pay tithe 5000")
        const preAmount = ctx.session.session_data.amount as number;
        if (preAmount && preAmount >= 1) {
          const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
          const maxPaymentAmount = (meta.max_payment_amount as number) || 10_000_000;
          if (preAmount > maxPaymentAmount) {
            // Pre-filled amount exceeds max — don't skip, let user re-enter
            ctx.session.session_data.amount = undefined;
            return false;
          }
          return true;
        }
        return false;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const isGiving = ctx.session.session_data.active_capability === 'giving';
        const verb = isGiving ? 'give towards' : 'pay for';
        return [{
          type: 'text',
          text: `How much would you like to ${verb} *${ctx.session.session_data.service_name}*?\n\nType the amount (e.g. 5000):`,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const cleaned = input.replace(/[\u20a6\u00a3$,\s]/g, '');
        let amount = parseFloat(cleaned);
        // Try natural language extraction if raw parse failed ("about five thousand", "pay 5k")
        if (isNaN(amount)) {
          const { extractEntitiesOnly } = await import('@/lib/bot/smart-intent');
          const entities = extractEntitiesOnly(input);
          if (entities.amount) amount = entities.amount;
        }
        if (isNaN(amount) || amount < 1) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.invalid_amount') };
        }
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const maxPaymentAmount = (meta.max_payment_amount as number) || 10_000_000;
        if (amount > maxPaymentAmount) {
          return { valid: false, errorMessage: `Maximum amount is ${formatCurrency(maxPaymentAmount, (ctx.business?.country_code || 'NG') as CountryCode)}.` };
        }
        return { valid: true, data: { amount: Math.round(amount * 100) / 100 } };
      },
      async next() { return 'confirm_amount'; },
    },

    // ── Confirm Amount (consolidated: summary + T&C in one message) ──
    {
      id: 'confirm_amount',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const isGiving = d.active_capability === 'giving';
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const summaryTitle = isGiving ? getFlowCopy(ctx.copyLang, 'payment.giving_summary') : getFlowCopy(ctx.copyLang, 'payment.payment_summary');

        const amount = d.amount as number;
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const requireTerms = amount > 0 && meta.require_terms_before_payment !== false;
        const termsUrl = getBusinessTermsUrl(ctx.business);

        const summaryLines = [
          `📋 *${summaryTitle}*`,
          '',
          `${isGiving ? '🙏' : '🏢'} ${ctx.business?.name}`,
          `📌 ${d.service_name as string}`,
          `💰 ${formatCurrency(amount, cc)}`,
        ];

        if (requireTerms) {
          summaryLines.push('', `📎 Terms: ${termsUrl}`);
        }

        return [{
          type: 'buttons',
          body: summaryLines.join('\n'),
          buttons: [
            { id: 'confirm', title: requireTerms ? getFlowCopy(ctx.copyLang, 'payment.accept_confirm') : getFlowCopy(ctx.copyLang, 'booking.confirm_btn') },
            { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
          ],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const response = input.toLowerCase();
        if ((response === 'cancel' || response === 'go_back') || response === 'no') {
          return { valid: true, data: { _action: 'cancel' } };
        }
        if (response === 'confirm' || response === 'yes') {
          // T&C accepted via consolidated confirm button
          return { valid: true, data: { _action: 'confirm', _terms_accepted: true } };
        }
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.confirm_hint') };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._action === 'cancel') {
          await ctx.sender.sendText({ to: ctx.from, text: getFlowCopy(ctx.copyLang, 'payment.cancelled') });
          return null;
        }
        return 'collect_name';
      },
    },

    // ── Collect Name ──
    {
      id: 'collect_name',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'payment.enter_name') }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const parts = input.trim().split(/\s+/);
        if (!parts[0] || parts[0].length < 2) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.invalid_name') };
        }
        return { valid: true, data: { first_name: parts[0], last_name: parts.slice(1).join(' ') || '' } };
      },
      async next() { return 'process_payment'; },
      async skipIf(ctx: FlowContext) {
        if (ctx.session.user_id) {
          const user = await findUserByPhone(ctx.supabase, ctx.from);
          if (user?.first_name) {
            ctx.session.session_data.first_name = user.first_name;
            ctx.session.session_data.last_name = user.last_name;
            return true;
          }
        }
        return false;
      },
    },

    // ── Process Payment ──
    {
      id: 'process_payment',
      nextAfterPrompt(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (d.payment_reference || d.bank_transfer_reference) return 'await_payment';
        return undefined;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        // #393: Suppress re-prompt while awaiting saved-card PIN entry
        if (d._awaiting_card_pin) return [];
        const amount = d.amount as number;

        // ── T&C cancel check (before gate) ──
        if (d._terms_cancelled) {
          return [{ type: 'text', text: '👍 No problem! Payment cancelled. No charges were made. Send *Hi* to start over.' }];
        }

        // ── T&C gate ──
        if (!d._terms_accepted && amount > 0 && ctx.business?.metadata?.require_terms_before_payment !== false) {
          await ctx.supabase.from('bot_sessions')
            .update({ session_data: d })
            .eq('id', ctx.session.id);
          { const meta = (ctx.business?.metadata || {}) as Record<string, unknown>; return getTermsPrompt(ctx.business?.name || 'Business', meta.terms_text as string | undefined, ctx.business?.slug, meta.terms_url as string | undefined); }
        }

        // Ensure user exists
        let userId = ctx.session.user_id;
        if (!userId) {
          userId = await createWhatsAppUser(
            ctx.supabase,
            ctx.from,
            (d.first_name as string) || '',
            (d.last_name as string) || '',
          );
          if (userId) {
            ctx.session.user_id = userId;
            await ctx.supabase
              .from('bot_sessions')
              .update({ user_id: userId })
              .eq('id', ctx.session.id);
          }
        }

        if (!userId) {
          return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];
        }

        // CAP-001 Point C: Verify CURRENT capability before CREATE_NEW payment/giving
        if (ctx.business) {
          const { requireCurrentCapability } = await import('./shared/capability-guard');
          const activeCap = (d.active_capability as string) || 'payment';
          const capGuard = await requireCurrentCapability(ctx.supabase, {
            session: { id: ctx.session.id, version: ctx.session.version, session_data: ctx.session.session_data },
            businessId: ctx.business.id,
            capability: activeCap as import('@/lib/capabilities/types').CapabilityId,
            action: 'create_new',
          });
          if (!capGuard.allowed) { if (capGuard.recoveryStatus === 'stale') return [];
            return [{ type: 'text' as const, text: await ctx.t(capGuard.customerMessage) }];
          }
        }

        // Blocker 2: Reuse existing booking on re-entry (pay-new, decline, PIN fallback)
        let bookingId = d.booking_id as string | undefined;
        let referenceCode = d.reference_code as string | undefined;
        if (!bookingId || !referenceCode) {
          // Create a booking record for payment tracking (first entry only)
          const { data: booking, error } = await ctx.supabase
            .from('bookings')
            .insert({
              business_id: ctx.business!.id,
              user_id: userId,
              service_id: (d.service_id as string) || null,
              date: new Date().toISOString().split('T')[0],
              time: new Date().toTimeString().split(' ')[0].slice(0, 5),
              party_size: 1,
              flow_type: 'payment',
              channel: 'whatsapp',
              payment_source: 'payment_request',
              deposit_amount: amount,
              deposit_status: 'pending',
              status: 'pending',
              total_amount: amount,
              quantity: 1,
              guest_name: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
              guest_phone: ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`,
              notes: `${d.service_name} payment`,
              bot_session_id: ctx.session.id,
            })
            .select('id, reference_code')
            .single();

          let resolvedBooking = booking;
          if (error?.code === '23505' && error?.message?.includes('bot_session_id')) {
            // Crash-window recovery: find existing booking by exact session ID
            const { data: existingBooking } = await ctx.supabase
              .from('bookings')
              .select('id, reference_code')
              .eq('bot_session_id', ctx.session.id)
              .eq('business_id', ctx.business!.id)
              .in('status', ['pending', 'confirmed'])
              .maybeSingle();
            if (existingBooking) {
              resolvedBooking = existingBooking;
            } else {
              return [{ type: 'text' as const, text: getFlowCopy(ctx.copyLang, 'error.generic') }];
            }
          } else if (error || !booking) {
            return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];
          }

          bookingId = resolvedBooking!.id;
          referenceCode = resolvedBooking!.reference_code;
          d.booking_id = bookingId;
          d.reference_code = referenceCode;
        }

        // Platform fee is recorded AFTER payment verification in await_payment.validate()

        const cc = (ctx.business?.country_code || 'NG') as CountryCode;

        // #268: Saved-card offer — check BEFORE initializing payment link
        const savedCardOffer = await buildSavedCardOffer(ctx, amount, { transactionCategory: 'payment', entity: { bookingId: bookingId! } });
        if (savedCardOffer) {
          d._saved_method_id = savedCardOffer.display.id;
          d._pending_deposit = amount;
          await ctx.supabase.from('bot_sessions')
            .update({ session_data: d })
            .eq('id', ctx.session.id);
          return [savedCardOffer.prompt];
        }
        const paymentResult = await initializePayment(ctx.supabase, {
          bookingId: bookingId!,
          userId,
          amount,
          referenceCode: referenceCode!,
          businessName: ctx.business?.name || 'Business',
          phone: ctx.from,
          countryCode: cc,
          gatewayOverride: ctx.business?.payment_gateway || null,
          businessId: ctx.business?.id,
          inboundChannelId: ctx.session.session_data._inbound_channel_id as string | undefined,
          confirmationOrigin: 'whatsapp' as const,
          transactionCategory: 'payment',
        });

        // Check if business qualifies for direct bank transfer option
        const { qualifies: _btQualifies, bankAccount, platformSettings: ps } = await checkBankTransferEligibility(ctx.supabase, {
          businessId: ctx.business!.id,
          countryCode: cc,
          subscriptionTier: ctx.business?.subscription_tier || 'free',
          amount,
        });

        if (paymentResult) {
          d.payment_reference = paymentResult.reference;

          if (bankAccount) {
            const transferRef = await createPendingTransfer(ctx.supabase, {
              businessId: ctx.business!.id,
              entityId: { booking_id: bookingId! },
              customerPhone: ctx.from,
              customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
              amount,
              countryCode: cc,
              transferExpiryHours: ps.transfer_expiry_hours,
            });
            if (!transferRef) return [{ type: 'text' as const, text: await ctx.t('⚠️ Unable to create bank transfer.\n👉 Please try again or use the online payment link.') }];
            d.bank_transfer_reference = transferRef;
            d.bank_transfer_offered = true;
            d.bank_transfer_amount = amount;

            await ctx.supabase
              .from('bot_sessions')
              .update({ session_data: d })
              .eq('id', ctx.session.id);

            // Dual-option payment — consolidated into 1 message
            const paymentLines = [
              getFlowCopy(ctx.copyLang, 'payment.options_title'),
              '',
              `${getCategoryLabels(ctx.business?.category || 'church').confirmationEmoji} ${ctx.business?.name}`,
              `📌 ${d.service_name as string}`,
              // F15: with the fees (none today) the sale line reads "Price", and the fees and total
              // to pay sit under the online option only: a bank transfer never carries them.
              customerFeePriceInstead(`💰 ${formatCurrency(amount, cc)}`, ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc)),
              `🔑 Ref: *${referenceCode!}*`,
              '',
              getFlowCopy(ctx.copyLang, 'payment.pay_online'),
              ...customerFeeOnlineLines(ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc)),
              paymentResult.url,
              '',
              getFlowCopy(ctx.copyLang, 'payment.bank_transfer_title'),
              formatBankTransferBlock(bankAccount, formatCurrency(amount, cc), transferRef),
            ];

            return safeButtons(paymentLines.join('\n'), [
              { id: d.payment_reference ? `i_paid_ref:${d.payment_reference}` : 'i_paid_online', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid_online') },
              { id: 'sent_transfer', title: getFlowCopy(ctx.copyLang, 'payment.ive_sent_transfer') },
              { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
            ]);
          }

          // Standard payment flow (no bank transfer option) — consolidated into 1 message
          await ctx.supabase
            .from('bot_sessions')
            .update({ session_data: d })
            .eq('id', ctx.session.id);

          const paymentLines = [
            getFlowCopy(ctx.copyLang, 'payment.link_title'),
            '',
            `${getCategoryLabels(ctx.business?.category || 'church').confirmationEmoji} ${ctx.business?.name}`,
            `📌 ${d.service_name as string}`,
            // F15: with the fees, the price, fees and total to pay replace the sale line (none today).
            ...customerFeeLinesInstead(`💰 ${formatCurrency(amount, cc)}`, ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc)),
            `🔑 Ref: *${referenceCode!}*`,
            '',
            getFlowCopy(ctx.copyLang, 'payment.pay_here'),
            paymentResult.url,
          ];

          if (cc === 'NG' || cc === 'GH') {
            paymentLines.push('', getFlowCopy(ctx.copyLang, 'payment.card_hint'));
          }

          paymentLines.push('', getFlowCopy(ctx.copyLang, 'payment.auto_confirm'));

          // Blocker 6: Safe interactive body — falls back to text+buttons if >1024 chars
          return safeButtons(paymentLines.join('\n'), [
            { id: d.payment_reference ? `i_paid_ref:${d.payment_reference}` : 'i_paid', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid') },
            { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
          ]);
        }

        // Payment gateway failed — but bank transfer may still be available
        if (bankAccount) {
          const transferRef = await createPendingTransfer(ctx.supabase, {
            businessId: ctx.business!.id,
            entityId: { booking_id: bookingId! },
            customerPhone: ctx.from,
            customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
            amount,
            countryCode: cc,
            transferExpiryHours: ps.transfer_expiry_hours,
          });
          if (!transferRef) return [{ type: 'text' as const, text: await ctx.t('⚠️ Unable to create bank transfer.\n👉 Please try again or use the online payment link.') }];
          d.bank_transfer_reference = transferRef;
          d.bank_transfer_offered = true;
          d.bank_transfer_amount = amount;

          await ctx.supabase
            .from('bot_sessions')
            .update({ session_data: d })
            .eq('id', ctx.session.id);

          const paymentLines = [
            getFlowCopy(ctx.copyLang, 'payment.bank_transfer_header'),
            '',
            `${getCategoryLabels(ctx.business?.category || 'church').confirmationEmoji} ${ctx.business?.name}`,
            `📌 ${d.service_name as string}`,
            `💰 ${formatCurrency(amount, cc)}`,
            `🔑 Ref: *${referenceCode!}*`,
            '',
            getFlowCopy(ctx.copyLang, 'payment.transfer_to'),
            formatBankTransferBlock(bankAccount, formatCurrency(amount, cc), transferRef),
          ];

          return [
            {
              type: 'text',
              text: paymentLines.join('\n'),
            },
            {
              type: 'buttons',
              body: getFlowCopy(ctx.copyLang, 'payment.tap_after_transfer'),
              buttons: [...BANK_ONLY_BUTTONS],
            },
          ];
        }

        // No payment option available — show error
        const cc2 = (ctx.business?.country_code || 'NG') as CountryCode;
        const minAmounts: Record<string, number> = { NG: 50, GH: 1, US: 1, GB: 1, CA: 1 };
        const minAmount = minAmounts[cc2] || 1;
        if (amount < minAmount) {
          return [{ type: 'text', text: `The minimum payment amount is ${formatCurrency(minAmount, cc2)}. Please send *Hi* to try again with a higher amount.` }];
        }
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'payment.setup_failed') }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'accept_terms') {
          return { valid: true, data: { _terms_accepted: true } };
        }
        if (input === 'cancel_terms') {
          return { valid: true, data: { _terms_cancelled: true } };
        }
        // #268: Handle saved-card input (pay_saved, PIN, pay_new)
        const d = ctx.session.session_data;
        if (d._saved_method_id || d._awaiting_card_pin) {
          const savedResult = await handleSavedCardInput(input, ctx, {
            amount: d._pending_deposit as number || d.amount as number,
            reference: `${d.reference_code as string}-saved`,
            entityId: { bookingId: d.booking_id as string },
            transactionCategory: 'payment',
          });
          if (savedResult) return savedResult;
        }
        return { valid: true };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        // Stay on step while awaiting saved-card PIN — do not complete flow
        if (d._awaiting_card_pin) return 'process_payment';
        // Blocker 1: Saved-card outcomes BEFORE legacy terms loop
        if (d._saved_card_paid) {
          const paymentId = d._saved_card_payment_id as string;
          if (paymentId) {
            const { reconcilePayment } = await import('@/lib/payments/reconcile');
            const result = await reconcilePayment(ctx.supabase, paymentId, 'saved_card');
            const isComplete = result.lifecycle?.status === 'completed'
              || result.lifecycle?.status === 'already_completed'
              || result.lifecycle?.status === 'not_deliverable';
            if (!isComplete) {
              d.payment_reference = `${d.reference_code as string}-saved`;
              await ctx.sender.sendText({ to: ctx.from, text: '✅ Card charged! Processing your payment.\n\nConfirmation arriving shortly.' });
              return 'await_payment';
            }
          }
          return null;
        }
        if (d._saved_card_indeterminate || d._saved_card_requires_auth) {
          d.payment_reference = `${d.reference_code as string}-saved`;
          return 'await_payment';
        }
        if (d._saved_card_cancelled) {
          // R7: CAS-cancel pending booking with authoritative race handling
          const cancelBookingId = d.booking_id as string;
          if (cancelBookingId) {
            const { data: cancelResult, error: cancelErr } = await ctx.supabase
              .from('bookings')
              .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
              .eq('id', cancelBookingId)
              .in('status', ['pending'])
              .select('id');
            if (cancelErr) {
              logger.error('[PAYMENT] Saved-card cancel DB error', cancelErr);
              return null; // fail closed — no cancellation claim
            }
            if (cancelResult?.length) {
              // CAS succeeded — cancellation established. Safe to cancel dependent transfers.
              if (d.bank_transfer_reference) {
                await ctx.supabase.from('pending_transfers')
                  .update({ status: 'cancelled' })
                  .eq('reference_code', d.bank_transfer_reference as string)
                  .eq('status', 'pending');
              }
              await ctx.sender.sendText({ to: ctx.from, text: getFlowCopy(ctx.copyLang, 'payment.cancelled') });
              return null;
            }
            // Zero rows affected — re-read authoritative durable state
            const { data: bk, error: readErr } = await ctx.supabase.from('bookings')
              .select('status, deposit_status').eq('id', cancelBookingId).single();
            if (readErr || !bk) {
              logger.error('[PAYMENT] Saved-card cancel re-read failed', readErr);
              return null; // fail closed — no cancellation claim, no transfer cancel
            }
            if (bk.deposit_status === 'paid' || bk.status === 'confirmed') {
              // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
              return null;
            }
            if (bk.status === 'cancelled') {
              // Already cancelled — idempotent, safe to claim
              await ctx.sender.sendText({ to: ctx.from, text: getFlowCopy(ctx.copyLang, 'payment.cancelled') });
              return null;
            }
            // Unexpected state — fail closed
            logger.warn('[PAYMENT] Saved-card cancel: unexpected booking state', bk.status);
            return null;
          }
          // R8: Missing durable entity ID — fail closed, no cancellation claim
          logger.warn('[PAYMENT] Saved-card cancel: no booking_id — fail closed');
          return null;
        }
        if (d._skip_saved_card && d._saved_method_id) {
          delete d._saved_method_id;
          // Retain _skip_saved_card so buildSavedCardOffer() is bypassed on re-prompt
          return 'process_payment';
        }
        // Legacy standalone T&C loop (only reached if T&C was triggered from process_payment directly)
        if (d._terms_accepted || d._terms_cancelled) {
          // Consume the terms flag to prevent loop
          if (!d._terms_loop_consumed) {
            d._terms_loop_consumed = true;
            return 'process_payment';
          }
        }
        return null;
      },
    },

    // ── Await Payment ──
    {
      id: 'await_payment',
      acceptsMedia: true, // Allow image uploads as payment proof for bank transfers
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const pRef = d.payment_reference as string | undefined;
        if (d.bank_transfer_offered) {
          return [await bankTransferPaymentPrompt(d, ctx.copyLang, ctx.t)];
        }
        const buttons: Array<{ id: string; title: string }> = [
          { id: pRef ? `i_paid_ref:${pRef}` : 'i_paid', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid') },
        ];
        if (!d._payment_retry_blocked) {
          buttons.push({ id: 'retry_payment', title: getFlowCopy(ctx.copyLang, 'payment.get_new_link') });
        }
        buttons.push({ id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') });
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'payment.confirm_payment_link'),
          buttons,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'retry_payment') {
          // #375: If session has a saved-card payment ID, use centralized recovery first
          const scPaymentId = ctx.session.session_data._saved_card_payment_id as string | undefined;
          if (scPaymentId) {
            const { recoverSavedCardPaymentForFlow, mapSavedCardRecoveryToValidation } = await import('@/lib/payments/bot-recovery');
            const scResult = await recoverSavedCardPaymentForFlow(ctx.supabase, scPaymentId);
            const mapped = mapSavedCardRecoveryToValidation(scResult, ctx.session.session_data);
            if (mapped) return mapped;
            // not_applicable → fall through to ordinary recovery
          }
          const ref = ctx.session.session_data.payment_reference as string;
          if (!ref) {
            // No payment reference — cannot establish provider truth. Fail closed.
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.already_paid_hint') };
          }
          // Canonical recovery gate: only definitive not_paid authorizes a replacement checkout.
          const { verifyAndReconcilePayment } = await import('@/lib/payments/bot-recovery');
          const recovery = await verifyAndReconcilePayment(ctx.supabase, ref);
          if (recovery.outcome === 'not_paid') {
            ctx.session.session_data._payment_retry_blocked = undefined;
            return { valid: true, data: { _action: 'retry_payment' } };
          }
          if (recovery.outcome === 'completed' || recovery.outcome === 'not_deliverable') {
            // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
            return { valid: true, data: { _action: 'already_confirmed' } };
          }
          // provider_error, not_verified, processing, retryable — block fresh checkout
          ctx.session.session_data._payment_retry_blocked = true;
          return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.still_verifying') };
        }
        const text = input.toLowerCase();
        const d = ctx.session.session_data;

        if ((text === 'cancel' || text === 'go_back')) {
          const bookingId = d.booking_id as string;
          if (bookingId) {
            // CAS guard: cancel only while booking is still pending.
            // Prevents overwriting a booking that Payment Authority already confirmed.
            const { data: cancelResult, error: cancelErr } = await ctx.supabase
              .from('bookings')
              .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
              .eq('id', bookingId)
              .in('status', ['pending'])
              .select('id');

            if (cancelErr) {
              // DB error — fail closed, do not claim cancellation succeeded
              logger.withContext({ op: 'payment.cancel', ...safeLogErrorContext(cancelErr) }).error('[PAYMENT] Cancel DB error');
              return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic_retry') };
            }

            if (!cancelResult?.length) {
              // Zero rows — booking is no longer pending; payment may have confirmed it
              const { data: bk, error: readErr } = await ctx.supabase.from('bookings')
                .select('status, deposit_status').eq('id', bookingId).single();
              if (readErr || !bk) {
                // Re-read failed — fail closed
                logger.withContext({ op: 'payment.cancel-reread', ...safeLogErrorContext(readErr) }).error('[PAYMENT] Cancel re-read error');
                return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic_retry') };
              }
              if (bk.deposit_status === 'paid' || bk.status === 'confirmed') {
                // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
                return { valid: true, data: { _action: 'already_confirmed' } };
              }
              if (bk.status === 'cancelled') {
                // Already cancelled by another path — cancellation is established
              } else {
                // Unknown non-pending state — fail closed, do not claim cancellation or cancel transfers
                logger.warn('[PAYMENT] Cancel: booking in unexpected non-pending state', bk.status);
                return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic_retry') };
              }
            }

            // Booking cancel succeeded or already cancelled — now safe to cancel pending_transfer
            if (d.bank_transfer_reference) {
              await ctx.supabase
                .from('pending_transfers')
                .update({ status: 'cancelled' })
                .eq('reference_code', d.bank_transfer_reference as string);
            }
          }
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(`❌ Payment to *${ctx.business?.name || 'business'}* cancelled.\n👉 Send *Hi* to start over.`) });
          return { valid: true, data: { _action: 'cancel' } };
        }

        // ── Bank transfer proof: image uploaded — OCR pre-verification ──
        if (ctx.mediaType === 'image' && ctx.mediaUrl && d.bank_transfer_reference) {
          const transferRef = d.bank_transfer_reference as string;
          const expectedAmount = d.bank_transfer_amount as number;
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          const currency = getCurrencyCode(cc);

          // Run OCR on the receipt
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
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⏰ This transfer has expired.\n👉 Please start a new payment.') });
            return { valid: true, data: { _action: 'transfer_expired' } };
          }

          // Notify business owner about the transfer proof
          if (ctx.business) {
            const custName = `${d.first_name || ''} ${d.last_name || ''}`.trim() || 'Customer';
            const ocrStatus = aiReceiptCheckLine(ocrMatches);

            notifyOwnerNewPayment({
              supabase: ctx.supabase,
              sender: ctx.sender,
              businessId: ctx.business.id,
              businessName: ctx.business.name,
              countryCode: cc,
              referenceCode: transferRef,
              customerName: custName,
              amount: expectedAmount,
              categoryName: `${d.service_name as string} (Bank Transfer)`,
            }).catch(err => logger.withContext({ op: 'payment.transfer-notify', ...safeLogErrorContext(err) }).error('[PAYMENT] Transfer notify error'));

            createNotification(ctx.supabase, {
              businessId: ctx.business.id,
              bookingId: d.booking_id as string,
              type: 'transfer_proof_received',
              channel: 'whatsapp',
              body: `Transfer proof received from ${custName} for ${formatCurrency(expectedAmount, cc)}. Ref: ${transferRef}. ${ocrStatus}\n\nConfirm in Dashboard → Pending Transfers.`,
            }).catch(err => logger.withContext({ op: 'payment.transfer-notification', ...safeLogErrorContext(err) }).error('[PAYMENT] Transfer notification error'));
          }

          const ocrHint = ocrMatches
            ? `\n\n🤖 _Receipt details match your payment reference. The business will confirm shortly._`
            : '';

          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`✅ Payment proof received. *${ctx.business?.name || 'The business'}* will review and confirm shortly.\n\nRef: *${transferRef}*${ocrHint}\n\nYou'll get a confirmation message once verified. Send *Hi* to continue using other services.`),
          });
          return { valid: true, data: { _action: 'transfer_proof_sent' } };
        }

        // ── "I've Sent Transfer" button ──
        if (text === 'sent_transfer' || text === "i've sent transfer" || text === 'i_sent_transfer') {
          if (!d.bank_transfer_reference) {
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.no_bank_ref') };
          }
          return awaitTransferProof(d);
        }

        // ── Text proof after tapping "I've Sent Transfer" ──
        // #736 Finding 2: Route typed proof through atomic RPC
        if (d._awaiting_transfer_proof && text && !isIvePaidInput(text)) {
          const textProofResult = await submitTransferProof(ctx.supabase, {
            referenceCode: d.bank_transfer_reference as string, businessId: ctx.business!.id,
            proofType: 'text', proofImageUrl: null, proofText: input.trim(),
            ocrResult: null, verifiedByOcr: false,
          });
          if (!textProofResult.submitted) {
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⏰ This transfer has expired.\n👉 Please start a new payment.') });
            return { valid: true, data: { _action: 'transfer_expired' } };
          }

          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`✅ Transfer reference received. *${ctx.business?.name || 'The business'}* will review and confirm shortly.\n\nRef: *${d.bank_transfer_reference}*\n\nYou'll get a confirmation message once verified. Send *Hi* to continue using other services.`),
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
          if (!ref && d.bank_transfer_reference) return awaitTransferProof(d);
          if (!ref) return { valid: true, data: { _action: 'cancel' } };

          // #375: If session has a saved-card payment ID, try payment-ID recovery first
          const scPaymentId2 = ctx.session.session_data._saved_card_payment_id as string | undefined;
          if (scPaymentId2) {
            const { recoverSavedCardPaymentForFlow, mapSavedCardRecoveryToValidation } = await import('@/lib/payments/bot-recovery');
            const scResult = await recoverSavedCardPaymentForFlow(ctx.supabase, scPaymentId2);
            const mapped = mapSavedCardRecoveryToValidation(scResult, d);
            if (mapped) return mapped;
            // not_applicable → fall through to ordinary recovery
          }

          // Converge through canonical Payment Authority — same path as webhooks.
          // Authority handles: provider verification, booking confirmation, platform fee,
          // apply_payment_spend_once (exactly-once customer spend), customer confirmation (Stage 3).
          const { verifyAndReconcilePayment } = await import('@/lib/payments/bot-recovery');
          const recovery = await verifyAndReconcilePayment(ctx.supabase, ref);

          if (recovery.outcome === 'completed' || recovery.outcome === 'not_deliverable') {
            // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
            return { valid: true, data: { _action: 'already_confirmed' } };
          }

          if (recovery.outcome === 'processing' || recovery.outcome === 'retryable') {
            // Provider confirmed payment but Stage 2/3 not yet complete.
            // Block fresh checkout — prior payment is in-flight.
            d._payment_retry_blocked = true;
            await ctx.sender.sendText({
              to: ctx.from,
              text: await ctx.t('✅ Payment received! Your payment is being processed.\n\nYou\'ll get a confirmation shortly. If not, tap *I\'ve Paid* again.'),
            });
            return { valid: true, data: { _action: 'payment_processing' } };
          }

          if (recovery.outcome === 'not_paid') {
            // Provider definitively confirms unpaid — safe to offer new checkout link.
            d._payment_retry_blocked = undefined;
            return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.not_received') };
          }

          if (recovery.outcome === 'provider_error') {
            // Indeterminate — do not encourage a new checkout.
            d._payment_retry_blocked = true;
            return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.verify_failed') };
          }

          // not_verified (config/lookup/rejected) — neutral, do not imply unpaid
          d._payment_retry_blocked = true;
          return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic_retry') };
        }

        if (d.bank_transfer_offered) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.select_option') };
        }
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.ive_paid_hint') };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._action === 'cancel') return null;
        if (ctx.session.session_data._action === 'transfer_proof_sent') return null; // Session ends — business confirms manually
        if (ctx.session.session_data._action === 'retry_payment') {
          delete ctx.session.session_data._action;
          return 'process_payment'; // regenerate payment link
        }
        // Keep session active for processing/retryable lifecycle
        if (ctx.session.session_data._action === 'payment_processing') {
          return 'await_payment';
        }
        return null;
      },
    },

    // ── Offer Recurring ──
    {
      id: 'offer_recurring',
      async skipIf(ctx: FlowContext): Promise<boolean> {
        if (!ctx.business) return true;

        // If this service is already recurring, it was handled by await_payment routing
        if (ctx.session.session_data.service_billing_type === 'recurring') return true;

        // Check if business has ANY recurring services (otherwise no point offering)
        const { data: recurringServices } = await ctx.supabase
          .from('services')
          .select('id')
          .eq('business_id', ctx.business.id)
          .eq('is_active', true)
          .eq('billing_type', 'recurring')
          .limit(1);

        if (!recurringServices || recurringServices.length === 0) {
          // Fallback: also check legacy business-level toggle
          const { data: biz } = await ctx.supabase
            .from('businesses')
            .select('recurring_enabled')
            .eq('id', ctx.business.id)
            .single();

          if (!biz?.recurring_enabled) return true;
        }

        // Check if customer already has active sub for this service
        const userId = ctx.session.user_id;
        const serviceId = ctx.session.session_data.service_id as string;
        if (userId && serviceId) {
          const { data: existing } = await ctx.supabase
            .from('customer_subscriptions')
            .select('id')
            .eq('user_id', userId)
            .eq('business_id', ctx.business.id)
            .eq('service_id', serviceId)
            .eq('status', 'active')
            .maybeSingle();

          if (existing) return true;
        }

        return false;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        return [{
          type: 'list',
          title: 'Set up recurring?',
          body: `Would you like to set up automatic *${d.service_name as string}* payments of *${formatCurrency(d.amount as number, cc)}*?`,
          buttonLabel: getFlowCopy(ctx.copyLang, 'recurring.choose_frequency'),
          items: [
            { title: getFlowCopy(ctx.copyLang, 'recurring.weekly'), description: 'Charge every week', postbackText: 'weekly' },
            { title: getFlowCopy(ctx.copyLang, 'recurring.monthly'), description: 'Charge every month', postbackText: 'monthly' },
            { title: getFlowCopy(ctx.copyLang, 'recurring.yearly'), description: 'Charge once a year', postbackText: 'yearly' },
            { title: getFlowCopy(ctx.copyLang, 'recurring.no_thanks_skip'), description: 'Skip recurring setup', postbackText: 'no_thanks' },
          ],
        }];
      },
      async validate(input: string): Promise<ValidationResult> {
        const text = input.toLowerCase().trim();
        if (text === 'monthly') return { valid: true, data: { recurring_frequency: 'monthly' } };
        if (text === 'weekly') return { valid: true, data: { recurring_frequency: 'weekly' } };
        if (text === 'yearly' || text === 'annual' || text === 'annually') return { valid: true, data: { recurring_frequency: 'yearly' } };
        if (
          text === 'no_thanks' || text === 'no' ||
          text === 'no thanks' || text === 'no thank you' ||
          text === 'nah' || text === 'nope'
        ) return { valid: true, data: { recurring_frequency: 'none' } };
        return { valid: false, errorMessage: 'Please choose *Weekly*, *Monthly*, *Yearly*, or *No thanks*.' };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data.recurring_frequency === 'none') return 'payment_thank_you';
        return 'confirm_recurring';
      },
    },

    // ── Confirm Recurring (consent) ──
    {
      id: 'confirm_recurring',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const frequency = d.recurring_frequency as string;
        const label = frequency === 'weekly' ? 'every week' : frequency === 'yearly' ? 'every year' : 'every month';

        return [{
          type: 'buttons',
          body: [
            `Please review and accept the recurring payment terms:`,
            '',
            `*${d.service_name as string}* — *${formatCurrency(d.amount as number, cc)}* ${label}`,
            `Business: ${ctx.business?.name || 'N/A'}`,
            '',
            `By accepting, you authorize *${ctx.business?.name}* to automatically charge *${formatCurrency(d.amount as number, cc)}* ${label} using your payment method on file.`,
            '',
            `You can cancel anytime by typing *subscriptions*.`,
          ].join('\n'),
          buttons: [
            { id: 'i_accept', title: getFlowCopy(ctx.copyLang, 'recurring.i_accept') },
            { id: 'decline', title: getFlowCopy(ctx.copyLang, 'recurring.decline') },
          ],
        }];
      },
      async validate(input: string): Promise<ValidationResult> {
        const text = input.toLowerCase();
        if (text === 'i_accept' || text === 'accept' || text === 'yes') return { valid: true, data: { recurring_accepted: true } };
        if (text === 'decline' || text === 'no' || (text === 'cancel' || text === 'go_back')) return { valid: true, data: { recurring_accepted: false } };
        return { valid: false, errorMessage: 'Please tap *I Accept* or *Decline*.' };
      },
      async next(ctx: FlowContext) {
        if (!ctx.session.session_data.recurring_accepted) return 'payment_thank_you';
        return 'setup_recurring';
      },
    },

    // ── Setup Recurring ──
    {
      id: 'setup_recurring',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const frequency = d.recurring_frequency as 'weekly' | 'monthly' | 'yearly';
        const amount = d.amount as number;
        const ref = d.payment_reference as string;
        const serviceName = d.service_name as string;
        const userId = ctx.session.user_id;

        if (!ctx.business || !userId) {
          return [{ type: 'text', text: '⚠️ Something went wrong on our end setting up recurring payments.\n👉 Send *Hi* to start over.' }];
        }

        // Check for existing active subscription for same service + user
        const serviceId = (d.service_id as string) || null;
        if (serviceId) {
          const { data: existingSub } = await ctx.supabase
            .from('customer_subscriptions')
            .select('id')
            .eq('business_id', ctx.business.id)
            .eq('user_id', userId)
            .eq('service_id', serviceId)
            .in('status', ['active', 'pending'])
            .limit(1)
            .maybeSingle();

          if (existingSub) {
            return [{
              type: 'text',
              text: `You already have an active recurring payment for *${serviceName}*. To manage it, type *subscriptions*.`,
            }];
          }
        }

        // Determine gateway: business override > country default
        // Gateway follows business — businesses.payment_gateway overrides country default
        const businessGateway = ctx.business.payment_gateway as string | null;
        const resolvedGateway: 'paystack' | 'flutterwave' | 'stripe' =
          businessGateway === 'flutterwave' ? 'flutterwave' :
          businessGateway === 'stripe' ? 'stripe' :
          businessGateway === 'paystack' ? 'paystack' :
          ['NG', 'GH'].includes(cc) ? 'paystack' : 'stripe';

        let subscriptionCode = '';
        let planCode = '';
        let customerCode = '';
        let authCode = '';
        let cardLast4 = '';
        let cardBrand = '';
        let cardToken = '';
        const gatewayName = resolvedGateway;

        if (resolvedGateway === 'paystack') {
          // Extract authorization from the payment just made
          const authData = await getAuthorization(ref);
          if (!authData) {
            return [{ type: 'text', text: '⚠️ Unable to set up automatic payments with this payment method. You can still pay manually each time.' }];
          }

          authCode = authData.authorizationCode;
          cardLast4 = authData.last4;
          cardBrand = authData.brand;
          customerCode = authData.customerCode;

          // Create plan
          const plan = await createPaystackPlan({
            name: `${ctx.business.name} - ${serviceName} (${frequency})`,
            interval: frequency,
            amount,
          });
          if (!plan) {
            return [{
              type: 'buttons',
              body: '⚠️ Failed to set up recurring plan. You can try again or cancel.',
              buttons: [
                { id: 'retry_recurring', title: getFlowCopy(ctx.copyLang, 'payment.try_again') },
                { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
              ],
            }];
          }
          planCode = plan.planCode;

          // Calculate next charge date — customer already paid for the current period.
          // Defer first automatic charge to avoid double-billing.
          const paystackNextCharge = new Date();
          if (frequency === 'weekly') paystackNextCharge.setDate(paystackNextCharge.getDate() + 7);
          else if (frequency === 'yearly') paystackNextCharge.setFullYear(paystackNextCharge.getFullYear() + 1);
          else paystackNextCharge.setMonth(paystackNextCharge.getMonth() + 1);

          // Create subscription with start_date to prevent double-charging current period
          const sub = await createPaystackSubscription({
            customer: authData.email || authData.customerCode,
            planCode: plan.planCode,
            authorizationCode: authCode,
            startDate: paystackNextCharge.toISOString(),
          });
          if (!sub) {
            return [{ type: 'text', text: '⚠️ Failed to activate recurring payments.\n👉 Please try again later.' }];
          }
          subscriptionCode = sub.subscriptionCode;
          d._recurring_email_token = sub.emailToken;
          d._paystack_email_token = sub.emailToken; // persist to metadata below
        } else if (resolvedGateway === 'flutterwave') {
          // Flutterwave: extract card token from the payment just made, then create plan + subscription
          const tokenData = await getCardToken(ref);
          if (!tokenData) {
            return [{ type: 'text', text: '⚠️ Unable to set up automatic payments with this payment method. You can still pay manually each time.' }];
          }

          cardToken = tokenData.token;
          cardLast4 = tokenData.last4;
          cardBrand = tokenData.brand;

          // Waaiio-managed token billing: do NOT create a Flutterwave plan or subscription.
          // The customer already paid for the current period. Store the card token
          // and let Waaiio's recurring charge cron handle future billing via chargeToken().
          // No provider-side subscription to manage — pause/resume/cancel are DB-only.
          subscriptionCode = `waaiio_flw_${Date.now()}`; // Internal reference (not a provider subscription ID)
        } else {
          // Stripe: create subscription checkout
          const phone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
          const email = (d.customer_email as string) || `${phone.replace('+', '')}@${process.env.FALLBACK_EMAIL_DOMAIN || 'whatsapp.waaiio.com'}`;

          // Calculate when first automatic charge should happen (defer current period)
          const stripeTrialEnd = new Date();
          if (frequency === 'weekly') stripeTrialEnd.setDate(stripeTrialEnd.getDate() + 7);
          else if (frequency === 'yearly') stripeTrialEnd.setFullYear(stripeTrialEnd.getFullYear() + 1);
          else stripeTrialEnd.setMonth(stripeTrialEnd.getMonth() + 1);

          const checkout = await createRecurringCheckout({
            businessName: ctx.business.name,
            serviceName,
            amount,
            currency: getCurrencyCode(cc),
            interval: frequency === 'weekly' ? 'week' : frequency === 'yearly' ? 'year' : 'month',
            customerEmail: email,
            trialEnd: Math.floor(stripeTrialEnd.getTime() / 1000), // Unix timestamp for Stripe
            metadata: {
              business_id: ctx.business.id,
              user_id: userId,
              service_id: (d.service_id as string) || '',
              type: 'customer_recurring',
            },
          });

          if (!checkout) {
            return [{
              type: 'buttons',
              body: '⚠️ Failed to set up recurring payments. You can try again or cancel.',
              buttons: [
                { id: 'retry_recurring', title: getFlowCopy(ctx.copyLang, 'payment.try_again') },
                { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
              ],
            }];
          }

          subscriptionCode = checkout.sessionId;

          // Save session ID in payments table so /api/pay can resolve it
          const { data: setupPayment, error: setupPaymentError } = await ctx.supabase.from('payments').insert({
            business_id: ctx.business.id,
            booking_id: (d.booking_id as string) || null,
            amount,
            currency: getCurrencyCode(cc),
            gateway: 'stripe',
            gateway_reference: checkout.sessionId,
            status: 'pending',
            metadata: { stripe_session_id: checkout.sessionId, type: 'recurring_setup' },
          }).select('id').single();

          // Without its row the link cannot open — do not send it or record a subscription.
          if (setupPaymentError || !setupPayment) {
            logger.withContext({ op: 'payment.recurring-setup-row', ...safeLogErrorContext(setupPaymentError) })
              .error('[PAYMENT] Recurring setup payment row not saved');
            return [{
              type: 'buttons',
              body: '⚠️ Failed to set up recurring payments. You can try again or cancel.',
              buttons: [
                { id: 'retry_recurring', title: getFlowCopy(ctx.copyLang, 'payment.try_again') },
                { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
              ],
            }];
          }

          // For Stripe, send shortened checkout link
          const appUrl = canonicalPublicOrigin();
          const shortUrl = `${appUrl}/api/pay?ref=${encodePaymentId(setupPayment.id)}`;

          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`Complete your recurring payment setup here:\n${shortUrl}\n\n⚠️ After completing setup, *return to WhatsApp*.`),
          });
        }

        // Calculate next charge date
        const nextCharge = new Date();
        if (frequency === 'weekly') {
          nextCharge.setDate(nextCharge.getDate() + 7);
        } else if (frequency === 'yearly') {
          nextCharge.setFullYear(nextCharge.getFullYear() + 1);
        } else {
          nextCharge.setMonth(nextCharge.getMonth() + 1);
        }

        // Paystack & Flutterwave: active immediately (card token captured).
        // Stripe: pending until checkout is completed.
        const subStatus = resolvedGateway === 'stripe' ? 'pending' : 'active';

        await ctx.supabase.from('customer_subscriptions').insert({
          business_id: ctx.business.id,
          user_id: userId,
          service_id: (d.service_id as string) || null,
          amount,
          currency: getCurrencyCode(cc),
          frequency,
          status: subStatus,
          gateway: gatewayName,
          gateway_subscription_code: subscriptionCode,
          gateway_plan_code: planCode || null,
          gateway_customer_code: customerCode || null,
          authorization_code: authCode || cardToken || null,
          card_last_four: cardLast4 || null,
          card_brand: cardBrand || null,
          next_charge_at: nextCharge.toISOString(),
          last_charged_at: new Date().toISOString(),
          charge_count: 1,
          total_charged: amount,
          customer_name: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
          customer_phone: ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`,
          customer_email: (d.customer_email as string) || null,
          setup_channel: 'whatsapp',
          metadata: d._paystack_email_token ? { email_token: d._paystack_email_token } : {},
        });

        const label = frequency === 'weekly' ? 'weekly' : frequency === 'yearly' ? 'yearly' : 'monthly';
        if (resolvedGateway === 'stripe') {
          // Stripe: subscription is pending until checkout is completed
          return [{
            type: 'text',
            text: [
              `Your ${label} payment of *${formatCurrency(amount, cc)}* for *${serviceName}* will be active once you complete the setup above.`,
              '',
              `To manage your recurring payments, type *subscriptions* anytime.`,
              ...(getPoweredByFooter(ctx.business?.subscription_tier, ctx.business?.is_whitelabel) ? ['', getFlowCopy(ctx.copyLang, 'greeting.powered_by')] : []),
            ].join('\n'),
          }];
        }
        // Paystack & Flutterwave: active immediately
        return [{
          type: 'text',
          text: [
            `✅ *Recurring Payment Set Up!*`,
            '',
            `Your ${label} payment of *${formatCurrency(amount, cc)}* for *${serviceName}* is now active.`,
            `Next charge: ${nextCharge.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`,
            '',
            `💡 *What you can do:*`,
            `• Type *subscriptions* to manage your payments`,
            `• Type *receipt* to get your payment receipt`,
            `• Type *Hi* to start a new conversation`,
          ].join('\n'),
        }];
      },
      async validate(input: string): Promise<ValidationResult> {
        if (input === 'retry_recurring') {
          return { valid: true, data: { _retry_recurring: true } };
        }
        if (input === 'go_back') {
          return { valid: true, data: { _action: 'cancel' } };
        }
        return { valid: true };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._retry_recurring) {
          delete ctx.session.session_data._retry_recurring;
          return 'setup_recurring';
        }
        return null;
      },
    },

    // ── Payment Thank You (terminal) ──
    {
      id: 'payment_thank_you',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const labels = getCategoryLabels(ctx.business?.category || 'church');

        const isGivingFlow = d.active_capability === 'giving';
        const tips = isGivingFlow
          ? [
              `💡 *What you can do:*`,
              `• Type *my giving* to see your giving history`,
              `• Type *receipt* to get your payment receipt`,
              `• Type *Hi* to make another payment`,
            ]
          : [
              `💡 *What you can do:*`,
              `• Type *my bookings* to view your bookings`,
              `• Type *receipt* to get your payment receipt`,
              `• Type *Hi* to make another payment`,
            ];

        return [{
          type: 'text',
          text: [
            `${labels.confirmationEmoji} *Thank you for your ${labels.actionVerb.toLowerCase()}!*`,
            '',
            `${labels.confirmationEmoji} ${ctx.business?.name || 'Business'}`,
            `📋 ${d.service_name as string}`,
            `💰 ${formatCurrency(d.amount as number, cc)}`,
            `🔑 Ref: *${d.reference_code as string}*`,
            '',
            `We appreciate your support. 🙏`,
            '',
            ...tips,
            ...(getPoweredByFooter(ctx.business?.subscription_tier, ctx.business?.is_whitelabel) ? ['', getFlowCopy(ctx.copyLang, 'greeting.powered_by')] : []),
          ].join('\n'),
        }];
      },
      async validate(): Promise<ValidationResult> { return { valid: true }; },
      async next() { return null; },
    },
  ],
};
