import { nativeRegistrationEvent } from '@/lib/whatsapp-forms/registration-binding';
import { prepareFreeCompletion } from './shared/free-completion';
import type { FlowDefinition, FlowContext, PromptMessage, ValidationResult } from './types';
import { getFlowCopy } from './flow-localization';
import { createWhatsAppUser, findUserByPhone } from './shared/user';
import { initializePayment } from './shared/payment';
import { truncTitle } from '../utils/truncate';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { getTicketConfirmationMessage } from './shared/templates';
import { getTermsPrompt, getBusinessTermsUrl } from './shared/terms';
import { sendTicketsAfterPurchase } from './shared/send-tickets';
import { notifyOwnerNewTicketSale } from './shared/notify-owner';
import { createNotification } from './shared/notifications';

import { formatCurrency, getLocale, getCurrencyCode, type CountryCode } from '@/lib/constants';
import type { SubscriptionTier } from '@/lib/constants';
import { checkTierLimit } from '@/lib/tier-limits';
import { analyzeReceipt, receiptMatchesExpected } from '@/lib/bot/receipt-ocr';
import { parseIvePaidInput, isIvePaidInput } from '@/lib/bot/flows/shared/ive-paid-input';
import { checkBankTransferEligibility, createPendingTransfer, formatBankTransferBlock, submitTransferProof, BANK_ONLY_BUTTONS } from './shared/bank-transfer';
import { awaitTransferProof, bankTransferPaymentPrompt } from './shared/bank-transfer-proof';
import { buildSavedCardOffer, handleSavedCardInput } from './shared/saved-card-flow';
import { safeButtons } from './shared/safe-interactive';
import { awaitWhatsAppDelivery } from '@/lib/channels/delivery-wait';
import { customerFeeOnlineLines, customerFeePriceInstead, withCustomerFeeLines } from '@/lib/payments/customerFeeDisplay';

export const ticketingFlow: FlowDefinition = {
  type: 'ticketing',
  steps: [
    // ── Select Event ──
    {
      id: 'select_event',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        if (!ctx.business) return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];

        const boundEvent = await nativeRegistrationEvent(ctx.supabase, { registrationId: ctx.session.session_data._native_registration_id,
          businessId: ctx.business.id, sessionId: ctx.session.id, phone: ctx.from });
        if (boundEvent === false) return [{ type: 'text', text: 'This registration is unavailable. Please contact the business.' }];
        let eventQuery = ctx.supabase
          .from('events')
          .select('id, name, date, time, venue, price, total_tickets, tickets_sold, image_url, event_ticket_types(price)')
          .eq('business_id', ctx.business.id)
          .in('status', ['published'])
          .gte('date', new Date().toISOString().split('T')[0])
          .order('date')
          .limit(10);
        if (boundEvent) eventQuery = eventQuery.eq('id', boundEvent);
        const { data: events } = await eventQuery;

        // Filter out past events (today but time already passed) and sold-out events
        const now = new Date();
        const todayStr = now.toISOString().split('T')[0];
        const timeFilteredEvents = (events || []).filter(e => {
          if (e.date > todayStr) return true; // future date, always show
          if (e.date === todayStr && e.time) {
            const [h, m] = e.time.split(':');
            const eventTime = new Date();
            eventTime.setHours(parseInt(h), parseInt(m), 0);
            return eventTime > now; // only show if event hasn't started yet
          }
          return e.date === todayStr; // today with no time, show it
        });
        const availableEvents = timeFilteredEvents.filter(e => e.total_tickets - e.tickets_sold > 0);

        if (availableEvents.length === 0) {
          return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'ticketing.no_events') }];
        }

        const items = availableEvents.map(e => {
          const available = e.total_tickets - e.tickets_sold;
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          const dateLabel = new Date(e.date + 'T00:00').toLocaleDateString(getLocale(cc), { day: 'numeric', month: 'short' });
          // Use minimum ticket type price if available, otherwise event.price
          const ticketPrices = ((e as unknown as { event_ticket_types?: { price: number }[] }).event_ticket_types || [])
            .map(t => Number(t.price)).filter(p => p > 0);
          const displayPrice = ticketPrices.length > 0 ? Math.min(...ticketPrices) : e.price;
          const pricePrefix = ticketPrices.length > 1 ? 'From ' : '';
          return {
            title: truncTitle(e.name, 24),
            description: `${dateLabel} • ${pricePrefix}${formatCurrency(displayPrice, cc)} • ${available} left`,
            postbackText: e.id,
          };
        });
        items.push({ title: getFlowCopy(ctx.copyLang, 'nav.back'), description: getFlowCopy(ctx.copyLang, 'nav.back_desc'), postbackText: 'go_back' });

        return [{
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'ticketing.events_title'),
          body: `🎟️ Events at ${ctx.business.name}:\n\nType *cancel* to exit.`,
          buttonLabel: getFlowCopy(ctx.copyLang, 'ticketing.view_events'),
          items,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'go_back') return { valid: true, data: { _action: 'back' } };

        const { data: event } = await ctx.supabase
          .from('events')
          .select('id, name, date, time, venue, price, total_tickets, tickets_sold, max_per_order, image_url')
          .eq('id', input)
          .eq('business_id', ctx.business!.id)
          .single();

        // Fallback: fuzzy match by name (user typed event name or partial match)
        let matched = event || null;
        if (!matched) {
          const { data: allEvents } = await ctx.supabase
            .from('events')
            .select('id, name, date, time, venue, price, total_tickets, tickets_sold, max_per_order, image_url')
            .eq('business_id', ctx.business!.id)
            .in('status', ['published'])
            .gte('date', new Date().toISOString().split('T')[0])
            .order('date')
            .limit(10);

          if (allEvents && allEvents.length > 0) {
            const norm = input.toLowerCase().trim();
            // Exact name match
            matched = allEvents.find(e => e.name.toLowerCase() === norm) || null;
            // Partial match (input contains event name or vice versa)
            if (!matched) {
              matched = allEvents.find(e =>
                norm.includes(e.name.toLowerCase()) || e.name.toLowerCase().includes(norm)
              ) || null;
            }
            // Numbered selection (user types "1", "2", etc.)
            if (!matched && /^\d+$/.test(norm)) {
              const idx = parseInt(norm, 10) - 1;
              if (idx >= 0 && idx < allEvents.length) matched = allEvents[idx];
            }
          }
        }

        const boundEvent = await nativeRegistrationEvent(ctx.supabase, { registrationId: ctx.session.session_data._native_registration_id,
          businessId: ctx.business!.id, sessionId: ctx.session.id, phone: ctx.from });
        if (boundEvent === false || (boundEvent && matched?.id !== boundEvent)) {
          return { valid: false, errorMessage: 'This form is for a different event. Choose its registration event or cancel to leave.' };
        }
        if (!matched) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ticketing.event_not_found') };

        const available = matched.total_tickets - matched.tickets_sold;
        if (available <= 0) {
          return { valid: false, errorMessage: `Sorry, ${matched.name} is sold out! 😞` };
        }

        return {
          valid: true,
          data: {
            event_id: matched.id,
            event_name: matched.name,
            event_date: matched.date,
            event_time: matched.time,
            event_venue: matched.venue,
            event_price: matched.price,
            event_available: available,
            event_max_per_order: matched.max_per_order,
            event_image_url: matched.image_url || null,
          },
        };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._action === 'back') {
          delete ctx.session.session_data._action;
          return 'select_capability';
        }
        return 'select_ticket_type';
      },
    },

    // ── Select Ticket Type (skipped if no types exist) ──
    {
      id: 'select_ticket_type',
      async skipIf(ctx: FlowContext): Promise<boolean> {
        const eventId = ctx.session.session_data.event_id as string;

        // #716: Clear stale tier state from prior event selection
        delete ctx.session.session_data._all_tiers_paused;
        delete ctx.session.session_data._ticket_types;

        // #716: Distinguish tierless events from tiered events with all tiers paused.
        // First check if ANY tiers exist (active or not) for this event.
        const { data: allTiers, error: tierErr } = await ctx.supabase
          .from('event_ticket_types')
          .select('id, is_active')
          .eq('event_id', eventId)
          .limit(1);

        // Treat query errors as errors, not as tierless — fail closed
        if (tierErr) {
          ctx.session.session_data._all_tiers_paused = true;
          return false; // show unavailable message
        }

        if (!allTiers || allTiers.length === 0) {
          // Genuinely tierless event — use event-level price
          return true;
        }

        // Event has configured tiers — only show active ones
        const { data: types, error: activeErr } = await ctx.supabase
          .from('event_ticket_types')
          .select('id, name, price, total_tickets, tickets_sold, is_active')
          .eq('event_id', eventId)
          .eq('is_active', true)
          .order('sort_order');

        if (activeErr || !types || types.length === 0) {
          // All tiers paused (or query error) — fail closed
          ctx.session.session_data._all_tiers_paused = true;
          return false;
        }
        ctx.session.session_data._ticket_types = types;
        return false;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        // #716: All tiers paused — show unavailable, don't fall through to event-level
        if (ctx.session.session_data._all_tiers_paused) {
          return [{
            type: 'buttons',
            body: 'Sorry, tickets for this event are currently unavailable. The organizer has paused all ticket types.',
            buttons: [
              { id: 'back_to_events', title: getFlowCopy(ctx.copyLang, 'ticketing.other_events') },
              { id: 'cancel_tickets', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
            ],
          }];
        }

        const types = ctx.session.session_data._ticket_types as Array<{ id: string; name: string; price: number; total_tickets: number; tickets_sold: number }>;
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;

        // Filter out sold-out ticket types
        const availableTypes = types.filter(t => t.total_tickets - t.tickets_sold > 0);

        if (availableTypes.length === 0) {
          return [{
            type: 'buttons',
            body: getFlowCopy(ctx.copyLang, 'ticketing.all_sold_out'),
            buttons: [
              { id: 'back_to_events', title: getFlowCopy(ctx.copyLang, 'ticketing.other_events') },
              { id: 'cancel_tickets', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
            ],
          }];
        }

        return [{
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'ticketing.types_title'),
          body: getFlowCopy(ctx.copyLang, 'ticketing.select_type'),
          buttonLabel: getFlowCopy(ctx.copyLang, 'nav.view_options'),
          items: availableTypes.map(t => {
            const available = t.total_tickets - t.tickets_sold;
            return {
              title: truncTitle(t.name, 24),
              description: `${formatCurrency(t.price, cc)} • ${available} left`,
              postbackText: t.id,
            };
          }),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'back_to_events') {
          return { valid: true, data: { _ticket_type_action: 'back_to_events' } };
        }
        if (input === 'cancel_tickets') {
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('👍 No problem! Send *Hi* to start over.') });
          return { valid: true, data: { _ticket_type_action: 'cancel' } };
        }

        const types = ctx.session.session_data._ticket_types as Array<{ id: string; name: string; price: number; total_tickets: number; tickets_sold: number }>;
        let matched = types?.find(t => t.id === input) || null;

        // Fallback: fuzzy match by name (user typed ticket type name or partial match)
        if (!matched && types && types.length > 0) {
          const lower = input.toLowerCase().trim();
          matched = types.find(t => t.name.toLowerCase() === lower) || null;
          if (!matched) matched = types.find(t => t.name.toLowerCase().includes(lower) || lower.includes(t.name.toLowerCase())) || null;
          if (!matched && /^\d+$/.test(lower)) {
            const idx = parseInt(lower, 10) - 1;
            if (idx >= 0 && idx < types.length) matched = types[idx];
          }
        }

        const selected = matched;
        if (!selected) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ticketing.type_not_found') };

        const available = selected.total_tickets - selected.tickets_sold;
        if (available <= 0) return { valid: false, errorMessage: `Sorry, ${selected.name} tickets are sold out.` };

        return {
          valid: true,
          data: {
            ticket_type_id: selected.id,
            ticket_type_name: selected.name,
            event_price: selected.price, // Override event-level price
            event_available: available,
          },
        };
      },
      async next(ctx: FlowContext) {
        const action = ctx.session.session_data._ticket_type_action;
        if (action === 'back_to_events') {
          delete ctx.session.session_data._ticket_type_action;
          return 'select_event';
        }
        if (action === 'cancel') {
          return null;
        }
        return 'select_quantity';
      },
    },

    // ── Select Quantity ──
    {
      id: 'select_quantity',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const available = d.event_available as number;
        const eventMax = d.event_max_per_order as number | null;
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const bizMax = (meta.max_ticket_quantity as number) || 10;
        const maxTickets = eventMax || bizMax;
        const maxShow = Math.min(available, maxTickets);

        const eventDetails = [
          `🎟️ *${d.event_name}*`,
          `📅 ${new Date((d.event_date as string) + 'T00:00').toLocaleDateString(getLocale((ctx.business?.country_code || 'NG') as CountryCode), { weekday: 'long', day: 'numeric', month: 'long' })}`,
          d.event_venue ? `📍 ${d.event_venue}` : '',
          `💰 ${formatCurrency(d.event_price as number, (ctx.business?.country_code || 'NG') as CountryCode)} per ticket`,
          `🎫 ${available} tickets available`,
        ].filter(Boolean).join('\n');

        // Send event details + buttons together, image as follow-up.
        // WhatsApp processes images slower than text/buttons, so sending
        // the image first always results in buttons arriving before the image.
        // Solution: put all essential info in the button body, send image after.
        const buttonBody = d.event_image_url
          ? `How many tickets? (max ${maxShow})`
          : `${eventDetails}\n\nHow many tickets? (max ${maxShow})`;

        // If no image, include event details in the button body
        if (!d.event_image_url) {
          return [{
            type: 'buttons',
            body: buttonBody,
            buttons: [
              { id: '1', title: getFlowCopy(ctx.copyLang, 'ticketing.one_ticket') },
              ...(maxShow >= 2 ? [{ id: '2', title: getFlowCopy(ctx.copyLang, 'ticketing.two_tickets') }] : []),
              ...(maxShow >= 4 ? [{ id: '4', title: getFlowCopy(ctx.copyLang, 'ticketing.four_tickets') }] : []),
            ].slice(0, 3),
          }];
        }

        // With image: send image first with event details as caption,
        // persist to session so executor doesn't re-send, wait, then return buttons
        // WhatsApp doesn't support WebP — convert via our API proxy
        let imgUrl = d.event_image_url as string;
        if (imgUrl.toLowerCase().endsWith('.webp')) {
          const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
          imgUrl = `${appUrl}/api/images/convert?url=${encodeURIComponent(imgUrl)}`;
        }
        const imageSend = await ctx.sender.sendImage({
          to: ctx.from,
          imageUrl: imgUrl,
          caption: eventDetails,
        });

        // Mark that image was already sent (avoid re-send on validation retry)
        ctx.session.session_data._image_sent = true;

        // #1070: wait (bounded) until WhatsApp delivered the image before the buttons.
        // When delivery cannot be observed, keep the previous fixed 3 second delay.
        const waited = await awaitWhatsAppDelivery(ctx.supabase, [imageSend?.messageId]);
        if (waited === 'skipped') await new Promise(resolve => setTimeout(resolve, 3000));

        return [{
          type: 'buttons',
          body: `How many tickets? (max ${maxShow})`,
          buttons: [
            { id: '1', title: getFlowCopy(ctx.copyLang, 'ticketing.one_ticket') },
            ...(maxShow >= 2 ? [{ id: '2', title: getFlowCopy(ctx.copyLang, 'ticketing.two_tickets') }] : []),
            ...(maxShow >= 4 ? [{ id: '4', title: getFlowCopy(ctx.copyLang, 'ticketing.four_tickets') }] : []),
          ].slice(0, 3),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'go_back' || input.toLowerCase() === 'back') {
          return { valid: true, data: { _action: 'back_to_events' } };
        }

        const qty = parseInt(input, 10);

        if (isNaN(qty) || qty < 1) {
          return { valid: false, errorMessage: 'Please enter a valid number. Type *back* to go back.' };
        }

        // Re-query fresh availability to avoid stale session data
        const eventId = ctx.session.session_data.event_id as string;
        const ticketTypeId = ctx.session.session_data.ticket_type_id as string | undefined;
        let available: number;

        if (ticketTypeId) {
          const { data: tt } = await ctx.supabase
            .from('event_ticket_types')
            .select('total_tickets, tickets_sold, is_active')
            .eq('id', ticketTypeId)
            .single();
          // #716: Reject stale sessions where organizer paused the tier
          if (tt && !tt.is_active) {
            return { valid: false, errorMessage: 'Sorry, this ticket type is no longer available. Type *cancel* to start over.' };
          }
          available = tt ? tt.total_tickets - tt.tickets_sold : 0;
        } else {
          const { data: event } = await ctx.supabase
            .from('events')
            .select('total_tickets, tickets_sold')
            .eq('id', eventId)
            .single();
          available = event ? event.total_tickets - event.tickets_sold : 0;
        }

        // Update session with fresh availability
        ctx.session.session_data.event_available = available;

        if (available <= 0) {
          return { valid: false, errorMessage: 'Sorry, this event just sold out!' };
        }
        if (qty > available) {
          return { valid: false, errorMessage: `Only ${available} tickets available.` };
        }
        const eventMax = ctx.session.session_data.event_max_per_order as number | null;
        const meta = (ctx.session.session_data._biz_metadata || ctx.business?.metadata || {}) as Record<string, unknown>;
        const bizMax = (meta.max_ticket_quantity as number) || 10;
        const maxTickets = eventMax || bizMax;
        if (qty > maxTickets) {
          return { valid: false, errorMessage: `Maximum ${maxTickets} tickets per order.` };
        }

        const total = qty * (ctx.session.session_data.event_price as number);
        return { valid: true, data: { ticket_quantity: qty, total_amount: total } };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._action === 'back_to_events') {
          delete ctx.session.session_data._action;
          return 'select_event';
        }
        return 'ticket_confirmation';
      },
    },

    // ── Confirmation (consolidated: summary + T&C in one message) ──
    {
      id: 'ticket_confirmation',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const dateLabel = new Date((d.event_date as string) + 'T00:00').toLocaleDateString(getLocale(cc), {
          weekday: 'long', day: 'numeric', month: 'long',
        });
        const total = d.total_amount as number;
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const requireTerms = total > 0 && meta.require_terms_before_payment !== false;
        const termsUrl = getBusinessTermsUrl(ctx.business);

        const lines = [
          getFlowCopy(ctx.copyLang, 'ticketing.ticket_summary'),
          '',
          `🎪 ${d.event_name}`,
          `📅 ${dateLabel}`,
          d.event_venue ? `📍 ${d.event_venue}` : '',
          `🎟️ ${d.ticket_quantity} ticket${(d.ticket_quantity as number) > 1 ? 's' : ''}`,
          `💰 Total: ${formatCurrency(total, cc)}`,
        ].filter(Boolean);

        if (requireTerms) {
          lines.push('', `📎 Terms: ${termsUrl}`);
        }

        return [{
          type: 'buttons',
          body: lines.join('\n'),
          buttons: [
            { id: 'confirm', title: requireTerms ? getFlowCopy(ctx.copyLang, 'payment.accept_confirm') : getFlowCopy(ctx.copyLang, 'booking.confirm_btn') },
            { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
          ],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if ((input.toLowerCase() === 'cancel' || input.toLowerCase() === 'go_back')) return { valid: true, data: { _action: 'cancel' } };
        if (input.toLowerCase() === 'confirm') return { valid: true, data: { _action: 'confirm', _terms_accepted: true } };
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.confirm_hint') };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._action === 'cancel') {
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('❌ Ticket order cancelled.\n👉 Send *Hi* to start over.') });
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
      async next() { return 'process_tickets'; },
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

    // ── Process Tickets ──
    {
      id: 'process_tickets',
      nextAfterPrompt(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (d.payment_reference || d.bank_transfer_reference) return 'await_ticket_payment';
        return undefined;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        // #393: Suppress re-prompt while awaiting saved-card PIN entry
        if (d._awaiting_card_pin) return [];
        const qty = d.ticket_quantity as number;
        const total = d.total_amount as number;

        // ── T&C cancel check (before gate) ──
        if (d._terms_cancelled) {
          return [{ type: 'text', text: '👍 No problem! Your ticket purchase has been cancelled. Send *Hi* to start over.' }];
        }

        // ── T&C gate ──
        if (!d._terms_accepted && total > 0 && ctx.business?.metadata?.require_terms_before_payment !== false) {
          await ctx.supabase.from('bot_sessions')
            .update({ session_data: d })
            .eq('id', ctx.session.id);
          { const meta = (ctx.business?.metadata || {}) as Record<string, unknown>; return getTermsPrompt(ctx.business?.name || 'Events', meta.terms_text as string | undefined, ctx.business?.slug, meta.terms_url as string | undefined); }
        }

        // Validate the native association before user/booking/payment mutation.
        const boundEvent = await nativeRegistrationEvent(ctx.supabase, { registrationId: d._native_registration_id,
          businessId: ctx.business!.id, sessionId: ctx.session.id, phone: ctx.from });
        if (boundEvent === false || (boundEvent && boundEvent !== d.event_id)) {
          return [{ type: 'text', text: 'This registration no longer matches the selected event. Please contact the business.' }];
        }

        // Ensure user exists
        let userId = ctx.session.user_id;
        if (!userId) {
          userId = await createWhatsAppUser(ctx.supabase, ctx.from, (d.first_name as string) || '', (d.last_name as string) || '');
          if (userId) {
            ctx.session.user_id = userId;
            await ctx.supabase.from('bot_sessions').update({ user_id: userId }).eq('id', ctx.session.id);
          }
        }
        if (!userId) return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];

        // CAP-001 Point C: Verify CURRENT capability before CREATE_NEW ticket
        if (ctx.business) {
          const { requireCurrentCapability } = await import('./shared/capability-guard');
          const capGuard = await requireCurrentCapability(ctx.supabase, {
            session: { id: ctx.session.id, version: ctx.session.version, session_data: ctx.session.session_data },
            businessId: ctx.business.id,
            capability: 'ticketing',
            action: 'create_new',
          });
          if (!capGuard.allowed) { if (capGuard.recoveryStatus === 'stale') return [];
            return [{ type: 'text' as const, text: await ctx.t(capGuard.customerMessage) }];
          }
        }

        // ── Tier limit check for tickets (per-event) ──
        if (ctx.business) {
          const tierResult = await checkTierLimit(
            ctx.supabase,
            ctx.business.id,
            'tickets',
            ctx.business.subscription_tier,
            d.event_id as string,
          );
          if (!tierResult.allowed) {
            return [{ type: 'text', text: await ctx.t('⚠️ This event has reached its ticket limit for this plan.\n💬 Please contact the event organizer.') }];
          }
          if (tierResult.softBlock) {
            createNotification(ctx.supabase, {
              businessId: ctx.business.id,
              type: 'tier_limit_warning',
              channel: 'in_app',
              subject: 'Ticket limit approaching',
              body: `You've sold ${tierResult.current}/${tierResult.limit} tickets for this event. Upgrade for more.`,
            }).catch(err => logger.withContext({ op: 'ticketing.tier-limit-notification', ...safeLogErrorContext(err) }).error('[TICKETING] Failed to create tier limit notification'));
          }
        }

        // #716: DB-atomic booking creation via create_ticket_booking_checked RPC.
        // Acquires FOR UPDATE lock on the tier row, checks is_active + availability,
        // and creates the booking in a single transaction. Closes the TOCTOU gap
        // between application-level reads and INSERT. Does NOT increment tickets_sold
        // (deferred to finalize_free_ticket_booking after payment).
        // Idempotent: returns existing booking if bot_session_id matches.
        const isNewBooking = !(d.booking_id && d.reference_code);
        let booking: { id: string; reference_code: string };
        let freshlyCreated = false;

        if (!isNewBooking) {
          booking = { id: d.booking_id as string, reference_code: d.reference_code as string };
        } else {
          const { data: rpcResult, error: rpcErr } = await ctx.supabase
            .rpc('create_ticket_booking_checked', {
              p_business_id: ctx.business!.id,
              p_event_id: d.event_id as string,
              p_ticket_type_id: (d.ticket_type_id as string) || null,
              p_quantity: qty,
              p_user_id: userId,
              p_total_amount: total,
              p_guest_name: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
              p_guest_phone: ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`,
              p_bot_session_id: ctx.session.id,
              p_expected_price: d.event_price as number,
            });

          if (rpcErr) {
            if (rpcErr.message?.includes('unsupported_tax_purchase')) return [{ type: 'text', text: 'This purchase needs an itemized invoice from the business so tax can be shown correctly. Please contact the business to continue.' }];
            // Tier paused or all-paused between selection and booking
            if (rpcErr.message?.includes('tier_paused') || rpcErr.message?.includes('all_tiers_paused')) {
              return [{ type: 'text' as const, text: await ctx.t('Sorry, this ticket type is no longer available. Send *Hi* to start over.') }];
            }
            if (rpcErr.message?.includes('price_changed')) {
              return [{ type: 'text' as const, text: await ctx.t('The ticket price has changed. Send *Hi* to start over with the updated price.') }];
            }
            logger.withContext({ op: 'ticketing.create-booking-rpc', ...safeLogErrorContext(rpcErr) }).error('[TICKETING] create_ticket_booking_checked failed');
            return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];
          }

          const row = Array.isArray(rpcResult) ? rpcResult[0] : rpcResult;
          if (!row?.success) {
            return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'ticketing.sold_out') || 'Sorry, this event just sold out!' }];
          }

          booking = { id: row.booking_id, reference_code: row.reference_code };
          freshlyCreated = true;

          // tickets_sold is incremented AFTER payment verification in await_ticket_payment.validate()
          // For free events, it's incremented below before confirmation.

          d.booking_id = booking.id;
          d.reference_code = booking.reference_code;
        }
        if (typeof d._native_registration_id === 'string') {
          const { attachNativeRegistration } = await import('@/lib/whatsapp-forms/registration');
          await attachNativeRegistration(ctx.supabase, d._native_registration_id, booking.id, ctx.session.id);
        }
        // Platform fee is recorded after payment is verified in await_ticket_payment

        const dateLabel = new Date((d.event_date as string) + 'T00:00').toLocaleDateString(getLocale((ctx.business?.country_code || 'NG') as CountryCode), {
          weekday: 'long', day: 'numeric', month: 'long',
        });

        if (total > 0) {
          // #268: Saved-card offer — check BEFORE payment link
          const savedCardOffer = await buildSavedCardOffer(ctx, total, { transactionCategory: 'ticketing', entity: { bookingId: booking.id } });
          if (savedCardOffer) {
            d._saved_method_id = savedCardOffer.display.id;
            d._pending_deposit = total;
            await ctx.supabase.from('bot_sessions')
              .update({ session_data: d })
              .eq('id', ctx.session.id);
            return [savedCardOffer.prompt];
          }

          const paymentResult = await initializePayment(ctx.supabase, {
            bookingId: booking.id,
            userId,
            amount: total,
            referenceCode: booking.reference_code,
            businessName: ctx.business?.name || 'Events',
            phone: ctx.from,
            countryCode: (ctx.business?.country_code || 'NG') as CountryCode,
            gatewayOverride: ctx.business?.payment_gateway || null,
            businessId: ctx.business?.id,
            inboundChannelId: ctx.session.session_data._inbound_channel_id as string | undefined,
            confirmationOrigin: 'whatsapp' as const,
            transactionCategory: 'ticketing',
          });

          // Check if business qualifies for direct bank transfer
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          const { qualifies: _btQualifies, bankAccount, platformSettings: ps } = await checkBankTransferEligibility(ctx.supabase, {
            businessId: ctx.business!.id,
            countryCode: cc,
            subscriptionTier: ctx.business?.subscription_tier || 'free',
            amount: total,
          });

          if (paymentResult) {
            d.payment_reference = paymentResult.reference;

            if (bankAccount) {
              // Dual-option: online + bank transfer
              const transferRef = await createPendingTransfer(ctx.supabase, {
                businessId: ctx.business!.id,
                entityId: { booking_id: booking.id },
                customerPhone: ctx.from,
                customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
                amount: total,
                countryCode: cc,
                transferExpiryHours: ps.transfer_expiry_hours,
              });
              if (!transferRef) return [{ type: 'text' as const, text: await ctx.t('⚠️ Unable to create bank transfer.\n👉 Please try again or use the online payment link.') }];
              d.bank_transfer_reference = transferRef;
              d.bank_transfer_offered = true;
              d.bank_transfer_amount = total;

              await ctx.supabase
                .from('bot_sessions')
                .update({ session_data: d })
                .eq('id', ctx.session.id);

              // #268: Consolidated into 1 message
              return [{
                type: 'buttons',
                body: [
                  getFlowCopy(ctx.copyLang, 'ticketing.tickets_reserved'),
                  '',
                  `🎟️ ${d.event_name}`,
                  `📅 ${dateLabel}`,
                  `🎟️ ${qty} ticket${qty > 1 ? 's' : ''}`,
                  // F15: with the fees (none today) the sale line reads "Price", and the fees and total
                  // to pay sit under the online option only: a bank transfer never carries them.
                  customerFeePriceInstead(`💰 ${formatCurrency(total, cc)}`, ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc)),
                  `🔑 Ref: *${booking.reference_code}*`,
                  '',
                  getFlowCopy(ctx.copyLang, 'payment.pay_online'),
                  ...customerFeeOnlineLines(ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc)),
                  paymentResult.url,
                  '',
                  getFlowCopy(ctx.copyLang, 'payment.bank_transfer_title'),
                  formatBankTransferBlock(bankAccount, formatCurrency(total, cc), transferRef),
                ].join('\n'),
                buttons: [
                  { id: d.payment_reference ? `i_paid_ref:${d.payment_reference}` : 'i_paid_online', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid_online') },
                  { id: 'sent_transfer', title: getFlowCopy(ctx.copyLang, 'payment.ive_sent_transfer') },
                  { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
                ],
              }];
            }

            // Standard Paystack-only flow
            await ctx.supabase
              .from('bot_sessions')
              .update({ session_data: d })
              .eq('id', ctx.session.id);

            // #268: Consolidated into 1 message
            return [{
              type: 'buttons',
              // F15: the payment fee and the total to pay go under the amount when this payment carries
              // a line (none today); otherwise the message is unchanged.
              body: withCustomerFeeLines(`${getFlowCopy(ctx.copyLang, 'ticketing.tickets_reserved')}\n\n🎟️ ${d.event_name}\n📅 ${dateLabel}\n🎟️ ${qty} ticket${qty > 1 ? 's' : ''}\n💰 ${formatCurrency(total, cc)}\n🔑 Ref: *${booking.reference_code}*\n\n💳 ${getFlowCopy(ctx.copyLang, 'payment.pay_here')}\n${paymentResult.url}\n\n${getFlowCopy(ctx.copyLang, 'payment.auto_confirm')}`,
                ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc)),
              buttons: [
                { id: d.payment_reference ? `i_paid_ref:${d.payment_reference}` : 'i_paid', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid') },
                { id: 'retry_payment', title: getFlowCopy(ctx.copyLang, 'payment.get_new_link') },
                { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
              ],
            }];
          }

          // Payment gateway failed — but bank transfer may still be available
          if (bankAccount) {
            const transferRef = await createPendingTransfer(ctx.supabase, {
              businessId: ctx.business!.id,
              entityId: { booking_id: booking.id },
              customerPhone: ctx.from,
              customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
              amount: total,
              countryCode: cc,
              transferExpiryHours: ps.transfer_expiry_hours,
            });
            if (!transferRef) return [{ type: 'text' as const, text: await ctx.t('⚠️ Unable to create bank transfer.\n👉 Please try again or use the online payment link.') }];
            d.bank_transfer_reference = transferRef;
            d.bank_transfer_offered = true;
            d.bank_transfer_amount = total;

            await ctx.supabase
              .from('bot_sessions')
              .update({ session_data: d })
              .eq('id', ctx.session.id);

            return [
              {
                type: 'text',
                text: [
                  getFlowCopy(ctx.copyLang, 'payment.bank_transfer_header'),
                  '',
                  `🎟️ ${d.event_name}`,
                  `📅 ${dateLabel}`,
                  `🎟️ ${qty} ticket${qty > 1 ? 's' : ''}`,
                  `💰 ${formatCurrency(total, cc)}`,
                  `🔑 Ref: *${booking.reference_code}*`,
                  '',
                  getFlowCopy(ctx.copyLang, 'payment.transfer_to'),
                  formatBankTransferBlock(bankAccount, formatCurrency(total, cc), transferRef),
                ].join('\n'),
              },
              {
                type: 'buttons',
                body: getFlowCopy(ctx.copyLang, 'payment.tap_after_transfer'),
                buttons: [...BANK_ONLY_BUTTONS],
              },
            ];
          }

          // Payment initialization failed — do NOT fall through to free ticket path
          logger.withContext({ op: 'ticketing.payment-init', bookingId: booking.id, eventId: d.event_id as string }).error('[TICKETING] Payment init failed');
          return [
            {
              type: 'text',
              text: `⚠️ Something went wrong setting up your payment.\n👉 Send *Hi* to start over.`,
            },
          ];
        }

        // Free event — finalize ticket counters via atomic idempotent RPC.
        // Uses booking identity: same booking finalized twice → counters increment once.
        const { data: finResult, error: finError } = await ctx.supabase.rpc('finalize_free_ticket_booking', {
          p_booking_id: booking.id,
          p_event_id: d.event_id as string,
          p_ticket_type_id: (d.ticket_type_id as string) || null,
          p_quantity: qty,
        });
        if (finError || !finResult?.success) {
          logger.withContext({ op: 'ticketing.finalize', bookingId: booking.id, error: finError?.message || finResult?.reason }).error('[TICKETING] Free ticket finalization failed');
          return [{ type: 'text', text: '⚠️ Something went wrong finalizing your tickets.\n👉 Send *Hi* to try again.' }];
        }

        // Free event — create canonical ticket rows before marking complete
        const freeTicketResult = await sendTicketsAfterPurchase({
          supabase: ctx.supabase,
          sender: ctx.sender,
          businessId: ctx.business!.id,
          bookingId: booking.id,
          eventId: d.event_id as string,
          eventName: d.event_name as string,
          eventDate: dateLabel,
          eventTime: d.event_time as string | undefined,
          venue: (d.event_venue as string) || '',
          guestName: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
          guestPhone: ctx.from,
          referenceCode: booking.reference_code,
          quantity: qty,
          // Presentation-only fields for enhanced ticket PDF
          flyerUrl: (d.event_image_url as string) || undefined,
          ticketTypeName: (d.ticket_type_name as string) || undefined,
          ticketPrice: (d.event_price as number) || undefined,
          countryCode: (ctx.business?.country_code || 'NG') as CountryCode,
        });
        if (!freeTicketResult.success) {
          logger.error('[TICKETING] Free ticket creation failed:', freeTicketResult.error);
          return [{ type: 'text', text: '⚠️ Something went wrong creating your tickets.\n👉 Send *Hi* to try again.' }];
        }

        // Notify owner: email + WhatsApp
        notifyOwnerNewTicketSale({
          supabase: ctx.supabase,
          sender: ctx.sender,
          businessId: ctx.business!.id,
          businessName: ctx.business!.name,
          countryCode: (ctx.business?.country_code || 'NG') as CountryCode,
          referenceCode: booking.reference_code,
          customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
          eventName: d.event_name as string,
          quantity: qty,
          ticketTypeName: d.ticket_type_name as string | undefined,
          totalAmount: total,
        }).catch(err => logger.withContext({ op: 'ticketing.free-notify', ...safeLogErrorContext(err) }).error('[TICKETING] Notify error'));

        // In-app notification
        createNotification(ctx.supabase, {
          businessId: ctx.business!.id,
          bookingId: booking.id,
          type: 'ticket_sale',
          channel: 'whatsapp',
          body: `New ticket sale: ${qty} ticket${qty > 1 ? 's' : ''} for ${d.event_name}. Ref: ${booking.reference_code}`,
        }).catch(err => logger.withContext({ op: 'ticketing.free-notification', ...safeLogErrorContext(err) }).error('[TICKETING] Notification error'));

        return [{
          type: 'text',
          _afterSend: await prepareFreeCompletion(ctx, { completionKey: `booking:${booking.id}`, kind: 'ticketing' }),
          text: getTicketConfirmationMessage({
            eventName: d.event_name as string,
            dateLabel,
            venue: (d.event_venue as string) || '',
            quantity: qty,
            totalAmount: total,
            referenceCode: booking.reference_code,
            subscriptionTier: ctx.business?.subscription_tier,
            isWhitelabel: ctx.business?.is_whitelabel,
          }),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'accept_terms') {
          return { valid: true, data: { _terms_accepted: true } };
        }
        if (input === 'cancel_terms') {
          return { valid: true, data: { _terms_cancelled: true } };
        }
        // #268: Handle saved-card input
        const d = ctx.session.session_data;
        if (d._saved_method_id || d._awaiting_card_pin) {
          const savedResult = await handleSavedCardInput(input, ctx, {
            amount: d._pending_deposit as number || d.total_amount as number,
            reference: `${d.reference_code as string}-saved`,
            entityId: { bookingId: d.booking_id as string },
            transactionCategory: 'ticketing',
          });
          if (savedResult) return savedResult;
        }
        return { valid: true };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        // Stay on step while awaiting saved-card PIN — do not complete flow
        if (d._awaiting_card_pin) return 'process_tickets';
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
              await ctx.sender.sendText({ to: ctx.from, text: '✅ Card charged! Processing your tickets.\n\nConfirmation arriving shortly.' });
              return 'await_ticket_payment';
            }
          }
          return null;
        }
        if (d._saved_card_indeterminate || d._saved_card_requires_auth) {
          d.payment_reference = `${d.reference_code as string}-saved`;
          return 'await_ticket_payment';
        }
        if (d._saved_card_cancelled) {
          // R7: CAS-cancel pending ticket booking with authoritative race handling
          const cancelBookingId = d.booking_id as string;
          if (cancelBookingId) {
            const { data: cancelResult, error: cancelErr } = await ctx.supabase
              .from('bookings')
              .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
              .eq('id', cancelBookingId)
              .in('status', ['pending'])
              .select('id');
            if (cancelErr) {
              logger.error('[TICKETING] Saved-card cancel DB error', cancelErr);
              return null; // fail closed
            }
            if (cancelResult?.length) {
              // CAS succeeded — cancellation established
              if (d.bank_transfer_reference) {
                await ctx.supabase.from('pending_transfers')
                  .update({ status: 'cancelled' })
                  .eq('reference_code', d.bank_transfer_reference as string)
                  .eq('status', 'pending');
              }
              await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('❌ Ticket order cancelled.\n👉 Send *Hi* to start over.') });
              return null;
            }
            // Zero rows — re-read authoritative state
            const { data: bk, error: readErr } = await ctx.supabase.from('bookings')
              .select('status, deposit_status').eq('id', cancelBookingId).single();
            if (readErr || !bk) {
              logger.error('[TICKETING] Saved-card cancel re-read failed', readErr);
              return null; // fail closed
            }
            if (bk.deposit_status === 'paid' || bk.status === 'confirmed') {
              // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
              return null;
            }
            if (bk.status === 'cancelled') {
              await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('❌ Ticket order cancelled.\n👉 Send *Hi* to start over.') });
              return null;
            }
            // Unexpected state — fail closed
            logger.warn('[TICKETING] Saved-card cancel: unexpected booking state', bk.status);
            return null;
          }
          // R8: Missing durable entity ID — fail closed, no cancellation claim
          logger.warn('[TICKETING] Saved-card cancel: no booking_id — fail closed');
          return null;
        }
        if (d._skip_saved_card && d._saved_method_id) {
          delete d._saved_method_id;
          // Retain _skip_saved_card so buildSavedCardOffer() is bypassed on re-prompt
          return 'process_tickets';
        }
        if (d._terms_accepted || d._terms_cancelled) {
          if (!d._terms_loop_consumed) {
            d._terms_loop_consumed = true;
            return 'process_tickets';
          }
        }
        return null;
      },
    },

    // ── Await Ticket Payment ──
    {
      id: 'await_ticket_payment',
      acceptsMedia: true,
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
        const text = input.toLowerCase();
        const d = ctx.session.session_data;

        if (text === 'retry_payment') {
          // #375: If session has a saved-card payment ID, use centralized recovery first
          const scPaymentId = d._saved_card_payment_id as string | undefined;
          if (scPaymentId) {
            const { recoverSavedCardPaymentForFlow, mapSavedCardRecoveryToValidation } = await import('@/lib/payments/bot-recovery');
            const scResult = await recoverSavedCardPaymentForFlow(ctx.supabase, scPaymentId);
            const mapped = mapSavedCardRecoveryToValidation(scResult, d);
            if (mapped) return mapped;
            // not_applicable → fall through to ordinary recovery
          }
          const ref = ctx.session.session_data.payment_reference as string;
          if (!ref) {
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.already_paid_hint') };
          }
          const { verifyAndReconcilePayment } = await import('@/lib/payments/bot-recovery');
          const recovery = await verifyAndReconcilePayment(ctx.supabase, ref);
          if (recovery.outcome === 'not_paid') {
            ctx.session.session_data._payment_retry_blocked = undefined;
            return { valid: true, data: { _retry_payment: true } };
          }
          if (recovery.outcome === 'completed' || recovery.outcome === 'not_deliverable') {
            // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
            return { valid: true, data: { _action: 'payment_confirmed' } };
          }
          ctx.session.session_data._payment_retry_blocked = true;
          return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.still_verifying') };
        }

        if ((text === 'cancel' || text === 'go_back')) {
          const bookingId = d.booking_id as string;
          if (bookingId) {
            // Cancel only if booking is still pending — CAS-style guard prevents
            // overwriting a booking that Payment Authority already confirmed.
            const { data: cancelResult, error: cancelErr } = await ctx.supabase
              .from('bookings')
              .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
              .eq('id', bookingId)
              .in('status', ['pending'])
              .select('id');

            if (cancelErr) {
              await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⚠️ Something went wrong.\n👉 Please try again.') });
              return { valid: false, errorMessage: '' };
            }

            if (!cancelResult?.length) {
              const { data: bk, error: readErr } = await ctx.supabase.from('bookings')
                .select('status, deposit_status').eq('id', bookingId).single();
              if (readErr) {
                await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⚠️ Something went wrong.\n👉 Please try again.') });
                return { valid: false, errorMessage: '' };
              }
              if (bk?.deposit_status === 'paid' || bk?.status === 'confirmed') {
                // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
                return { valid: true, data: { _action: 'already_confirmed' } };
              }
            }
          }
          if (d.bank_transfer_reference) {
            await ctx.supabase
              .from('pending_transfers')
              .update({ status: 'cancelled' })
              .eq('reference_code', d.bank_transfer_reference as string);
          }
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(`❌ Ticket purchase from *${ctx.business?.name || 'business'}* cancelled.\n👉 Send *Hi* to start over.`) });
          return { valid: true, data: { _action: 'cancel' } };
        }

        // ── Bank transfer proof: image uploaded ──
        if (ctx.mediaType === 'image' && ctx.mediaUrl && d.bank_transfer_reference) {
          const transferRef = d.bank_transfer_reference as string;
          const expectedAmount = d.bank_transfer_amount as number;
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
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⏰ This transfer has expired.\n👉 Please start a new ticket purchase.') });
            return { valid: true, data: { _action: 'transfer_expired' } };
          }

          if (ctx.business) {
            const custName = `${d.first_name || ''} ${d.last_name || ''}`.trim() || 'Customer';
            notifyOwnerNewTicketSale({
              supabase: ctx.supabase,
              sender: ctx.sender,
              businessId: ctx.business.id,
              businessName: ctx.business.name,
              countryCode: cc,
              referenceCode: transferRef,
              customerName: custName,
              totalAmount: expectedAmount,
              eventName: `${d.event_name as string} (Bank Transfer)`,
              quantity: d.ticket_quantity as number,
            }).catch(err => logger.withContext({ op: 'ticketing.transfer-notify', ...safeLogErrorContext(err) }).error('[TICKETING] Transfer notify error'));

            createNotification(ctx.supabase, {
              businessId: ctx.business.id,
              bookingId: d.booking_id as string,
              type: 'transfer_proof_received',
              channel: 'whatsapp',
              body: `Transfer proof received from ${custName} for ${formatCurrency(expectedAmount, cc)} tickets. Ref: ${transferRef}. Confirm in Dashboard → Pending Transfers.`,
            }).catch(err => logger.withContext({ op: 'ticketing.transfer-notification', ...safeLogErrorContext(err) }).error('[TICKETING] Transfer notification error'));
          }

          const ocrHint = ocrMatches ? `\n\n🤖 _Receipt details match your payment reference._` : '';
          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`✅ Payment proof received. *${ctx.business?.name || 'The business'}* will review and confirm your tickets shortly.\n\nRef: *${transferRef}*${ocrHint}\n\nSend *Hi* to continue.`),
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
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⏰ This transfer has expired.\n👉 Please start a new ticket purchase.') });
            return { valid: true, data: { _action: 'transfer_expired' } };
          }
          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`✅ Transfer reference received. *${ctx.business?.name || 'The business'}* will review and confirm your tickets shortly.\n\nRef: *${d.bank_transfer_reference}*\n\nSend *Hi* to continue.`),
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
          // Authority handles: provider verification, booking confirmation, ticket
          // inventory finalization, ticket delivery, platform fee, Stage 3 confirmation.
          const { verifyAndReconcilePayment } = await import('@/lib/payments/bot-recovery');
          const recovery = await verifyAndReconcilePayment(ctx.supabase, ref);

          if (recovery.outcome === 'completed' || recovery.outcome === 'not_deliverable') {
            // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
            return { valid: true, data: { _action: 'payment_confirmed' } };
          }

          if (recovery.outcome === 'processing' || recovery.outcome === 'retryable') {
            d._payment_retry_blocked = true;
            await ctx.sender.sendText({
              to: ctx.from,
              text: await ctx.t('✅ Payment received! Your tickets are being processed.\n\nYou\'ll get them shortly. If not, tap *I\'ve Paid* again.'),
            });
            return { valid: true, data: { _action: 'payment_processing' } };
          }

          if (recovery.outcome === 'not_paid') {
            d._payment_retry_blocked = undefined;
            return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.not_received') };
          }

          if (recovery.outcome === 'provider_error') {
            d._payment_retry_blocked = true;
            return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.verify_failed') };
          }

          d._payment_retry_blocked = true;
          return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic_retry') };
        }

        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.ive_paid_hint') };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (d._retry_payment) {
          delete d._retry_payment;
          return 'process_tickets';
        }
        // Keep session active for processing/retryable lifecycle
        if (d._action === 'payment_processing') {
          return 'await_ticket_payment';
        }
        return null;
      },
    },
  ],
};
