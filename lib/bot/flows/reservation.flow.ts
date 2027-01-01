import { bookingListRows, bookingPageSelection } from './shared/booking-list-pages';
import { persistStoreCustomerEmail, reuseStoreCustomerEmail } from './shared/customer-email';
import { prepareFreeCompletion } from './shared/free-completion';
import type { FlowDefinition, FlowContext, PromptMessage, ValidationResult } from './types';
import { getFlowCopy } from './flow-localization';
import { formatCurrency, getLocale, getMaxQuantity, getCurrencyCode, type CountryCode } from '@/lib/constants';
import { analyzeReceipt, receiptMatchesExpected } from '@/lib/bot/receipt-ocr';
import { parseIvePaidInput, isIvePaidInput } from '@/lib/bot/flows/shared/ive-paid-input';
import { checkBankTransferEligibility, createPendingTransfer, formatBankTransferBlock, submitTransferProof, BANK_ONLY_BUTTONS } from './shared/bank-transfer';
import { awaitTransferProof, bankTransferPaymentPrompt } from './shared/bank-transfer-proof';
import { createWhatsAppUser, findUserByPhone, isReservedEmailDomain } from './shared/user';
import { initializePayment } from './shared/payment';
import { truncTitle } from '../utils/truncate';
import { createNotification } from './shared/notifications';
import { notifyOwnerNewBooking } from './shared/notify-owner';
import { getReservationConfirmationMessage } from './shared/templates';
import { handlePostCompletion } from './shared/post-completion';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { getPoweredByFooter } from '@/lib/whitelabel';
import { getTermsPrompt, getBusinessTermsUrl } from './shared/terms';
import { getCalendarLinksText } from '@/lib/calendar/generate-links';
import type { SubscriptionTier } from '@/lib/constants';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { buildSavedCardOffer, handleSavedCardInput } from './shared/saved-card-flow';
import { safeButtons } from './shared/safe-interactive';
import { customerFeeLinesInstead, customerFeeOnlineLines, customerFeePriceInstead } from '@/lib/payments/customerFeeDisplay';

/**
 * Finished stays free their nights; every other status holds them. Same
 * deny-list as M522's reservations_no_overlapping_stay.
 */
const FINISHED_STAY_STATUSES = '(cancelled,no_show,checked_out,completed)';

/**
 * Are any nights in [checkIn, checkOut) taken at this property? Looks at
 * stays that are not finished (including legacy rows that only carry
 * service_id, which M522 does not cover) and the merchant's blocked dates
 * (date_from..date_to, both ends blocked, as in the date lists). A stay
 * created by this same bot session is not a conflict: a double tap must
 * reach the existing same-session reuse, not "not available".
 */
async function findStayConflict(
  ctx: FlowContext,
  propertyId: string,
  checkIn: string,
  checkOut: string,
): Promise<'free' | 'taken' | 'error'> {
  const [stays, blocked] = await Promise.all([
    ctx.supabase
      .from('reservations')
      .select('id')
      .eq('business_id', ctx.business!.id)
      .or(`property_id.eq.${sanitizeFilterValue(propertyId)},service_id.eq.${sanitizeFilterValue(propertyId)}`)
      .or(`bot_session_id.is.null,bot_session_id.neq.${sanitizeFilterValue(ctx.session.id)}`)
      .not('status', 'in', FINISHED_STAY_STATUSES)
      .lt('check_in', checkOut)
      .gt('check_out', checkIn)
      .limit(1),
    ctx.supabase
      .from('property_blocked_dates')
      .select('id')
      .eq('business_id', ctx.business!.id)
      .eq('property_id', propertyId)
      .lt('date_from', checkOut)
      .gte('date_to', checkIn)
      .limit(1),
  ]);
  if (stays.error || blocked.error) return 'error';
  return (stays.data?.length || blocked.data?.length) ? 'taken' : 'free';
}

/**
 * Clear the chosen dates (keep the property) and offer Choose New Dates / Cancel.
 * The terms flags are cleared too, so the second pass (new dates, then
 * "I Accept & Confirm" again) runs exactly like the first.
 */
function datesTakenPrompt(d: Record<string, unknown>): PromptMessage[] {
  delete d.check_in;
  delete d.check_out;
  delete d.nights;
  delete d._availability_checked;
  delete d._terms_accepted;
  delete d._terms_cancelled;
  delete d._terms_loop_consumed;
  return [{
    type: 'buttons',
    body: 'Sorry, this property is not available for the selected dates.',
    buttons: [
      { id: 'recovery_change_dates', title: 'Choose New Dates' },
      { id: 'recovery_exit', title: 'Cancel' },
    ],
  }];
}

export const reservationFlow: FlowDefinition = {
  type: 'reservation',
  steps: [
    // ── Step 1: Select Property ──
    {
      id: 'select_apartment',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        if (!ctx.business) return [{ type: 'text', text: '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.' }];

        // Query properties table (new) with fallback to services (legacy)
        let listings: Array<{ id: string; name: string; price: number; deposit_amount: number; max_guests?: number }> = [];
        const { data: properties } = await ctx.supabase
          .from('properties')
          .select('id, name, price, deposit_amount, max_guests')
          .eq('business_id', ctx.business.id)
          .eq('is_active', true)
          .order('sort_order');

        if (properties && properties.length > 0) {
          listings = properties;
        } else {
          // Fallback: legacy services for businesses not yet migrated
          const { data: services } = await ctx.supabase
            .from('services')
            .select('id, name, price, deposit_amount')
            .eq('business_id', ctx.business.id)
            .eq('is_active', true)
            .neq('service_type', 'giving')
            .order('sort_order');
          listings = (services || []).map(s => ({ ...s, deposit_amount: s.deposit_amount || 0 }));
        }

        if (listings.length === 0) {
          return [{
            type: 'buttons',
            body: 'No options are currently available.',
            buttons: [
              { id: 'recovery_other_options', title: 'Other Options' },
              { id: 'recovery_exit', title: 'Exit' },
            ],
          }];
        }

        const cc = (ctx.business.country_code || 'NG') as CountryCode;
        return [{
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'ordering.select_option'),
          body: 'What would you like to book?',
          buttonLabel: 'Choose',
          items: bookingListRows(ctx, '_property_list_page', listings.map(p => ({
            title: truncTitle(p.name, 24),
            description: p.price > 0 ? `${formatCurrency(p.price, cc)}/night${p.max_guests ? ` • up to ${p.max_guests} guests` : ''}` : '',
            postbackText: p.id,
          }))),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const page = await bookingPageSelection(input, ctx, '_property_list_page', this.prompt);
        if (page) return page;
        // Recovery buttons from empty-listings prompt
        if (input === 'recovery_other_options') {
          return { valid: true, data: { _recovery_action: 'other_options' } };
        }
        if (input === 'recovery_exit') {
          return { valid: true, data: { _action: 'cancel' } };
        }

        // Try properties first, fall back to services
        let match: { id: string; name: string; price: number; deposit_amount: number } | null = null;

        const { data: property } = await ctx.supabase
          .from('properties')
          .select('id, name, price, deposit_amount')
          .eq('id', input)
          .eq('business_id', ctx.business!.id)
          .maybeSingle();

        if (property) {
          match = { ...property, deposit_amount: property.deposit_amount || 0 };
        } else {
          const { data: service } = await ctx.supabase
            .from('services')
            .select('id, name, price, deposit_amount')
            .eq('id', input)
            .eq('business_id', ctx.business!.id)
            .maybeSingle();
          if (service) match = { ...service, deposit_amount: service.deposit_amount || 0 };
        }

        // Fallback: fuzzy match by name (user typed property name or partial match)
        if (!match) {
          // Try properties table first
          const { data: allProperties } = await ctx.supabase
            .from('properties')
            .select('id, name, price, deposit_amount')
            .eq('business_id', ctx.business!.id)
            .eq('is_active', true);

          let listings: Array<{ id: string; name: string; price: number; deposit_amount: number }> = (allProperties || []).map(p => ({ ...p, deposit_amount: p.deposit_amount || 0 }));

          // Fall back to services if no properties
          if (listings.length === 0) {
            const { data: allServices } = await ctx.supabase
              .from('services')
              .select('id, name, price, deposit_amount')
              .eq('business_id', ctx.business!.id)
              .eq('is_active', true)
              .neq('service_type', 'giving');
            listings = (allServices || []).map(s => ({ ...s, deposit_amount: s.deposit_amount || 0 }));
          }

          if (listings.length > 0) {
            const norm = input.toLowerCase().trim();
            // Exact name match
            match = listings.find(p => p.name.toLowerCase() === norm) || null;
            // Partial match (input contains name or vice versa)
            if (!match) {
              match = listings.find(p =>
                norm.includes(p.name.toLowerCase()) || p.name.toLowerCase().includes(norm)
              ) || null;
            }
            // Numbered selection (user types "1", "2", etc.)
            if (!match && /^\d+$/.test(norm)) {
              const idx = parseInt(norm, 10) - 1;
              if (idx >= 0 && idx < listings.length) match = listings[idx];
            }
          }
        }

        if (!match) return { valid: false, errorMessage: 'That option is not available. Tap one of the choices above.' };

        return {
          valid: true,
          data: {
            property_id: match.id,
            service_name: match.name,
            nightly_rate: match.price,
            service_deposit: match.deposit_amount,
          },
        };
      },
      async next(ctx: FlowContext) {
        delete ctx.session.session_data._property_list_page;
        if (ctx.session.session_data._recovery_action === 'other_options') {
          delete ctx.session.session_data._recovery_action;
          return 'select_capability';
        }
        if (ctx.session.session_data._action === 'cancel') {
          return null;
        }
        return 'select_checkin';
      },
      async skipIf(ctx: FlowContext) {
        if (ctx.session.session_data.skip_apartment) return true;
        if (!ctx.business) return false;

        // Auto-select if only one property/listing exists
        const { data: properties } = await ctx.supabase
          .from('properties')
          .select('id, name, price, deposit_amount')
          .eq('business_id', ctx.business.id)
          .eq('is_active', true);

        let listings = properties || [];
        if (listings.length === 0) {
          const { data: services } = await ctx.supabase
            .from('services')
            .select('id, name, price, deposit_amount')
            .eq('business_id', ctx.business.id)
            .eq('is_active', true)
            .neq('service_type', 'giving');
          listings = services || [];
        }

        if (listings.length === 1) {
          ctx.session.session_data.property_id = listings[0].id;
          ctx.session.session_data.service_name = listings[0].name;
          ctx.session.session_data.nightly_rate = listings[0].price;
          ctx.session.session_data.service_deposit = listings[0].deposit_amount || 0;
          ctx.session.session_data.skip_apartment = true;
          return true;
        }
        return false;
      },
    },

    // ── Step 2: Select Check-in Date ──
    {
      id: 'select_checkin',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const messages: PromptMessage[] = [];

        // Send property photos if not already sent
        if (!ctx.session.session_data._photos_sent) {
          const propertyId = ctx.session.session_data.property_id as string | undefined;
          if (propertyId) {
            const { data: prop } = await ctx.supabase
              .from('properties')
              .select('photos, name, description, bedrooms, bathrooms, max_guests, amenities')
              .eq('id', propertyId)
              .maybeSingle();

            if (prop) {
              const photos = (prop.photos as string[]) || [];
              for (const url of photos.slice(0, 3)) {
                messages.push({ type: 'image' as const, imageUrl: url, caption: undefined });
              }

              // Send property details summary
              const details: string[] = [`🏠 *${prop.name}*`];
              if (prop.description) details.push(prop.description);
              const specs: string[] = [];
              if (prop.bedrooms > 0) specs.push(`${prop.bedrooms} bed`);
              if (prop.bathrooms > 0) specs.push(`${prop.bathrooms} bath`);
              if (prop.max_guests > 0) specs.push(`up to ${prop.max_guests} guests`);
              if (specs.length > 0) details.push(specs.join(' · '));
              const amenities = (prop.amenities as string[]) || [];
              if (amenities.length > 0) details.push(`✨ ${amenities.slice(0, 6).join(', ')}`);
              messages.push({ type: 'text', text: details.join('\n') });
            }
          }
          ctx.session.session_data._photos_sent = true;
        }

        const cc = (ctx.business?.country_code || 'NG') as CountryCode;

        // Load blocked dates AND existing reservations for this property
        const propertyId = ctx.session.session_data.property_id as string | undefined;
        let blockedRanges: Array<{ from: string; to: string }> = [];
        if (propertyId) {
          const todayStr = new Date().toISOString().split('T')[0];
          const [{ data: blocked }, { data: booked }] = await Promise.all([
            ctx.supabase.from('property_blocked_dates')
              .select('date_from, date_to')
              .eq('property_id', propertyId)
              .gte('date_to', todayStr),
            // Also block dates with existing confirmed/pending reservations
            ctx.supabase.from('reservations')
              .select('check_in, check_out')
              .eq('business_id', ctx.business!.id)
              .or(`property_id.eq.${sanitizeFilterValue(propertyId)},service_id.eq.${sanitizeFilterValue(propertyId)}`)
              .in('status', ['pending', 'confirmed', 'checked_in'])
              .gte('check_out', todayStr)
              .limit(100),
          ]);
          blockedRanges = [
            ...(blocked || []).map(b => ({ from: b.date_from, to: b.date_to })),
            ...(booked || []).map(r => ({ from: r.check_in, to: r.check_out })),
          ];
        }

        function isBlocked(dateStr: string): boolean {
          return blockedRanges.some(r => dateStr >= r.from && dateStr <= r.to);
        }

        const dates: Array<{ title: string; postbackText: string }> = [];
        for (let i = 1; i <= 60 && dates.length < 10; i++) {
          const d = new Date();
          d.setDate(d.getDate() + i);
          const dateStr = d.toISOString().split('T')[0];
          if (isBlocked(dateStr)) continue;
          const label = d.toLocaleDateString(getLocale(cc), { weekday: 'short', day: 'numeric', month: 'short' });
          dates.push({ title: label, postbackText: dateStr });
        }
        messages.push({
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'reservation.checkin_title'),
          body: '📅 When would you like to check in?',
          buttonLabel: 'Choose Date',
          items: dates,
        });
        return messages;
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        let dateStr = input;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) {
          // Natural language date parsing
          const lower = input.toLowerCase().trim();
          const now = new Date();
          let nlDateStr: string | null = null;

          if (/\b(today|2day|todey)\b/.test(lower)) {
            nlDateStr = now.toISOString().split('T')[0];
          } else if (/\b(tomorrow|2moro|2morrow|tmrw|tmr|2mr|2mrw)\b/.test(lower)) {
            const d = new Date(now); d.setDate(d.getDate() + 1);
            nlDateStr = d.toISOString().split('T')[0];
          } else if (/\bnext\s*week\b/.test(lower)) {
            const d = new Date(now); d.setDate(d.getDate() + 7);
            nlDateStr = d.toISOString().split('T')[0];
          } else if (/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)\b/i.test(lower)) {
            const dayMap: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
            const dayMatch = lower.match(/\b(sun|mon|tue|wed|thu|fri|sat)\w*/i);
            if (dayMatch) {
              const target = dayMap[dayMatch[1].slice(0, 3).toLowerCase()];
              if (target !== undefined) {
                const d = new Date(now);
                const diff = (target - d.getDay() + 7) % 7 || 7;
                d.setDate(d.getDate() + diff);
                nlDateStr = d.toISOString().split('T')[0];
              }
            }
          }

          if (nlDateStr) {
            dateStr = nlDateStr;
          } else {
            const parsed = new Date(input);
            if (isNaN(parsed.getTime())) {
              return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'reservation.date_hint') };
            }
            dateStr = parsed.toISOString().split('T')[0];
          }
        }

        const selected = new Date(dateStr + 'T00:00');
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        tomorrow.setHours(0, 0, 0, 0);

        if (selected < tomorrow) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'reservation.future_date') };

        const maxDate = new Date();
        maxDate.setDate(maxDate.getDate() + 90);
        if (selected > maxDate) return { valid: false, errorMessage: 'Bookings can only be made up to 90 days in advance.' };

        // Check blocked dates
        const propId = ctx.session.session_data.property_id as string | undefined;
        if (propId) {
          const { data: blocked } = await ctx.supabase
            .from('property_blocked_dates')
            .select('id')
            .eq('property_id', propId)
            .lte('date_from', dateStr)
            .gte('date_to', dateStr)
            .limit(1);
          if (blocked && blocked.length > 0) {
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'reservation.date_unavailable') };
          }
        }

        return { valid: true, data: { check_in: dateStr } };
      },
      async next() { return 'select_checkout'; },
    },

    // ── Step 3: Select Check-out Date ──
    {
      id: 'select_checkout',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const checkInStr = ctx.session.session_data.check_in as string;
        const checkInDate = new Date(checkInStr + 'T00:00');

        // Load blocked dates AND existing reservations (same pattern as check-in step)
        const propertyId = ctx.session.session_data.property_id as string | undefined;
        let blockedRanges: Array<{ from: string; to: string }> = [];
        if (propertyId) {
          const [{ data: blocked }, { data: booked }] = await Promise.all([
            ctx.supabase.from('property_blocked_dates')
              .select('date_from, date_to')
              .eq('property_id', propertyId)
              .gte('date_to', checkInStr),
            ctx.supabase.from('reservations')
              .select('check_in, check_out')
              .eq('business_id', ctx.business!.id)
              .or(`property_id.eq.${sanitizeFilterValue(propertyId)},service_id.eq.${sanitizeFilterValue(propertyId)}`)
              .in('status', ['pending', 'confirmed', 'checked_in'])
              .gte('check_out', checkInStr)
              .limit(100),
          ]);
          blockedRanges = [
            ...(blocked || []).map(b => ({ from: b.date_from, to: b.date_to })),
            ...(booked || []).map(r => ({ from: r.check_in, to: r.check_out })),
          ];
        }

        function isBlocked(dateStr: string): boolean {
          return blockedRanges.some(r => dateStr >= r.from && dateStr <= r.to);
        }

        const dates: Array<{ title: string; description: string; postbackText: string }> = [];
        for (let i = 1; i <= 60 && dates.length < 10; i++) {
          const d = new Date(checkInDate);
          d.setDate(d.getDate() + i);
          const dateStr = d.toISOString().split('T')[0];
          if (isBlocked(dateStr)) continue;
          const label = d.toLocaleDateString(getLocale(cc), { weekday: 'short', day: 'numeric', month: 'short' });
          dates.push({
            title: label,
            description: `${i} night${i > 1 ? 's' : ''}`,
            postbackText: dateStr,
          });
        }
        return [{
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'reservation.checkout_title'),
          body: '📅 When would you like to check out?',
          buttonLabel: 'Choose Date',
          items: dates,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        let dateStr = input;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) {
          // Natural language date parsing
          const lower = input.toLowerCase().trim();
          const now = new Date();
          let nlDateStr: string | null = null;

          if (/\b(today|2day|todey)\b/.test(lower)) {
            nlDateStr = now.toISOString().split('T')[0];
          } else if (/\b(tomorrow|2moro|2morrow|tmrw|tmr|2mr|2mrw)\b/.test(lower)) {
            const d = new Date(now); d.setDate(d.getDate() + 1);
            nlDateStr = d.toISOString().split('T')[0];
          } else if (/\bnext\s*week\b/.test(lower)) {
            const d = new Date(now); d.setDate(d.getDate() + 7);
            nlDateStr = d.toISOString().split('T')[0];
          } else if (/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)\b/i.test(lower)) {
            const dayMap: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
            const dayMatch = lower.match(/\b(sun|mon|tue|wed|thu|fri|sat)\w*/i);
            if (dayMatch) {
              const target = dayMap[dayMatch[1].slice(0, 3).toLowerCase()];
              if (target !== undefined) {
                const d = new Date(now);
                const diff = (target - d.getDay() + 7) % 7 || 7;
                d.setDate(d.getDate() + diff);
                nlDateStr = d.toISOString().split('T')[0];
              }
            }
          }

          if (nlDateStr) {
            dateStr = nlDateStr;
          } else {
            const parsed = new Date(input);
            if (isNaN(parsed.getTime())) {
              return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'reservation.date_hint') };
            }
            dateStr = parsed.toISOString().split('T')[0];
          }
        }

        const checkInStr = ctx.session.session_data.check_in as string;
        const checkIn = new Date(checkInStr + 'T00:00');
        const checkOut = new Date(dateStr + 'T00:00');

        if (checkOut <= checkIn) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'reservation.checkout_after') };
        }

        const nights = Math.round((checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60 * 24));
        return { valid: true, data: { check_out: dateStr, nights } };
      },
      async next() { return 'select_guests'; },
    },

    // ── Step 4: Select Guests ──
    {
      id: 'select_guests',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [
          {
            type: 'buttons',
            body: '🔢 How many guests?',
            buttons: [
              { id: '1', title: getFlowCopy(ctx.copyLang, 'reservation.one_guest') },
              { id: '2', title: getFlowCopy(ctx.copyLang, 'reservation.two_guests') },
              { id: '4', title: getFlowCopy(ctx.copyLang, 'reservation.four_guests') },
            ],
          },
          { type: 'text', text: 'Or type a number (1-10).' },
        ];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const maxQty = getMaxQuantity(ctx.business?.category || 'shortlet');
        const size = parseInt(input, 10);
        if (isNaN(size) || size < 1 || size > maxQty) {
          return { valid: false, errorMessage: `Please enter a number between 1 and ${maxQty}.` };
        }
        return { valid: true, data: { guests: size } };
      },
      async next() { return 'special_requests'; },
    },

    // ── Step 5: Special Requests ──
    {
      id: 'special_requests',
      async prompt(): Promise<PromptMessage[]> {
        return [
          {
            type: 'buttons',
            body: 'Any special requests?',
            buttons: [
              { id: 'req_none', title: "No, I'm good" },
              { id: 'req_airport', title: 'Airport pickup' },
              { id: 'req_early', title: 'Early check-in' },
            ],
          },
          { type: 'text', text: 'Or type your own request:' },
        ];
      },
      async validate(input: string): Promise<ValidationResult> {
        if (input === 'req_airport') {
          return { valid: true, data: { _request_type: 'airport' } };
        }
        if (input === 'req_early') {
          return { valid: true, data: { special_requests: 'Early check-in requested' } };
        }
        if (input === 'req_none') {
          return { valid: true, data: { special_requests: '' } };
        }
        // Free text request
        return { valid: true, data: { special_requests: input.trim() } };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._request_type === 'airport') return 'airport_pickup_time';
        return 'reservation_confirmation';
      },
    },

    // ── Step 5a: Airport Pickup — Arrival Time ──
    {
      id: 'airport_pickup_time',
      async prompt(): Promise<PromptMessage[]> {
        return [{ type: 'text', text: '✈️ *Airport Pickup*\n\nWhat time does your flight arrive?\n\ne.g. *2:30 PM* or *14:30*' }];
      },
      async validate(input: string): Promise<ValidationResult> {
        const text = input.trim();
        if (text.length < 3) return { valid: false, errorMessage: 'Please enter your arrival time, e.g. 2:30 PM' };
        return { valid: true, data: { _airport_arrival_time: text } };
      },
      async next() { return 'airport_pickup_passengers'; },
    },

    // ── Step 5b: Airport Pickup — Passengers ──
    {
      id: 'airport_pickup_passengers',
      async prompt(): Promise<PromptMessage[]> {
        return [{
          type: 'buttons',
          body: '🔢 How many passengers need pickup?',
          buttons: [
            { id: '1', title: '1 passenger' },
            { id: '2', title: '2 passengers' },
            { id: '3', title: '3+ passengers' },
          ],
        }];
      },
      async validate(input: string): Promise<ValidationResult> {
        const num = parseInt(input, 10);
        if (num && num > 0) return { valid: true, data: { _airport_passengers: num } };
        return { valid: false, errorMessage: 'Please select or type the number of passengers.' };
      },
      async next() { return 'airport_pickup_flight'; },
    },

    // ── Step 5c: Airport Pickup — Flight Number (optional) ──
    {
      id: 'airport_pickup_flight',
      async prompt(): Promise<PromptMessage[]> {
        return [{
          type: 'buttons',
          body: 'Do you have a flight number? (helps us track your arrival)',
          buttons: [
            { id: 'flight_skip', title: 'Skip' },
          ],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const d = ctx.session.session_data;
        const arrivalTime = d._airport_arrival_time as string;
        const passengers = d._airport_passengers as number;

        let flightNumber = '';
        if (input !== 'flight_skip' && input.toLowerCase() !== 'skip') {
          flightNumber = input.trim().toUpperCase();
        }

        // Build structured special request
        const lines = [
          '✈️ AIRPORT PICKUP',
          `Arrival: ${arrivalTime}`,
          `Passengers: ${passengers}`,
        ];
        if (flightNumber) lines.push(`Flight: ${flightNumber}`);

        return { valid: true, data: { special_requests: lines.join('\n'), _airport_flight: flightNumber || null } };
      },
      async next() { return 'reservation_confirmation'; },
    },

    // ── Step 6: Confirmation (consolidated: summary + T&C in one message) ──
    {
      id: 'reservation_confirmation',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const nights = d.nights as number;
        const nightlyRate = d.nightly_rate as number;
        const totalAmount = nights * nightlyRate;
        const depositAmount = (d.service_deposit as number) || 0;
        const payableAmount = depositAmount > 0 ? depositAmount : totalAmount;

        const checkInLabel = new Date((d.check_in as string) + 'T00:00').toLocaleDateString(getLocale(cc), {
          weekday: 'short', day: 'numeric', month: 'short',
        });
        const checkOutLabel = new Date((d.check_out as string) + 'T00:00').toLocaleDateString(getLocale(cc), {
          weekday: 'short', day: 'numeric', month: 'short',
        });

        const summary = getReservationConfirmationMessage({
          businessName: ctx.business?.name || 'Business',
          apartmentName: (d.service_name as string) || 'Apartment',
          checkInLabel,
          checkOutLabel,
          nights,
          nightlyRate,
          guests: (d.guests as number) || 1,
          totalAmount,
          depositAmount,
          referenceCode: '(pending)',
          countryCode: cc,
          subscriptionTier: ctx.business?.subscription_tier,
          isWhitelabel: ctx.business?.is_whitelabel,
        });

        // #268: Add T&C if required
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const requireTerms = payableAmount > 0 && meta.require_terms_before_payment !== false;
        const termsUrl = getBusinessTermsUrl(ctx.business);
        const termsLine = requireTerms ? `\n\n📎 Terms: ${termsUrl}` : '';

        // #268: Consolidated into 1 buttons message (no sendText side-effect)
        return [{
          type: 'buttons',
          body: summary + termsLine,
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
          return { valid: true, data: { _action: 'confirm', _terms_accepted: true } };
        }
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.confirm_hint') };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._action === 'cancel') {
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('❌ Reservation cancelled.\n👉 Send *Hi* to start over.') });
          return null;
        }
        return 'collect_name';
      },
    },

    // ── Step 7: Collect Name ──
    {
      id: 'collect_name',
      async prompt(): Promise<PromptMessage[]> {
        return [{ type: 'text', text: 'To complete your reservation, I need your name.\n\nPlease type your *full name*:' }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const parts = input.trim().split(/\s+/);
        if (!parts[0] || parts[0].length < 2) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.invalid_name') };
        }
        return {
          valid: true,
          data: { first_name: parts[0], last_name: parts.slice(1).join(' ') || '' },
        };
      },
      async next() { return 'collect_email'; },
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

    // ── Step 8: Collect Email ──
    {
      id: 'collect_email',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'booking.collect_email'),
          buttons: [{ id: 'skip_email', title: getFlowCopy(ctx.copyLang, 'booking.skip') }],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const email = input.trim().toLowerCase();
        if (email === 'skip' || email === 'skip_email') {
          // Drop an email carried from another business's session (reuse refused it).
          return { valid: true, data: { email: null, customer_email: null } };
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || isReservedEmailDomain(email)) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.invalid_email') };
        }
        const businessId = ctx.business?.id || ctx.session.business_id;
        if (businessId && (!ctx.business?.id || !ctx.session.business_id || ctx.business.id === ctx.session.business_id)) {
          const d = ctx.session.session_data;
          await persistStoreCustomerEmail(ctx.supabase, businessId, ctx.from, email,
            `${d.first_name || ''} ${d.last_name || ''}`.trim() || null);
        }
        return { valid: true, data: { email } };
      },
      async next() { return 'create_reservation'; },
      async skipIf(ctx: FlowContext) {
        return reuseStoreCustomerEmail(ctx);
      },
    },

    // ── Step 9: Create Reservation ──
    {
      id: 'create_reservation',
      nextAfterPrompt(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (d.payment_reference || d.bank_transfer_reference) return 'reservation_payment';
        return undefined;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        // #393: Suppress re-prompt while awaiting saved-card PIN entry
        if (d._awaiting_card_pin) return [];
        // #922: dates were cleared by a "not available" answer — offer the same choice again.
        if (!d.reservation_id && (!d.check_in || !d.check_out)) return datesTakenPrompt(d);
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;

        // Ensure user exists
        let userId = ctx.session.user_id;
        if (!userId) {
          userId = await createWhatsAppUser(
            ctx.supabase,
            ctx.from,
            (d.first_name as string) || '',
            (d.last_name as string) || '',
            (d.email as string) || undefined,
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
          return [{ type: 'text', text: "⚠️ We couldn't create your account.\n👉 Send *Hi* to start over." }];
        }

        const nights = d.nights as number;
        const nightlyRate = d.nightly_rate as number;
        const totalAmount = nights * nightlyRate;
        const depositAmount = (d.service_deposit as number) || 0;
        const payableAmount = depositAmount > 0 ? depositAmount : totalAmount;

        // Check availability FIRST — before T&C, so user doesn't accept terms for unavailable dates
        const propertyId = (d.property_id as string) || null;
        // #922: true once this pass has seen the nights free, so the pre-insert check below is not repeated.
        let nightsCheckedThisPass = false;
        if (propertyId && !d._availability_checked) {
          const availability = await findStayConflict(ctx, propertyId, d.check_in as string, d.check_out as string);
          if (availability === 'taken') return datesTakenPrompt(d);
          nightsCheckedThisPass = availability === 'free';
          d._availability_checked = true;
        }

        // ── T&C cancel check (before gate) ──
        if (d._terms_cancelled) {
          return [{ type: 'text', text: '👍 No problem! Your reservation has been cancelled. Send *Hi* to start over.' }];
        }

        // ── T&C gate ──
        if (!d._terms_accepted && payableAmount > 0 && ctx.business?.metadata?.require_terms_before_payment !== false) {
          await ctx.supabase.from('bot_sessions')
            .update({ session_data: d })
            .eq('id', ctx.session.id);
          { const meta = (ctx.business?.metadata || {}) as Record<string, unknown>; return getTermsPrompt(ctx.business?.name || 'Business', meta.terms_text as string | undefined, ctx.business?.slug, meta.terms_url as string | undefined); }
        }

        const insertPayload: Record<string, unknown> = {
          business_id: ctx.business!.id,
          user_id: userId,
          property_id: propertyId,
          check_in: d.check_in as string,
          check_out: d.check_out as string,
          guests: (d.guests as number) || 1,
          nightly_rate: nightlyRate,
          total_amount: totalAmount,
          deposit_amount: depositAmount,
          deposit_status: payableAmount > 0 ? 'pending' : 'none',
          status: payableAmount > 0 ? 'pending' : 'confirmed',
          special_requests: (d.special_requests as string) || null,
          guest_name: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
          guest_phone: ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`,
          guest_email: (d.email as string) || null,
          channel: 'whatsapp',
          bot_session_id: ctx.session.id,
        };

        // If reservation already exists (e.g. retry_payment), skip INSERT and reuse existing
        const isNewReservation = !(d.reservation_id && d.reference_code);
        let reservation: { id: string; reference_code: string };
        if (!isNewReservation) {
          reservation = { id: d.reservation_id as string, reference_code: d.reference_code as string };
        } else {
        // CAP-001 Point C: Verify CURRENT capability before CREATE_NEW reservation
        if (ctx.business) {
          const { requireCurrentCapability } = await import('./shared/capability-guard');
          const capGuard = await requireCurrentCapability(ctx.supabase, {
            session: { id: ctx.session.id, version: ctx.session.version, session_data: ctx.session.session_data },
            businessId: ctx.business.id,
            capability: 'reservation',
            action: 'create_new',
          });
          if (!capGuard.allowed) { if (capGuard.recoveryStatus === 'stale') return [];
            return [{ type: 'text' as const, text: await ctx.t(capGuard.customerMessage) }];
          }
        }

        // #922: check the nights again right before creating the stay. The check
        // above is skipped when this step re-runs after the terms prompt, and
        // someone else may have booked (or the merchant blocked) the nights since.
        if (propertyId && !nightsCheckedThisPass) {
          const availability = await findStayConflict(ctx, propertyId, d.check_in as string, d.check_out as string);
          if (availability === 'taken') return datesTakenPrompt(d);
          if (availability === 'error') {
            logger.withContext({ op: 'reservation.availability' }).error('[RESERVATION] Pre-insert availability check failed');
            return [{ type: 'text', text: '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.' }];
          }
        }

        const { data: resData, error: insertError } = await ctx.supabase
          .from('reservations')
          .insert(insertPayload)
          .select('id, reference_code')
          .single();

        if (insertError || !resData) {
          // Check if this is a duplicate from the same session (UNIQUE constraint on bot_session_id)
          const { data: existing } = await ctx.supabase
            .from('reservations')
            .select('id, reference_code')
            .eq('bot_session_id', ctx.session.id)
            .in('status', ['pending', 'confirmed'])
            .single();
          if (existing) {
            reservation = existing;
          } else if (
            insertError?.code === '23P01'
            // A claim that loses a simultaneous race can also be aborted as a deadlock;
            // it means "taken" only if the nights are now held by someone else.
            || (insertError?.code === '40P01'
              && propertyId !== null
              && await findStayConflict(ctx, propertyId, d.check_in as string, d.check_out as string) === 'taken')
          ) {
            // M522 exclusion constraint: another stay took these nights first.
            return datesTakenPrompt(d);
          } else {
            logger.withContext({ op: 'reservation.create', ...safeLogErrorContext(insertError) }).error('[RESERVATION] Failed to create reservation');
            return [{ type: 'text', text: '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.' }];
          }
        } else {
          reservation = resData;
        }

        d.reservation_id = reservation.id;
        d.reference_code = reservation.reference_code;
        } // end isNewReservation

        d.total_amount = totalAmount;
        d.payable_amount = payableAmount;

        // Upsert customer profile
        await ctx.supabase.rpc('upsert_customer_profile', {
          p_business_id: ctx.business!.id,
          p_phone: ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`,
          p_name: insertPayload.guest_name as string || null,
          p_booking_amount: payableAmount > 0 ? 0 : payableAmount, // Defer monetary spend to Stage 2 for paid reservations
          p_is_booking: true,
        });

        await ctx.supabase
          .from('bot_sessions')
          .update({ session_data: d })
          .eq('id', ctx.session.id);

        const checkInLabel = new Date((d.check_in as string) + 'T00:00').toLocaleDateString(getLocale(cc), {
          weekday: 'short', day: 'numeric', month: 'short',
        });
        const checkOutLabel = new Date((d.check_out as string) + 'T00:00').toLocaleDateString(getLocale(cc), {
          weekday: 'short', day: 'numeric', month: 'short',
        });

        if (payableAmount > 0) {
          // #268: Saved-card offer — check BEFORE payment link
          const savedCardOffer = await buildSavedCardOffer(ctx, payableAmount, { transactionCategory: 'reservation' });
          if (savedCardOffer) {
            d._saved_method_id = savedCardOffer.display.id;
            d._pending_deposit = payableAmount;
            await ctx.supabase.from('bot_sessions')
              .update({ session_data: d })
              .eq('id', ctx.session.id);
            return [savedCardOffer.prompt];
          }

          const paymentResult = await initializePayment(ctx.supabase, {
            reservationId: reservation.id,
            userId,
            amount: payableAmount,
            referenceCode: reservation.reference_code,
            businessName: ctx.business?.name || 'Business',
            phone: ctx.from,
            userEmail: (d.email as string) || undefined,
            countryCode: cc,
            gatewayOverride: ctx.business?.payment_gateway || null,
            businessId: ctx.business?.id,
            inboundChannelId: ctx.session.session_data._inbound_channel_id as string | undefined,
            confirmationOrigin: 'whatsapp' as const,
            transactionCategory: 'reservation',
          });

          // Check if business qualifies for direct bank transfer
          const { qualifies: _btQualifies, bankAccount, platformSettings: ps } = await checkBankTransferEligibility(ctx.supabase, {
            businessId: ctx.business!.id,
            countryCode: cc,
            subscriptionTier: ctx.business?.subscription_tier || 'free',
            amount: payableAmount,
          });

          if (paymentResult) {
            d.payment_reference = paymentResult.reference;

            if (bankAccount) {
              // Dual-option: online + bank transfer
              const transferRef = await createPendingTransfer(ctx.supabase, {
                businessId: ctx.business!.id,
                entityId: { reservation_id: reservation.id },
                customerPhone: ctx.from,
                customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
                amount: payableAmount,
                countryCode: cc,
                transferExpiryHours: ps.transfer_expiry_hours,
              });
              if (!transferRef) return [{ type: 'text' as const, text: await ctx.t('⚠️ Unable to create bank transfer.\n👉 Please try again or use the online payment link.') }];
              d.bank_transfer_reference = transferRef;
              d.bank_transfer_offered = true;
              d.bank_transfer_amount = payableAmount;

              await ctx.supabase
                .from('bot_sessions')
                .update({ session_data: d })
                .eq('id', ctx.session.id);

              const summary = getReservationConfirmationMessage({
                businessName: ctx.business?.name || 'Business',
                apartmentName: (d.service_name as string) || 'Apartment',
                checkInLabel,
                checkOutLabel,
                nights,
                nightlyRate,
                guests: (d.guests as number) || 1,
                totalAmount,
                depositAmount,
                referenceCode: reservation.reference_code,
                countryCode: cc,
                subscriptionTier: ctx.business?.subscription_tier,
                isWhitelabel: ctx.business?.is_whitelabel,
              });

              // #268: Consolidated dual-option into 1 message
              return [{
                type: 'buttons',
                body: [
                  summary,
                  '',
                  // F15: with the fees (none today) the sale line reads "Price", and the fees and total
                  // to pay sit under the online option only: a bank transfer never carries them.
                  customerFeePriceInstead(`💳 *${depositAmount > 0 ? 'Deposit' : 'Payment'}: ${formatCurrency(payableAmount, cc)}*`, ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc)),
                  '',
                  `*Option 1 — Pay Online* 👇`,
                  ...customerFeeOnlineLines(ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc)),
                  paymentResult.url,
                  '',
                  `*Option 2 — Bank Transfer* 🏦`,
                  formatBankTransferBlock(bankAccount, formatCurrency(payableAmount, cc), transferRef),
                ].join('\n'),
                buttons: [
                  { id: d.payment_reference ? `i_paid_ref:${d.payment_reference}` : 'i_paid_online', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid_online') },
                  { id: 'sent_transfer', title: getFlowCopy(ctx.copyLang, 'payment.ive_sent_transfer') },
                  { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
                ],
              }];
            }

            // Standard online-only flow
            await ctx.supabase
              .from('bot_sessions')
              .update({ session_data: d })
              .eq('id', ctx.session.id);

            const summary = getReservationConfirmationMessage({
              businessName: ctx.business?.name || 'Business',
              apartmentName: (d.service_name as string) || 'Apartment',
              checkInLabel,
              checkOutLabel,
              nights,
              nightlyRate,
              guests: (d.guests as number) || 1,
              totalAmount,
              depositAmount,
              referenceCode: reservation.reference_code,
              countryCode: cc,
              subscriptionTier: ctx.business?.subscription_tier,
              isWhitelabel: ctx.business?.is_whitelabel,
            });

            // #268: Consolidated into 1 message
            return [{
              type: 'buttons',
              body: [
                summary,
                '',
                // F15: with the fees, the price, fees and total to pay replace the sale line (none today).
                ...customerFeeLinesInstead(`💳 *${depositAmount > 0 ? 'Deposit' : 'Payment'}: ${formatCurrency(payableAmount, cc)}*`, ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc)),
                '',
                `Pay here 👇`,
                paymentResult.url,
                '',
                `⚠️ Confirmation arrives automatically after payment.`,
              ].join('\n'),
              buttons: [
                { id: d.payment_reference ? `i_paid_ref:${d.payment_reference}` : 'i_paid', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid') },
                { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
              ],
            }];
          }

          // Payment gateway failed — but bank transfer may still be available
          if (bankAccount) {
            const transferRef = await createPendingTransfer(ctx.supabase, {
              businessId: ctx.business!.id,
              entityId: { reservation_id: reservation.id },
              customerPhone: ctx.from,
              customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
              amount: payableAmount,
              countryCode: cc,
              transferExpiryHours: ps.transfer_expiry_hours,
            });
            if (!transferRef) return [{ type: 'text' as const, text: await ctx.t('⚠️ Unable to create bank transfer.\n👉 Please try again or use the online payment link.') }];
            d.bank_transfer_reference = transferRef;
            d.bank_transfer_offered = true;
            d.bank_transfer_amount = payableAmount;

            await ctx.supabase
              .from('bot_sessions')
              .update({ session_data: d })
              .eq('id', ctx.session.id);

            const summary = getReservationConfirmationMessage({
              businessName: ctx.business?.name || 'Business',
              apartmentName: (d.service_name as string) || 'Apartment',
              checkInLabel,
              checkOutLabel,
              nights,
              nightlyRate,
              guests: (d.guests as number) || 1,
              totalAmount,
              depositAmount,
              referenceCode: reservation.reference_code,
              countryCode: cc,
              subscriptionTier: ctx.business?.subscription_tier,
              isWhitelabel: ctx.business?.is_whitelabel,
            });

            return [
              {
                type: 'text',
                text: [
                  summary,
                  '',
                  `🏦 *Bank Transfer Payment*`,
                  '',
                  `💰 ${formatCurrency(payableAmount, cc)}`,
                  `🔑 Ref: *${reservation.reference_code}*`,
                  '',
                  `Transfer to:`,
                  formatBankTransferBlock(bankAccount, formatCurrency(payableAmount, cc), transferRef),
                ].join('\n'),
              },
              {
                type: 'buttons',
                body: 'Tap below after transferring:',
                buttons: [...BANK_ONLY_BUTTONS],
              },
            ];
          }

          // Payment initialization failed — show error
          return [
            {
              type: 'text',
              text: `⚠️ Something went wrong setting up your payment.\n👉 Send *Hi* to start over.`,
            },
          ];
        }

        // Create notification + notify owner via email/WhatsApp
        if (ctx.business) {
          await createNotification(ctx.supabase, {
            businessId: ctx.business.id,
            bookingId: reservation.id,
            type: 'booking_confirmation',
            channel: 'whatsapp',
            body: `Reservation at ${ctx.business.name}: ${d.service_name} from ${checkInLabel} to ${checkOutLabel} (${nights} nights). Ref: ${reservation.reference_code}`,
          });

          notifyOwnerNewBooking({
            supabase: ctx.supabase,
            sender: ctx.sender,
            businessId: ctx.business.id,
            businessName: ctx.business.name,
            countryCode: cc,
            referenceCode: reservation.reference_code,
            customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
            date: checkInLabel,
            time: `→ ${checkOutLabel}`,
            quantity: (d.guests as number) || 1,
            quantityLabel: 'guest(s)',
            amount: payableAmount > 0 ? payableAmount : undefined,
          }).catch(err => logger.withContext({ op: 'reservation.free-notify', ...safeLogErrorContext(err) }).error('[RESERVATION] Notify error'));

          await handlePostCompletion({
            supabase: ctx.supabase,
            businessId: ctx.business.id,
            customerPhone: ctx.from,
            customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim() || null,
            serviceType: 'booking',
            referenceId: reservation.id,
            sender: ctx.sender,
          }).catch(err => logger.withContext({ op: 'reservation.free-post-completion', ...safeLogErrorContext(err) }).error('[RESERVATION] Post-completion error'));
        }

        const resCalLinks = getCalendarLinksText({
          businessName: ctx.business?.name || 'Business',
          businessAddress: undefined,
          serviceName: (d.service_name as string) || 'Reservation',
          referenceCode: reservation.reference_code,
          date: d.check_in as string,
          time: '14:00', // Default check-in time
          durationMinutes: 120,
        });

        return [{
          type: 'text',
          _afterSend: await prepareFreeCompletion(ctx, { completionKey: `reservation:${reservation.id}`, kind: 'reservation' }),
          text: [
            `✅ *Reservation Confirmed!*`,
            '',
            `🏠 ${d.service_name}`,
            `📅 ${checkInLabel} → ${checkOutLabel}`,
            `🌙 ${nights} nights`,
            `👥 ${d.guests} guest${(d.guests as number) > 1 ? 's' : ''}`,
            `🔑 Ref: *${reservation.reference_code}*`,
            '',
            'See you soon!',
            resCalLinks ? resCalLinks : null,
            '',
            ...(getPoweredByFooter(ctx.business?.subscription_tier, ctx.business?.is_whitelabel) ? ['', getFlowCopy(ctx.copyLang, 'greeting.powered_by')] : []),
          ].filter(Boolean).join('\n'),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        // Recovery buttons from unavailable-dates prompt
        if (input === 'recovery_change_dates') {
          return { valid: true, data: { _recovery_action: 'change_dates' } };
        }
        if (input === 'recovery_exit') {
          return { valid: true, data: { _action: 'cancel' } };
        }
        if (input === 'accept_terms') {
          return { valid: true, data: { _terms_accepted: true } };
        }
        if (input === 'cancel_terms') {
          return { valid: true, data: { _terms_cancelled: true } };
        }
        // #922: after "not available" the dates are cleared; only the two buttons move on.
        if (!ctx.session.session_data.reservation_id && (!ctx.session.session_data.check_in || !ctx.session.session_data.check_out)) {
          return { valid: false, errorMessage: 'Please tap *Choose New Dates* or *Cancel*.' };
        }
        // #268: Handle saved-card input
        const d = ctx.session.session_data;
        if (d._saved_method_id || d._awaiting_card_pin) {
          const savedResult = await handleSavedCardInput(input, ctx, {
            amount: d._pending_deposit as number,
            reference: `${d.reference_code as string}-saved`,
            entityId: { reservationId: d.reservation_id as string },
            transactionCategory: 'reservation',
          });
          if (savedResult) return savedResult;
        }
        return { valid: true };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        // Recovery: redirect to check-in date selection with preserved property
        if (d._recovery_action === 'change_dates') {
          delete d._recovery_action;
          return 'select_checkin';
        }
        // Stay on step while awaiting saved-card PIN — do not complete flow
        if (d._awaiting_card_pin) return 'create_reservation';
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
              await ctx.sender.sendText({ to: ctx.from, text: '✅ Card charged! Processing your reservation.\n\nConfirmation arriving shortly.' });
              return 'reservation_payment';
            }
          }
          return null;
        }
        if (d._saved_card_indeterminate || d._saved_card_requires_auth) {
          d.payment_reference = `${d.reference_code as string}-saved`;
          return 'reservation_payment';
        }
        if (d._saved_card_cancelled) {
          // R7: CAS-cancel pending reservation with authoritative race handling
          const cancelResId = d.reservation_id as string;
          if (cancelResId) {
            const { data: cancelResult, error: cancelErr } = await ctx.supabase
              .from('reservations')
              .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
              .eq('id', cancelResId)
              .in('status', ['pending'])
              .select('id');
            if (cancelErr) {
              logger.error('[RESERVATION] Saved-card cancel DB error', cancelErr);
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
              await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('❌ Reservation cancelled.\n👉 Send *Hi* to start over.') });
              return null;
            }
            // Zero rows — re-read authoritative state
            const { data: res, error: readErr } = await ctx.supabase.from('reservations')
              .select('status, deposit_status').eq('id', cancelResId).single();
            if (readErr || !res) {
              logger.error('[RESERVATION] Saved-card cancel re-read failed', readErr);
              return null; // fail closed
            }
            if (res.deposit_status === 'paid' || res.status === 'confirmed') {
              // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
              return null;
            }
            if (res.status === 'cancelled') {
              await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('❌ Reservation cancelled.\n👉 Send *Hi* to start over.') });
              return null;
            }
            // Unexpected state — fail closed
            logger.warn('[RESERVATION] Saved-card cancel: unexpected reservation state', res.status);
            return null;
          }
          // R8: Missing durable entity ID — fail closed, no cancellation claim
          logger.warn('[RESERVATION] Saved-card cancel: no reservation_id — fail closed');
          return null;
        }
        if (d._skip_saved_card && d._saved_method_id) {
          delete d._saved_method_id;
          // Retain _skip_saved_card so buildSavedCardOffer() is bypassed on re-prompt
          return 'create_reservation';
        }
        if (d._terms_accepted || d._terms_cancelled) {
          if (!d._terms_loop_consumed) {
            d._terms_loop_consumed = true;
            return 'create_reservation';
          }
        }
        return null;
      },
    },

    // ── Step 10: Payment Check ──
    {
      id: 'reservation_payment',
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
          body: "Please complete your payment using the link sent above.\n\nYour confirmation will arrive automatically after payment.",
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
            return { valid: false, errorMessage: "If you've already paid, tap *I've Paid*. Otherwise, type *Hi* to start a new reservation." };
          }
          const { verifyAndReconcilePayment } = await import('@/lib/payments/bot-recovery');
          const recovery = await verifyAndReconcilePayment(ctx.supabase, ref);
          if (recovery.outcome === 'not_paid') {
            ctx.session.session_data._payment_retry_blocked = undefined;
            return { valid: true, data: { _retry_payment: true } };
          }
          if (recovery.outcome === 'completed' || recovery.outcome === 'not_deliverable') {
            // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
            return { valid: true, data: { _action: 'already_confirmed' } };
          }
          ctx.session.session_data._payment_retry_blocked = true;
          return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.still_verifying') };
        }

        if ((text === 'cancel' || text === 'go_back')) {
          const reservationId = d.reservation_id as string;
          if (reservationId) {
            // CAS guard: cancel only while reservation is still pending (#173)
            const { data: cancelResult, error: cancelErr } = await ctx.supabase
              .from('reservations')
              .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), cancelled_by: 'guest' })
              .eq('id', reservationId)
              .in('status', ['pending'])
              .select('id');

            if (cancelErr) {
              logger.withContext({ op: 'reservation.cancel', ...safeLogErrorContext(cancelErr) }).error('[RESERVATION] Cancel DB error');
              return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic_retry') };
            }

            if (!cancelResult?.length) {
              const { data: res, error: readErr } = await ctx.supabase.from('reservations')
                .select('status, deposit_status').eq('id', reservationId).single();
              if (readErr || !res) {
                logger.withContext({ op: 'reservation.cancel-reread', ...safeLogErrorContext(readErr) }).error('[RESERVATION] Cancel re-read error');
                return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic_retry') };
              }
              if (res.deposit_status === 'paid' || res.status === 'confirmed') {
                // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
                return { valid: true, data: { _action: 'already_confirmed' } };
              }
              if (res.status === 'cancelled') {
                // Already cancelled — treat as established
              } else {
                logger.warn('[RESERVATION] Cancel: reservation in unexpected non-pending state', res.status);
                return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic_retry') };
              }
            }

            if (d.bank_transfer_reference) {
              await ctx.supabase
                .from('pending_transfers')
                .update({ status: 'cancelled' })
                .eq('reference_code', d.bank_transfer_reference as string);
            }
          }
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(`❌ Reservation cancelled.\n👉 Send *Hi* to start over.`) });
          return { valid: true, data: { _action: 'cancel' } };
        }

        // ── Bank transfer proof: image uploaded ──
        if (ctx.mediaType === 'image' && ctx.mediaUrl && d.bank_transfer_reference) {
          const transferRef = d.bank_transfer_reference as string;
          const expectedAmount = d.bank_transfer_amount as number;
          const rcc = (ctx.business?.country_code || 'NG') as CountryCode;
          const currency = getCurrencyCode(rcc);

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
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⏰ This transfer has expired.\n👉 Please start a new reservation.') });
            return { valid: true, data: { _action: 'transfer_expired' } };
          }

          if (ctx.business) {
            const custName = `${d.first_name || ''} ${d.last_name || ''}`.trim() || 'Customer';
            notifyOwnerNewBooking({
              supabase: ctx.supabase,
              sender: ctx.sender,
              businessId: ctx.business.id,
              businessName: ctx.business.name,
              countryCode: rcc,
              referenceCode: transferRef,
              customerName: custName,
              date: new Date((d.check_in as string) + 'T00:00').toLocaleDateString(getLocale(rcc), { weekday: 'short', day: 'numeric', month: 'short' }),
              time: `→ ${new Date((d.check_out as string) + 'T00:00').toLocaleDateString(getLocale(rcc), { weekday: 'short', day: 'numeric', month: 'short' })}`,
              quantity: (d.guests as number) || 1,
              quantityLabel: 'guest(s)',
              amount: expectedAmount,
            }).catch(err => logger.withContext({ op: 'reservation.transfer-notify', ...safeLogErrorContext(err) }).error('[RESERVATION] Transfer notify error'));

            createNotification(ctx.supabase, {
              businessId: ctx.business.id,
              bookingId: d.reservation_id as string,
              type: 'transfer_proof_received',
              channel: 'whatsapp',
              body: `Transfer proof received from ${custName} for ${formatCurrency(expectedAmount, rcc)} reservation. Ref: ${transferRef}. Confirm in Dashboard → Pending Transfers.`,
            }).catch(err => logger.withContext({ op: 'reservation.transfer-notification', ...safeLogErrorContext(err) }).error('[RESERVATION] Transfer notification error'));
          }

          const ocrHint = ocrMatches ? `\n\n🤖 _Receipt details match your payment reference._` : '';
          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`✅ Payment proof received. *${ctx.business?.name || 'The business'}* will review and confirm your reservation shortly.\n\nRef: *${d.bank_transfer_reference}*${ocrHint}\n\nSend *Hi* to continue.`),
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
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⏰ This transfer has expired.\n👉 Please start a new reservation.') });
            return { valid: true, data: { _action: 'transfer_expired' } };
          }
          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`✅ Transfer reference received. *${ctx.business?.name || 'The business'}* will review and confirm your reservation shortly.\n\nRef: *${d.bank_transfer_reference}*\n\nSend *Hi* to continue.`),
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
          if (!ref) return { valid: false, errorMessage: "We couldn't verify your payment. If you've already paid, please contact the business." };

          // #375: If session has a saved-card payment ID, try payment-ID recovery first
          const scPaymentId2 = ctx.session.session_data._saved_card_payment_id as string | undefined;
          if (scPaymentId2) {
            const { recoverSavedCardPaymentForFlow, mapSavedCardRecoveryToValidation } = await import('@/lib/payments/bot-recovery');
            const scResult = await recoverSavedCardPaymentForFlow(ctx.supabase, scPaymentId2);
            const mapped = mapSavedCardRecoveryToValidation(scResult, d);
            if (mapped) return mapped;
            // not_applicable → fall through to ordinary recovery
          }

          // Converge through canonical Payment Authority — same path as webhooks (#173).
          const { verifyAndReconcilePayment } = await import('@/lib/payments/bot-recovery');
          const recovery = await verifyAndReconcilePayment(ctx.supabase, ref);

          if (recovery.outcome === 'completed' || recovery.outcome === 'not_deliverable') {
            // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
            return { valid: true, data: { _action: 'already_confirmed' } };
          }

          if (recovery.outcome === 'processing' || recovery.outcome === 'retryable') {
            d._payment_retry_blocked = true;
            await ctx.sender.sendText({
              to: ctx.from,
              text: await ctx.t('✅ Payment received! Your reservation is being processed.\n\nYou\'ll get a confirmation shortly. If not, tap *I\'ve Paid* again.'),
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
          return 'create_reservation';
        }
        if (d._action === 'payment_processing') {
          return 'reservation_payment';
        }
        return null;
      },
    },
  ],
};
