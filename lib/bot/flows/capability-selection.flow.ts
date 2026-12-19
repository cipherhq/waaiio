import { titanDvaEntryEnabled } from '@/lib/payments/titan-dva/config';
import { bookingHistoryStatus, bookingHistoryPages, mergeBookingHistory } from '../booking-history-status';
import { AVAILABILITY_COLUMNS, type ProductAvailability } from '@/lib/products/availability';
import { filterAvailableToday } from '@/lib/products/availability-today';
import { FLOW_START_PREFIX, publishedFlowChoices, rememberFlowMenu, resolveFlowMenuSelection, type PublishedFlowChoice } from '../custom-flow/menu';
import { isSharedConversation, DIRECTORY_ACTION } from './shared/navigation';
import type { FlowDefinition, FlowStepConfig, FlowContext, PromptMessage, ValidationResult } from './types';
import { isAdminManagedCapabilityId, type CapabilityId } from '@/lib/capabilities/types';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { truncTitle } from '../utils/truncate';
import { getCapabilityCustomLabels } from '@/lib/capabilities/service';
import { getCapabilityLabel } from '@/lib/capabilities/labels';
import { getCategoryLabels } from '@/lib/categoryConfig';
import { getFlowCopy } from './flow-localization';
import { resolveVerifyMenuCapabilities } from '@/lib/genuine/bot-menu';
import { runWithTranslationOverrides } from '@/lib/bot/translations';
import { CHANGE_LANGUAGE_POSTBACK } from '@/lib/bot/language-offer';
import { updatesOptInRowFor, updatesAccountRowFor, askUpdatesOptIn, UPDATES_ACCOUNT_POSTBACK } from '@/lib/bot/customer-updates-optin';

/** WhatsApp list messages show at most 10 rows (meta-cloud sendList keeps the first 10). */
const MY_ACCOUNT_MAX_ROWS = 10;

export { getCapabilityLabel };

/**
 * Prepare the renderable capability list for the WhatsApp menu.
 *
 * Single authoritative path: starts from effective enabled capabilities,
 * uses the canonical getUserFacingCapabilities() filter, checks required
 * backing data, loads custom labels.
 *
 * Always recomputes from current session_data.capabilities — never trusts
 * a previously cached _filtered_capabilities, because BotService refreshes
 * the effective capability set during active sessions (capability enable/disable,
 * backing-data changes, custom-label changes would all be missed by a stale cache).
 *
 * Writes results to session_data for downstream validation/diagnostics only.
 */
async function prepareCapabilityMenu(ctx: FlowContext): Promise<{
  userFacing: CapabilityId[];
  customLabels: Record<string, string>;
  customFlows: PublishedFlowChoice[];
}> {
  const capabilities = (ctx.session.session_data.capabilities as CapabilityId[]) || [];
  const businessId = ctx.business?.id;

  // skipIf() and prompt() both prepare the menu within one execute(); reuse that
  // execute's lookups instead of repeating every count query. A new message gets a
  // new ctx, so nothing carries over between messages.
  const cacheKey = `${businessId ?? ''}|${capabilities.join(',')}`;
  const cached = menuDataByContext.get(ctx);
  let menuData: Promise<{ userFacing: CapabilityId[]; customLabels: Record<string, string>; customFlows: PublishedFlowChoice[] }>;
  if (cached && cached.key === cacheKey) {
    menuData = cached.data;
  } else {
    menuData = loadCapabilityMenuData(ctx, capabilities, businessId);
    menuDataByContext.set(ctx, { key: cacheKey, data: menuData });
    menuData.catch(() => menuDataByContext.delete(ctx));
  }
  const { userFacing, customLabels, customFlows } = await menuData;

  // Write to session_data for downstream validation/diagnostics (not treated as authoritative cache)
  ctx.session.session_data._filtered_capabilities = userFacing;
  ctx.session.session_data._capability_custom_labels = customLabels;

  return { userFacing, customLabels, customFlows };
}

const menuDataByContext = new WeakMap<FlowContext, {
  key: string;
  data: Promise<{ userFacing: CapabilityId[]; customLabels: Record<string, string>; customFlows: PublishedFlowChoice[] }>;
}>();

async function loadCapabilityMenuData(
  ctx: FlowContext,
  capabilities: CapabilityId[],
  businessId: string | undefined,
): Promise<{ userFacing: CapabilityId[]; customLabels: Record<string, string>; customFlows: PublishedFlowChoice[] }> {
  // Canonical user-facing filter — single source of truth
  let userFacing = await resolveVerifyMenuCapabilities(ctx.supabase, businessId, capabilities);

  // Check backing data — only keep capabilities with actual content
  if (businessId) {
    const checks = await Promise.all(userFacing.map(async (cap): Promise<[CapabilityId, boolean]> => {
      switch (cap) {
        case 'ordering': {
          // M555: ordering shows only when something is on sale today.
          const { data, count } = await ctx.supabase.from('products').select(AVAILABILITY_COLUMNS, { count: 'exact' })
            .eq('business_id', businessId).eq('is_active', true).is('deleted_at', null).limit(500);
          if (Array.isArray(data) && data.length > 0) {
            const onSale = await filterAvailableToday(ctx.supabase, businessId, data as ProductAvailability[], ctx.business?.country_code);
            return [cap, onSale.length > 0];
          }
          return [cap, (count || 0) > 0];
        }
        case 'giving': {
          const { count } = await ctx.supabase.from('services').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true).eq('service_type', 'giving').is('deleted_at', null);
          return [cap, (count || 0) > 0];
        }
        case 'appointment': {
          const { count } = await ctx.supabase.from('appointments').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true);
          return [cap, (count || 0) > 0];
        }
        case 'scheduling': {
          const { count } = await ctx.supabase.from('services').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true).neq('service_type', 'giving').is('deleted_at', null)
            .or('is_class.is.null,is_class.eq.false');
          return [cap, (count || 0) > 0];
        }
        case 'class_booking': {
          const { count } = await ctx.supabase.from('services').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true).eq('is_class', true).is('deleted_at', null);
          return [cap, (count || 0) > 0];
        }
        case 'ticketing': {
          const { count } = await ctx.supabase.from('events').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('status', 'published');
          return [cap, (count || 0) > 0];
        }
        case 'crowdfunding': {
          const { count } = await ctx.supabase.from('campaigns').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('status', 'active');
          return [cap, (count || 0) > 0];
        }
        case 'reservation': {
          const { count } = await ctx.supabase.from('properties').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true);
          return [cap, (count || 0) > 0];
        }
        case 'table_reservation': {
          const { count } = await ctx.supabase.from('seating_resources').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true);
          return [cap, (count || 0) > 0];
        }
        case 'waiver': {
          const { count } = await ctx.supabase.from('waiver_templates').select('id', { count: 'exact', head: true })
            .eq('business_id', businessId).eq('is_active', true);
          return [cap, (count || 0) > 0];
        }
        case 'promo_verification': {
          const { hasActivePromoCampaigns } = await import('@/lib/promotions/entry');
          const hasPromo = await hasActivePromoCampaigns(businessId);
          return [cap, hasPromo];
        }
        case 'waitlist':
          return [cap, false]; // waitlist is never shown as a menu option — triggered automatically when no slots
        default:
          return [cap, true]; // chat, queue, payment — always available
      }
    }));
    userFacing = checks.filter(([, hasData]) => hasData).map(([cap]) => cap);
  }

  // Load custom labels
  const customLabels = businessId
    ? await getCapabilityCustomLabels(ctx.supabase, businessId)
    : {};

  const customFlows = businessId && capabilities.includes('custom_flow')
    ? await publishedFlowChoices(ctx.supabase, businessId) : [];
  return { userFacing, customLabels, customFlows };
}

/** A capability postback id or a bare menu number — a selection, not a request with details. */
export function isMenuSelectionToken(input: string): boolean {
  const trimmed = input.trim();
  return trimmed.startsWith('cap_') || /^\d{1,2}$/.test(trimmed);
}

/** Map capability to the first step of its corresponding flow */
function getFirstStepForCapability(cap: CapabilityId): string {
  switch (cap) {
    case 'appointment': return 'select_appointment';
    case 'scheduling': return 'select_service';
    case 'giving': return 'select_category'; // giving uses the payment flow
    case 'payment': return 'select_category';
    case 'ordering': return 'browse_catalog';
    case 'ticketing': return 'select_event';
    case 'reservation': return 'select_apartment';
    case 'crowdfunding': return 'select_campaign';
    case 'chat': return 'chat_start';
    case 'waitlist': return 'waitlist_join';
    case 'queue': return 'queue_start';
    case 'loyalty': return 'loyalty_menu';
    case 'invoice': return 'invoice_list';
    case 'class_booking': return 'select_service';
    case 'table_reservation': return 'select_table';
    case 'promo_verification': return 'promo_entry'; // Dedicated entry step — prevents select_capability recursion
    default: return 'select_service';
  }
}

const selectCapabilityStep: FlowStepConfig = {
  id: 'select_capability',

  async skipIf(ctx: FlowContext) {
    if (!ctx.business) return false;
    // CAS-004: If semantic mismatch forced the menu, do NOT auto-skip
    if (ctx.session.session_data._force_capability_menu) {
      delete ctx.session.session_data._force_capability_menu;
      // Still prepare capabilities so prompt() has data
      await prepareCapabilityMenu(ctx);
      return false;
    }

    const { userFacing, customFlows } = await prepareCapabilityMenu(ctx);
    const capabilities = ((ctx.session.session_data.capabilities as CapabilityId[]) || []).filter(cap => cap !== 'genuine_check' || userFacing.includes(cap));

    if (userFacing.includes('genuine_check')) return false; // Verify's own prompt owns ask-code entry.
    // Exactly one renderable capability → auto-select and skip the menu
    if (customFlows.length === 0 && userFacing.length === 1 && !await isSharedConversation(ctx.supabase, ctx.session.session_data) && !ctx.session.session_data._customer_history) {
      // A new booking starts here without a menu selection
      const { clearPreBookingQuestionState } = await import('./shared/capability-transition');
      clearPreBookingQuestionState(ctx.session.session_data);
      ctx.session.session_data.active_capability = userFacing[0];
      // Send greeting as standalone text since capability menu is skipped
      const greeting = ctx.session.session_data._greeting as string | undefined;
      if (greeting) {
        await ctx.sender.sendText({ to: ctx.from, text: greeting });
        delete ctx.session.session_data._greeting;
      }
      return true;
    }

    // Zero user-facing capabilities but contextual-only (e.g. promo-only business):
    // Auto-select the sole contextual capability so the flow reaches its entry step.
    // CAS-004 safety: only auto-select when ALL capabilities are contextual and
    // have a known safe entry point (promo_verification → promo_entry).
    if (customFlows.length === 0 && userFacing.length === 0 && capabilities.length > 0 &&
        capabilities.every(c => c === 'promo_verification')) {
      ctx.session.session_data.active_capability = capabilities[0];
      const greeting = ctx.session.session_data._greeting as string | undefined;
      if (greeting) {
        await ctx.sender.sendText({ to: ctx.from, text: greeting });
        delete ctx.session.session_data._greeting;
      }
      return true;
    }

    // Zero renderable capabilities with mixed/unknown types → let prompt() decide
    // between My Account (returning customer) or safe fallback text (new customer).
    // Do NOT fall back to capabilities[0] — that cap may lack backing data.
    return false;
  },

  async prompt(ctx: FlowContext) {
    // Always prepare capabilities authoritatively — never depend on skipIf() cache
    const { userFacing, customLabels, customFlows } = await prepareCapabilityMenu(ctx);
    const category = ctx.business?.category || 'other';

    // A brand offering only Verify and a live Instant Win campaign has two
    // fixed choices (plus optional live chat). Merchant custom labels are
    // used only on the generic mixed menu, never for these fixed actions.
    const caps = (ctx.session.session_data.capabilities as CapabilityId[]) || [];
    if (ctx.business && customFlows.length === 0 && userFacing.includes('genuine_check')
      && userFacing.every(cap => cap === 'genuine_check' || cap === 'chat')) {
      const { hasActivePromoCampaigns } = await import('@/lib/promotions/entry');
      let activePromo: boolean | undefined = false;
      if (caps.includes('promo_verification')) {
        try { activePromo = await hasActivePromoCampaigns(ctx.business.id); } catch { activePromo = undefined; }
      }
      const fixed = (key: string) => runWithTranslationOverrides({ business: new Map(), platform: new Map() }, () => getFlowCopy(ctx.copyLang, key));
      if (activePromo) {
        const buttons = [{ id: 'cap_genuine_check', title: fixed('genuine.button_check') },
          { id: 'cap_promo_verification', title: fixed('genuine.button_promo') }];
        if (userFacing.includes('chat')) buttons.push({ id: 'cap_chat', title: fixed('genuine.button_talk') });
        const message = fixed('genuine.verify_promo_menu');
        const greeting = ctx.session.session_data._greeting as string | undefined;
        delete ctx.session.session_data._greeting;
        delete ctx.session.session_data._cap_menu_page;
        delete ctx.session.session_data._cap_menu_total_pages;
        rememberFlowMenu(ctx.session, ctx.business.id, buttons.map(button => button.id));
        ctx.session.session_data._verify_menu_label = buttons[0].title;
        return [{ type: 'buttons' as const, body: greeting ? `${greeting}\n\n${message}` : message, buttons,
          _localization: { protectedValues: [message, ...buttons.map(button => button.title)], waaiioOwnedItemTitles: true } }];
      }
      if (activePromo === false) {
        // F15b: enter the Verify ask-code state directly. The executor saves
        // this trusted prompt's state through its normal CAS before dispatch.
        const greeting = ctx.session.session_data._greeting as string | undefined;
        delete ctx.session.session_data._greeting;
        delete ctx.session.session_data._cap_menu_page;
        delete ctx.session.session_data._cap_menu_total_pages;
        delete ctx.session.session_data._custom_flow_menu;
        delete ctx.session.session_data._verify_menu_label;
        delete ctx.session.session_data.active_capability;
        ctx.session.session_data._verify = { mode: 'ask_code' };
        const { renderVerifyBotReply } = await import('@/lib/genuine/bot-replies');
        const reply = runWithTranslationOverrides({ business: new Map(), platform: new Map() }, () =>
          renderVerifyBotReply({ kind: 'ask_code', businessName: ctx.business!.name, language: ctx.copyLang,
            subscriptionTier: ctx.business!.subscription_tier, isWhitelabel: ctx.business!.is_whitelabel }));
        if (!reply) return [];
        // Like the ordinary welcome menu, greet and prompt in a single
        // message. A separate credit-limited greeting must not suppress
        // the Verify ask-code reply (Q17).
        const body = greeting ? `${greeting}\n\n${reply.text}` : reply.text;
        if (userFacing.includes('chat')) {
          const buttons = [{ id: 'cap_chat', title: fixed('genuine.button_talk') }];
          rememberFlowMenu(ctx.session, ctx.business.id, buttons.map(button => button.id));
          return [{ type: 'buttons' as const, body, buttons, footer: reply.footer, _verifyAskCode: true as const }];
        }
        return [{ type: 'text' as const, text: body, _verifyAskCode: true as const }];
      }
    }

    // Check if returning customer has past bookings/orders — show "My Account" option
    let hasHistory = false;
    if (ctx.business) {
      const phone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
      const { data: profile } = await ctx.supabase
        .from('profiles')
        .select('id')
        .in('phone', [phone, phone.slice(1)])
        .maybeSingle();
      if (profile?.id) {
        const phoneP = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
        const phoneN = ctx.from.startsWith('+') ? ctx.from.slice(1) : ctx.from;

        // Check if customer has ANY history (bookings, orders, payments, invoices, donations)
        const [
          { count: bookingCount },
          { count: orderCount },
          { count: paymentCount },
          { count: invoiceCount },
          { count: donationCount },
        ] = await Promise.all([
          ctx.supabase.from('bookings').select('id', { count: 'exact', head: true })
            .eq('user_id', profile.id).limit(1),
          ctx.supabase.from('orders').select('id', { count: 'exact', head: true })
            .eq('user_id', profile.id).limit(1),
          ctx.supabase.from('payments').select('id', { count: 'exact', head: true })
            .eq('user_id', profile.id).eq('status', 'success').limit(1),
          ctx.supabase.from('invoices').select('id', { count: 'exact', head: true })
            .or(`customer_phone.eq.${sanitizeFilterValue(phoneP)},customer_phone.eq.${sanitizeFilterValue(phoneN)}`)
            .limit(1),
          ctx.supabase.from('campaign_donations').select('id', { count: 'exact', head: true })
            .or(`donor_phone.eq.${sanitizeFilterValue(phoneP)},donor_phone.eq.${sanitizeFilterValue(phoneN)}`)
            .eq('status', 'success').limit(1),
        ]);
        hasHistory = (bookingCount || 0) > 0 || (orderCount || 0) > 0 || (paymentCount || 0) > 0
          || (invoiceCount || 0) > 0 || (donationCount || 0) > 0;
      }
    }
    // ACC-184: Promo redemption history — independent of profiles row.
    // Uses ctx.from directly (same canonical phone as promo_redemptions.phone_e164).
    if (!hasHistory && ctx.business) {
      try {
        const { hasPromoHistory } = await import('@/lib/promotions/history');
        hasHistory = await hasPromoHistory(ctx.business.id, ctx.from);
      } catch { /* service client unavailable in test — fail open for discoverability */ }
    }

    // Build capability items
    const capItems: Array<{ id: string; title: string; postbackText: string; description?: string }> = userFacing.map(cap => ({
      id: `cap_${cap}`,
      title: cap === 'genuine_check' ? truncTitle(getFlowCopy(ctx.copyLang, 'cap.genuine_check')) : getCapabilityLabel(cap, category, customLabels[cap], ctx.copyLang),
      postbackText: `cap_${cap}`,
    }));

    // Add "My Account" for returning customers — MANAGE_EXISTING functionality
    // Must remain available even when zero CREATE_NEW capabilities exist
    if (hasHistory) {
      capItems.push({ id: 'cap_my_account', title: getFlowCopy(ctx.copyLang, 'account.title'), postbackText: 'cap_my_account' });
    }

    if (await isSharedConversation(ctx.supabase, ctx.session.session_data)) {
      capItems.push({ ...DIRECTORY_ACTION, postbackText: DIRECTORY_ACTION.id });
    }

    // Use greeting as body if available (first-time display), then clear it
    const greeting = ctx.session.session_data._greeting as string | undefined;

    // Owner decision 2026-11-06: on a first-time customer's welcome menu, one
    // row to get offers and updates from this business (and Waaiio). Only when
    // it fits on one page, so the capability menu and its paging are unchanged.
    let optInOffered = false;
    if (greeting && !ctx.session.session_data._customer_history && capItems.length > 0 && capItems.length < 10) {
      const optInRow = await updatesOptInRowFor(ctx.supabase, {
        phone: ctx.from, lang: ctx.copyLang, source: 'welcome', business: ctx.business,
        firstVisitSessionId: ctx.session.id,
      });
      if (optInRow) {
        capItems.push({ id: optInRow.postbackText, ...optInRow });
        optInOffered = true;
      }
    }
    // Append after every existing option, including the unchanged opt-in offer.
    for (const flow of customFlows) capItems.push({ id: `${FLOW_START_PREFIX}${flow.id}`, title: flow.name, postbackText: `${FLOW_START_PREFIX}${flow.id}` });
    // Owner 2026-11-29: businesses that reply in 2+ languages get a last row
    // to change language; bot.service answers it with the language picker.
    if (capItems.length > 0 && (ctx.offeredLanguages?.length || 0) >= 2) {
      capItems.push({ id: CHANGE_LANGUAGE_POSTBACK, title: getFlowCopy(ctx.copyLang, 'lang.change_row'), postbackText: CHANGE_LANGUAGE_POSTBACK });
    }

    delete ctx.session.session_data._custom_flow_menu;
    delete ctx.session.session_data._verify_menu_label;
    const rememberPage = (ids: string[]) => {
      if ((customFlows.length || userFacing.includes('genuine_check')) && ctx.business) rememberFlowMenu(ctx.session, ctx.business.id, ids);
      if (ids.includes('cap_genuine_check')) {
        const label = capItems.find(item => item.id === 'cap_genuine_check')?.title;
        if (label && capItems.filter(item => ids.includes(item.id) && item.title.toLowerCase() === label.toLowerCase()).length === 1) {
          ctx.session.session_data._verify_menu_label = label;
        }
      }
    };
    const bodyText = greeting
      ? `${greeting}\n\n${getFlowCopy(ctx.copyLang, 'menu.what_to_do')}`
      : getFlowCopy(ctx.copyLang, 'menu.what_to_do');
    if (greeting) delete ctx.session.session_data._greeting;

    // Localization metadata for the outbound translation boundary:
    // - waaiioOwnedItemTitles: true — Waaiio UI labels (My Account, default cap labels) translate
    // - protectedValues: merchant custom labels + business name survive byte-for-byte
    const merchantProtected: string[] = customFlows.flatMap(flow => [flow.name, truncTitle(flow.name), truncTitle(flow.name, 24)]);
    for (const cap of userFacing) {
      if (cap === 'genuine_check') {
        const title = capItems.find(item => item.id === 'cap_genuine_check')?.title;
        if (title) merchantProtected.push(title);
      } else if (customLabels[cap]) merchantProtected.push(customLabels[cap]);
    }
    const bizName = ctx.business?.name;
    if (bizName) merchantProtected.push(bizName);
    if (optInOffered) merchantProtected.push('Waaiio');
    const locMeta = {
      waaiioOwnedItemTitles: true,
      ...(merchantProtected.length ? { protectedValues: merchantProtected } : {}),
    };

    const META_MAX_ROWS = 10;

    // Clear stale pagination state if the refreshed menu no longer needs pagination
    // (e.g., backing data removed so fewer capabilities now fit in a single page)
    if (capItems.length <= META_MAX_ROWS) {
      delete ctx.session.session_data._cap_menu_page;
      delete ctx.session.session_data._cap_menu_total_pages;
    }

    // SAFETY: never send an empty buttons/list payload to WhatsApp
    if (capItems.length === 0) {
      logger.warn('[CAPABILITY-MENU] Zero renderable capabilities', { businessId: ctx.business?.id });
      return [{
        type: 'text' as const,
        text: `${bodyText}\n\n${getFlowCopy(ctx.copyLang, 'menu.still_setting_up')}`,
      }];
    }

    // WhatsApp buttons max 3 — use a list for more options.
    // The opt-in row needs its description, which buttons cannot show.
    if (capItems.length <= 3 && !optInOffered) {
      rememberPage(capItems.map(item => item.id));
      return [{
        type: 'buttons' as const,
        body: bodyText,
        buttons: capItems.map(i => ({ id: i.id, title: i.id.startsWith(FLOW_START_PREFIX) ? truncTitle(i.title) : i.title })),
        _localization: locMeta,
      }];
    }

    // List message for 4+ items
    // WhatsApp list body max is 1024 chars — trim greeting if needed
    const listBody = bodyText.length > 1000 ? bodyText.slice(0, 997) + '...' : bodyText;

    const allListItems = capItems.map(i => ({ title: i.id.startsWith(FLOW_START_PREFIX) ? truncTitle(i.title, 24) : i.title, postbackText: i.postbackText, ...(i.description ? { description: i.description } : {}) }));

    // If everything fits in one page, no pagination needed
    if (allListItems.length <= META_MAX_ROWS) {
      rememberPage(allListItems.map(item => item.postbackText));
      return [{
        type: 'list' as const,
        title: bizName || getFlowCopy(ctx.copyLang, 'menu.title'),
        body: listBody,
        buttonLabel: getFlowCopy(ctx.copyLang, 'nav.view_options'),
        items: allListItems,
        _localization: locMeta,
      }];
    }

    // ── Pagination: split capability items across pages ──
    // Each page has max META_MAX_ROWS slots. Navigation items ("More...", "Back")
    // consume slots, leaving the rest for actual capabilities.
    const currentPage = (ctx.session.session_data._cap_menu_page as number) || 0;

    // Build pages of capability indices — the last slot on non-last pages is "More...",
    // and the first slot on non-first pages is "← Previous".
    const pages: Array<{ startIdx: number; endIdx: number }> = [];
    let idx = 0;
    let pageNum = 0;
    while (idx < allListItems.length) {
      const isFirstPage = pageNum === 0;
      // Reserve 1 slot for "← Previous" on non-first pages
      const navPrevSlots = isFirstPage ? 0 : 1;
      // Tentatively reserve 1 slot for "More..." — we'll drop it if everything fits
      const slotsForItems = META_MAX_ROWS - navPrevSlots - 1; // -1 for potential "More..."
      const endIdx = Math.min(idx + slotsForItems, allListItems.length);
      const remaining = allListItems.length - endIdx;

      if (remaining === 0) {
        // Everything fits on this page — no "More..." needed, reclaim that slot
        const finalSlots = META_MAX_ROWS - navPrevSlots;
        const finalEnd = Math.min(idx + finalSlots, allListItems.length);
        pages.push({ startIdx: idx, endIdx: finalEnd });
        break;
      } else {
        pages.push({ startIdx: idx, endIdx });
        idx = endIdx;
        pageNum++;
      }
    }

    const safePage = Math.min(currentPage, pages.length - 1);
    const page = pages[safePage];
    const isFirstPage = safePage === 0;
    const isLastPage = safePage === pages.length - 1;

    const pageItems: Array<{ title: string; postbackText: string; description?: string }> = [];

    // "← Previous" nav item on non-first pages
    if (!isFirstPage) {
      pageItems.push({
        title: getFlowCopy(ctx.copyLang, 'nav.previous_page'),
        postbackText: 'cap_nav_prev',
        description: getFlowCopy(ctx.copyLang, 'nav.previous_desc'),
      });
    }

    // Actual capability items for this page
    for (let i = page.startIdx; i < page.endIdx; i++) {
      pageItems.push(allListItems[i]);
    }

    // "More..." nav item on non-last pages
    if (!isLastPage) {
      pageItems.push({
        title: getFlowCopy(ctx.copyLang, 'nav.more_options'),
        postbackText: 'cap_nav_more',
        description: getFlowCopy(ctx.copyLang, 'nav.more_desc'),
      });
    }

    rememberPage(pageItems.map(item => item.postbackText));

    // Store page state for validate() to use
    ctx.session.session_data._cap_menu_page = safePage;
    ctx.session.session_data._cap_menu_total_pages = pages.length;

    return [{
      type: 'list' as const,
      title: bizName || getFlowCopy(ctx.copyLang, 'menu.title'),
      body: listBody,
      buttonLabel: getFlowCopy(ctx.copyLang, 'nav.view_options'),
      items: pageItems,
      _localization: locMeta,
    }];
  },

  async validate(input: string, ctx: FlowContext) {
    const selection = resolveFlowMenuSelection(ctx.session, ctx.business?.id ?? '', input);
    if (selection.kind === 'unavailable' || (selection.kind === 'selection' && selection.flowId)) {
      // Custom starts belong to the BotService adapter, never executor completion.
      return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.capability_unavailable'), persistSessionDataOnFailure: true };
    }
    if (selection.kind === 'selection') input = selection.postback;
    const capabilities = (ctx.session.session_data.capabilities as CapabilityId[]) || [];
    const category = ctx.business?.category || 'other';
    // CAS-004: Use shared user-facing capability filter — single source of truth
    const { getUserFacingCapabilities } = await import('@/lib/bot/handlers/flow-routing');
    const userFacing = getUserFacingCapabilities(capabilities);

    let capId: CapabilityId | null = null;

    // ── Pagination navigation — "More..." / "← Previous" ──
    if (input === 'cap_nav_more' || input === 'cap_nav_prev') {
      const currentPage = ctx.session.session_data._cap_menu_page as number | undefined;
      const totalPages = ctx.session.session_data._cap_menu_total_pages as number | undefined;

      // Reject stale/replayed navigation — pagination state must exist from prompt()
      if (currentPage === undefined || totalPages === undefined) {
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.stale_navigation'), persistSessionDataOnFailure: true };
      }

      // Reject impossible navigation: can't go forward from last page, can't go back from first
      if (input === 'cap_nav_more' && currentPage >= totalPages - 1) {
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.stale_navigation'), persistSessionDataOnFailure: true };
      }
      if (input === 'cap_nav_prev' && currentPage <= 0) {
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.stale_navigation'), persistSessionDataOnFailure: true };
      }

      if (input === 'cap_nav_more') {
        ctx.session.session_data._cap_menu_page = currentPage + 1;
      } else {
        ctx.session.session_data._cap_menu_page = currentPage - 1;
      }
      // Signal reprompt — stay on select_capability and re-render with new page
      return { valid: true, data: { _cap_menu_navigate: true }, persistSessionDataOnFailure: true };
    }

    // Handle "My Account" selection
    if (input === 'cap_my_account' || /^(my account|manage|my stuff)$/i.test(input.trim())) {
      delete ctx.session.session_data._custom_flow_menu;
      ctx.session.session_data.active_capability = 'my_account';
      delete ctx.session.session_data._transaction_followup_key;
      // Clean up pagination state — My Account exits the paginated menu
      delete ctx.session.session_data._cap_menu_page;
      delete ctx.session.session_data._cap_menu_total_pages;
      return { valid: true, data: { active_capability: 'my_account' } };
    }

    // CAS-004: No cross-turn _canonical_result. Each message gets fresh understanding.
    // The variable canonicalR is always null here — understanding happens below for
    // the current message only.
    const canonicalR: undefined = undefined;

    if (input.startsWith('cap_')) {
      capId = input.replace('cap_', '') as CapabilityId;
      // Verify capability is still in the business's session capabilities
      // (guards against stale postback from a removed/changed capability)
      if (isAdminManagedCapabilityId(capId) || !capabilities.includes(capId)) {
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.capability_unavailable'), persistSessionDataOnFailure: true };
      }
    } else {
      // Numeric selection: "1", "2", etc.
      const num = parseInt(input, 10);
      if (num >= 1 && num <= userFacing.length) {
        capId = userFacing[num - 1];
      }
      // Label match: "buy tickets", "give", etc.
      if (!capId) {
        const lower = input.toLowerCase();
        const valCustomLabels = (ctx.session.session_data._capability_custom_labels as Record<string, string>) || {};
        // Exact label match (check custom label first, then default)
        capId = userFacing.find(c => getCapabilityLabel(c, category, valCustomLabels[c], ctx.copyLang).toLowerCase() === lower) || null;
        // Partial match: input contains label or label contains input
        if (!capId) {
          capId = userFacing.find(c => {
            const label = getCapabilityLabel(c, category, valCustomLabels[c], ctx.copyLang).toLowerCase();
            return lower.includes(label) || label.includes(lower);
          }) || null;
        }
        // CAS-004: Use ctx.currentCanonical if available (ephemeral, same request).
        // Otherwise classify the current message ONCE.
        if (!capId) {
          const { resolveSemanticCapability, disambiguateByCategory } = await import('@/lib/bot/semantic-resolver');
          const { getUserFacingCapabilities } = await import('@/lib/bot/handlers/flow-routing');
          const ufCaps = getUserFacingCapabilities(capabilities);

          let family: import('@/lib/bot/semantic-types').SemanticFamily = null;

          if (ctx.currentCanonical) {
            // Already classified — use ephemeral canonical result
            family = ctx.currentCanonical.semanticFamily;
          } else {
            // Fresh classification for this current message
            const { parseSmartIntent } = await import('@/lib/bot/smart-intent');
            const currentParsed = parseSmartIntent(input);
            family = currentParsed.semanticFamily || null;

            if (!family && currentParsed.intent === 'booking') {
              family = disambiguateByCategory(category, ufCaps);
            }

            if (!family && !currentParsed.intent) {
              if (/\b(chat|talk|speak|help|support)\b/i.test(input)) {
                capId = ufCaps.find(c => c === 'chat') || null;
              } else if (/\b(waiver|sign|release\s*form|liability)\b/i.test(input)) {
                capId = ufCaps.find(c => c === 'waiver') || null;
              }
            }
          }

          if (family && !capId) {
            const resolution = resolveSemanticCapability(family, 'create_new', ufCaps);
            if (resolution.canRoute && resolution.matchedCapability) {
              capId = resolution.matchedCapability as CapabilityId;
            }
          }
        }
      }
    }

    if (!capId || !capabilities.includes(capId)) {
      // CAS-005: Build a helpful recovery message showing valid alternatives
      const { buildRecoveryMessage, clearRejectedTransactionalState } = await import('@/lib/bot/capability-recovery');
      const { getUserFacingCapabilities: getUF } = await import('@/lib/bot/handlers/flow-routing');
      const ufCaps = getUF(capabilities);

      // Clear any transactional state from the rejected request
      clearRejectedTransactionalState(ctx.session.session_data);

      // Determine the requested semantic family for the message
      const requestedFamily = ctx.currentCanonical?.semanticFamily || null;

      const recoveryMsg = buildRecoveryMessage({
        requestedFamily,
        effectiveUserFacing: ufCaps,
        businessCategory: category,
      });

      return { valid: false, errorMessage: recoveryMsg, persistSessionDataOnFailure: true };
    }

    // A genuine new selection starts a new interaction, even when the customer
    // selects the same capability again. Prior completion ownership must not
    // suppress this interaction's terminal navigation. Pagination/rejections
    // return above and keep their existing ownership.
    delete ctx.session.session_data._transaction_followup_key;

    delete ctx.session.session_data._custom_flow_menu;

    // Clear stale transactional state BEFORE entity extraction (P2-3).
    // Must run first so cleanup removes the PREVIOUS capability's data,
    // not the newly extracted service/date/time from the current request.
    const { clearStaleCapabilityState } = await import('./shared/capability-transition');
    clearStaleCapabilityState(
      ctx.session.session_data,
      ctx.session.session_data.active_capability as string | undefined,
      capId,
    );

    // Entity extraction: use ctx.currentCanonical if available, otherwise ONE fresh parse
    if ((capId === 'scheduling' || capId === 'reservation' || capId === 'payment' || capId === 'giving' || capId === 'ticketing' || capId === 'ordering') && ctx.business) {
      try {
        const sd = ctx.session.session_data;
        let parsed: import('@/lib/bot/smart-intent').SmartParseResult;
        if (ctx.currentCanonical) {
          // Build SmartParseResult from canonical entities — NO second LLM call
          const ents = ctx.currentCanonical.entities;
          parsed = {
            understood: true,
            intent: ctx.currentCanonical.broadIntent as any,
            serviceKeywords: ents.serviceKeywords,
            date: ents.date, specificTime: ents.specificTime,
            timePreference: ents.timePreference as any,
            quantity: ents.quantity, amount: ents.amount,
            variantKeywords: ents.variantKeywords,
          };
        } else {
          // Fresh classification for entity extraction. A menu tap ("cap_ordering")
          // or menu number carries no request details, so it skips the LLM fallback.
          const { parseSmartIntentHybrid } = await import('@/lib/bot/smart-intent');
          const bizTz = (sd.business_timezone as string) || undefined;
          parsed = await parseSmartIntentHybrid(input, ctx.business.category || null, ctx.supabase, ctx.business.id || null, bizTz, ctx.business.subscription_tier, { skipLLM: isMenuSelectionToken(input), verifiedVoiceTranscript: ctx.verifiedVoiceTranscript });
        }

        if (parsed.understood) {
          // Match service keywords — single match skips, multiple shows picker
          const serviceKw = parsed.serviceKeywords.length > 0 ? parsed.serviceKeywords : [];
          if (serviceKw.length > 0) {
            const { matchServicesFromKeywords } = await import('@/lib/bot/smart-intent');
            const matches = await matchServicesFromKeywords(ctx.supabase, ctx.business.id, serviceKw);
            if (matches.length === 1) {
              // Unambiguous — skip service picker
              ctx.session.session_data.service_id = matches[0].id;
              ctx.session.session_data.service_name = matches[0].name;
              ctx.session.session_data.service_price = matches[0].price;
              ctx.session.session_data.service_duration = matches[0].duration_minutes;
              ctx.session.session_data.service_deposit = matches[0].deposit_amount || 0;
              ctx.session.session_data.skip_service = true;
            } else if (matches.length > 1) {
              // Ambiguous — store matched IDs so service picker shows only these
              ctx.session.session_data._matched_service_ids = matches.map(m => m.id);
            }
          }
          if (parsed.date) ctx.session.session_data.date = parsed.date;
          if (parsed.specificTime) ctx.session.session_data.time = parsed.specificTime;
          if (parsed.timePreference) ctx.session.session_data._time_preference = parsed.timePreference;
          if (parsed.quantity && parsed.quantity >= 1 && parsed.quantity <= 20) {
            ctx.session.session_data.party_size = parsed.quantity;
            ctx.session.session_data.ticket_quantity = parsed.quantity;
          }
          if (parsed.amount && parsed.amount >= 1) {
            ctx.session.session_data.amount = parsed.amount;
          }

          // Match products for ordering flow
          if (capId === 'ordering' && serviceKw.length > 0) {
            const { matchProductsFromKeywords } = await import('@/lib/bot/smart-intent');
            const { classifySmartIntentMatch } = await import('./shared/product-availability');
            const productMatches = await matchProductsFromKeywords(ctx.supabase, ctx.business.id, serviceKw);
            const action = classifySmartIntentMatch(productMatches);

            switch (action) {
              case 'auto_add': {
                const p = productMatches[0];
                const qty = parsed.quantity || 1;
                ctx.session.session_data.cart = [{
                  product_id: p.id, name: p.name, price: p.price,
                  quantity: qty, variant: null, variant_label: null,
                }];
                ctx.session.session_data._auto_added_to_cart = true;
                ctx.session.session_data._skip_browse = true;
                break;
              }
              case 'variant_picker': {
                ctx.session.session_data._matched_product_ids = [productMatches[0].id];
                delete ctx.session.session_data._auto_added_to_cart;
                delete ctx.session.session_data._skip_browse;
                break;
              }
              case 'narrow_catalog': {
                ctx.session.session_data._matched_product_ids = productMatches.map(m => m.id);
                delete ctx.session.session_data._auto_added_to_cart;
                delete ctx.session.session_data._skip_browse;
                break;
              }
              // no_match: no product prefill
            }
          }

          // Store variant hints for ordering flow auto-selection
          if (capId === 'ordering' && parsed.variantKeywords.length > 0) {
            ctx.session.session_data._variant_hints = parsed.variantKeywords;
          }

          // Send acknowledgment
          const productName = ctx.session.session_data._auto_added_to_cart
            ? ((ctx.session.session_data.cart as Array<{name: string}>)?.[0]?.name || null)
            : null;
          const { buildAcknowledgment } = await import('@/lib/bot/smart-intent');
          const { getLocale } = await import('@/lib/constants');
          const ack = buildAcknowledgment(parsed, ctx.session.session_data.service_name as string | null || productName, getLocale(ctx.business.country_code));
          if (ack) {
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(ack) });
          }
        }
      } catch (err) {
        logger.warn('[CAPABILITY-SELECTION] Pre-fill failed (non-fatal):', ctx.verifiedVoiceTranscript ? 'Voice pre-fill failed' : err);
      }
    }

    // Waiver: send signing link inline (no separate flow)
    if (capId === 'waiver' && ctx.business) {
      const { data: templates } = await ctx.supabase
        .from('waiver_templates')
        .select('id, title, token')
        .eq('business_id', ctx.business.id)
        .eq('is_active', true)
        .order('created_at', { ascending: false });

      if (templates && templates.length > 0) {
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
        if (templates.length === 1) {
          const t = templates[0];
          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`📋 *${t.title}*\n\nSign your waiver here:\n${appUrl}/w/${t.token}\n\nOpen the link on your phone to read and sign.`),
          });
        } else {
          const lines = templates.map((t, i) => `${i + 1}. *${t.title}*\n   ${appUrl}/w/${t.token}`);
          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`📋 *Waivers to Sign*\n\n${lines.join('\n\n')}\n\nOpen a link to read and sign.`),
          });
        }
      } else {
        await ctx.sender.sendText({
          to: ctx.from,
          text: await ctx.t('No waivers are available right now.'),
        });
      }
      // Return to capability menu
      return { valid: true, data: { active_capability: 'waiver', _waiver_handled: true } };
    }

    // Instant Win: inline dispatch using shared entry helper
    if (capId === 'promo_verification' && ctx.business) {
      const caps = (ctx.session.session_data.capabilities as CapabilityId[]) || [];
      if (!caps.includes('promo_verification')) {
        await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('This feature is not available right now.') });
        return { valid: true, data: { active_capability: 'promo_verification', _promo_entry_handled: true } };
      }
      const { getActivePromoEntryCampaigns, renderPromoEntryMessage } = await import('@/lib/promotions/entry');
      const campaigns = await getActivePromoEntryCampaigns(ctx.business.id);
      if (campaigns.length === 0) {
        await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('No active promotions right now. Check back later! 🎰') });
      } else {
        await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(renderPromoEntryMessage(campaigns)) });
      }
      return { valid: true, data: { active_capability: 'promo_verification', _promo_entry_handled: true } };
    }

    // Clean up pagination state on successful capability selection
    delete ctx.session.session_data._cap_menu_page;
    delete ctx.session.session_data._cap_menu_total_pages;

    return {
      valid: true,
      data: { active_capability: capId },
    };
  },

  async next(ctx: FlowContext) {
    // Pagination navigation — re-render the menu on the new page
    if (ctx.session.session_data._cap_menu_navigate) {
      delete ctx.session.session_data._cap_menu_navigate;
      return 'select_capability';
    }
    const cap = ctx.session.session_data.active_capability as string;
    if (cap === 'my_account') return 'my_account_menu';
    // Waiver was handled inline — return to capability menu (reset pagination)
    if (ctx.session.session_data._waiver_handled) {
      delete ctx.session.session_data._waiver_handled;
      delete ctx.session.session_data._cap_menu_page;
      delete ctx.session.session_data._cap_menu_total_pages;
      return 'select_capability';
    }
    if (ctx.session.session_data._promo_entry_handled) {
      delete ctx.session.session_data._promo_entry_handled;
      delete ctx.session.session_data._cap_menu_page;
      delete ctx.session.session_data._cap_menu_total_pages;
      return 'select_capability'; // Message already sent inline — return to menu for code submission
    }
    return getFirstStepForCapability(cap as CapabilityId);
  },
};

// ── My Account Menu ──
// Shows self-service options for returning customers

const myAccountMenuStep: FlowStepConfig = {
  id: 'my_account_menu',

  async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
    const capabilities = (ctx.session.session_data.capabilities as CapabilityId[]) || [];
    const hasCapability = (...caps: CapabilityId[]) => caps.some(c => capabilities.includes(c));

    // ACC-184: Check promo history existence (independent of capability state)
    let hasPromoHistoryForMenu = false;
    if (ctx.business) {
      try {
        const { hasPromoHistory } = await import('@/lib/promotions/history');
        hasPromoHistoryForMenu = await hasPromoHistory(ctx.business.id, ctx.from);
      } catch { /* service client unavailable — hide promo history item */ }
    }

    // Build menu items based on enabled capabilities
    const allItems = [
      // My Bookings — always show (covers scheduling, appointment, ticketing, reservation)
      { title: getFlowCopy(ctx.copyLang, 'account.my_bookings'), description: getFlowCopy(ctx.copyLang, 'account.my_bookings_desc'), postbackText: 'acct_bookings', show: true },
      // My Orders — show if ordering capability enabled
      { title: getFlowCopy(ctx.copyLang, 'account.my_orders'), description: getFlowCopy(ctx.copyLang, 'account.my_orders_desc'), postbackText: 'acct_orders', show: hasCapability('ordering') },
      // My Giving — show if giving or crowdfunding capability enabled
      { title: getFlowCopy(ctx.copyLang, 'account.my_giving'), description: getFlowCopy(ctx.copyLang, 'account.my_giving_desc'), postbackText: 'acct_giving', show: hasCapability('giving', 'crowdfunding') },
      // My Invoices — show if invoice capability enabled
      { title: getFlowCopy(ctx.copyLang, 'account.my_invoices'), description: getFlowCopy(ctx.copyLang, 'account.my_invoices_desc'), postbackText: 'acct_invoices', show: hasCapability('invoice') },
      // My Contracts — show if whatsapp_sign capability enabled
      { title: getFlowCopy(ctx.copyLang, 'account.my_contracts'), description: getFlowCopy(ctx.copyLang, 'account.my_contracts_desc'), postbackText: 'acct_contracts', show: hasCapability('whatsapp_sign') },
      // My Quotes — show if estimates capability enabled
      { title: getFlowCopy(ctx.copyLang, 'account.my_quotes'), description: getFlowCopy(ctx.copyLang, 'account.my_quotes_desc'), postbackText: 'acct_quotes', show: hasCapability('estimates') },
      // My Points — show if loyalty capability enabled
      { title: getFlowCopy(ctx.copyLang, 'account.my_points'), description: getFlowCopy(ctx.copyLang, 'account.my_points_desc'), postbackText: 'acct_loyalty', show: hasCapability('loyalty') },
      // Subscriptions — show if recurring OR giving capability enabled
      { title: getFlowCopy(ctx.copyLang, 'account.subscriptions'), description: getFlowCopy(ctx.copyLang, 'account.subscriptions_desc'), postbackText: 'acct_subscriptions', show: hasCapability('recurring', 'giving') },
      // ACC-184: My Instant Win History — show if actual promo history exists (not capability-gated)
      { title: getFlowCopy(ctx.copyLang, 'account.instant_win'), description: getFlowCopy(ctx.copyLang, 'account.instant_win_desc'), postbackText: 'acct_promo_history', show: hasPromoHistoryForMenu },
      // Get Receipt — always show
      { title: getFlowCopy(ctx.copyLang, 'account.get_receipt'), description: getFlowCopy(ctx.copyLang, 'account.get_receipt_desc'), postbackText: 'acct_receipt', show: true },
      // Switch Business — always show (helps users discover how to change)
      { title: getFlowCopy(ctx.copyLang, 'nav.switch_business'), description: getFlowCopy(ctx.copyLang, 'nav.switch_desc'), postbackText: 'acct_switch', show: true },
    ];

    const items = allItems
      .filter(i => i.show)
      .map(({ title, description, postbackText }) => ({ title, description, postbackText }));

    // Stage 1 Titan is hidden unless the canonical account authority says
    // this customer has paid an order at this eligible enrolled shop.
    if (titanDvaEntryEnabled() && ctx.business && ctx.copyLang === 'en' && items.length + 2 <= MY_ACCOUNT_MAX_ROWS) {
      const { dvaAccountMenuRow } = await import('@/lib/bot/titan-dva/account-entry');
      const dvaRow = await dvaAccountMenuRow(ctx.supabase, ctx.business.id, ctx.session.user_id, ctx.session.id, ctx.from);
      if (dvaRow) items.push(dvaRow);
    }

    // Owner decision 2026-11-06 (#591 Q6): "Get updates" last, before Back, for
    // customers who have not agreed yet and never unsubscribed. WhatsApp shows
    // at most 10 rows, so it is added only when it fits with Back; it never
    // pushes an existing row out (typing "updates" still works).
    let updatesRowShown = false;
    if (ctx.business && items.length + 2 <= MY_ACCOUNT_MAX_ROWS) {
      const updatesRow = await updatesAccountRowFor(ctx.supabase, { phone: ctx.from, lang: ctx.copyLang, business: ctx.business });
      if (updatesRow) {
        items.push(updatesRow);
        updatesRowShown = true;
      }
    }

    items.push({ title: getFlowCopy(ctx.copyLang, 'nav.back'), description: getFlowCopy(ctx.copyLang, 'nav.back_desc'), postbackText: 'acct_back' });

    return [{
      type: 'list' as const,
      title: getFlowCopy(ctx.copyLang, 'account.title'),
      body: getFlowCopy(ctx.copyLang, 'account.body'),
      buttonLabel: getFlowCopy(ctx.copyLang, 'account.title'),
      items,
      // The updates line must keep naming the business and Waaiio after translation.
      ...(updatesRowShown && ctx.business?.name ? { _localization: { protectedValues: [ctx.business.name, 'Waaiio'] } } : {}),
    }];
  },

  async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
    const action = input.toLowerCase().trim();

    // Handle back to account menu (from sub-section back buttons)
    if (action === 'back_to_account') {
      ctx.session.session_data._my_account_route = 'my_account_menu';
      return { valid: true, data: { _my_account_route: 'my_account_menu' } };
    }

    // Handle back to main capability menu
    if (action === 'acct_back') {
      return { valid: true, data: { _my_account_route: 'back_to_capabilities' } };
    }

    // "Get updates" (#591 Q6): the same confirmation as typing "updates". The
    // chat stays on this menu without re-sending it, so the confirmation is the
    // last message; its Yes / No thanks are handled in bot.service.
    if (action === UPDATES_ACCOUNT_POSTBACK) {
      const to = ctx.from;
      if (ctx.business?.id) {
        await askUpdatesOptIn(ctx.supabase, {
          phone: ctx.from, lang: ctx.copyLang, source: 'account', businessId: ctx.business.id,
          sendText: (text) => ctx.sender.sendText({ to, text }),
          sendButtons: (body, buttons) => ctx.sender.sendButtons({ to, body, buttons }),
        });
      } else {
        await ctx.sender.sendText({ to, text: getFlowCopy(ctx.copyLang, 'updates.expired') });
      }
      return { valid: false, abortSilently: true };
    }

    // Map selections to built-in bot.service.ts handlers via session step
    // Handle receipt request — try PDF, fall back to text receipt via transaction-docs handler
    if (action === 'acct_receipt' || action === 'receipt' || action === 'my receipt') {
      let userId = ctx.session.user_id;
      if (!userId) {
        const { findUserByPhone } = await import('./shared/user');
        const profile = await findUserByPhone(ctx.supabase, ctx.from);
        userId = profile?.id || null;
      }

      if (userId) {
        // Delegate to the same handler used by typing "receipt" — handles PDF, image, and text fallbacks
        const { handleTransactionDocument } = await import('../handlers/transaction-docs');
        const sendText = async (to: string, text: string) => { await ctx.sender.sendText({ to, text: await ctx.t(text) }); };
        await handleTransactionDocument(ctx.supabase, ctx.sender, sendText, ctx.from, userId, 'receipt', ctx.copyLang);
        // Small delay so WhatsApp renders the receipt image before showing menu
        await new Promise(resolve => setTimeout(resolve, 1500));
      } else {
        await ctx.sender.sendText({ to: ctx.from, text: getFlowCopy(ctx.copyLang, 'account.no_account') });
      }
      ctx.session.session_data._my_account_route = 'my_account_menu';
      return { valid: true, data: { _my_account_route: 'my_account_menu' } };
    }

    // Handle switch business
    if (action === 'acct_switch' || action === 'switch' || action === 'switch business') {
      // Deactivate current session so user can start fresh
      await ctx.supabase.rpc('deactivate_session_atomic', { p_session_id: ctx.session.id });
      await ctx.sender.sendText({
        to: ctx.from,
        text: getFlowCopy(ctx.copyLang, 'account.switch_instructions'),
      });
      return { valid: true, data: {} };
    }

    // Handle giving history inline
    if (action === 'acct_giving' || action === 'my giving' || action === 'giving') {
      const phoneP = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
      const phoneN = ctx.from.startsWith('+') ? ctx.from.slice(1) : ctx.from;

      // Giving payments are bookings linked to services with service_type='giving'
      // and deposit_status='paid'. Also include campaign_donations.
      const [{ data: givingBookings }, { data: donations }] = await Promise.all([
        // Fetch paid bookings — limit higher because we post-filter for service_type='giving'
        // (Supabase can't filter on joined column directly)
        ctx.supabase.from('bookings')
          .select('total_amount, created_at, services:service_id(name, service_type), businesses:business_id(name)')
          .or(`guest_phone.eq.${sanitizeFilterValue(phoneP)},guest_phone.eq.${sanitizeFilterValue(phoneN)}`)
          .eq('deposit_status', 'paid')
          .order('created_at', { ascending: false }).limit(100),
        ctx.supabase.from('campaign_donations')
          .select('amount, created_at, reference_code')
          .or(`donor_phone.eq.${sanitizeFilterValue(phoneP)},donor_phone.eq.${sanitizeFilterValue(phoneN)}`)
          .eq('status', 'success')
          .order('created_at', { ascending: false }).limit(10),
      ]);

      const allGiving: Array<{ amount: number; date: string; label: string }> = [];
      if (givingBookings) {
        for (const b of givingBookings) {
          const svc = b.services as unknown as { name: string; service_type?: string } | null;
          if (svc?.service_type !== 'giving') continue;
          const biz = b.businesses as unknown as { name: string } | null;
          allGiving.push({
            amount: Number(b.total_amount || 0),
            date: new Date(b.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
            label: svc.name || biz?.name || 'Offering',
          });
        }
      }
      if (donations) {
        for (const d of donations) {
          allGiving.push({
            amount: Number(d.amount),
            date: new Date(d.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
            label: `Campaign (${d.reference_code})`,
          });
        }
      }

      if (allGiving.length === 0) {
        await ctx.sender.sendButtons({
          to: ctx.from,
          body: getFlowCopy(ctx.copyLang, 'account.no_giving'),
          buttons: [{ id: 'back_to_account', title: getFlowCopy(ctx.copyLang, 'nav.back') }],
        });
      } else {
        const total = allGiving.reduce((sum, g) => sum + g.amount, 0);
        const bizCC = (ctx.business?.country_code || 'NG') as CountryCode;
        const lines = ['🙏 *Your Giving History*', '',
          ...allGiving.slice(0, 8).map(g => `📅 ${g.date} — *${g.label}* — ${formatCurrency(g.amount, bizCC)}`),
          '', `💰 *Total: ${formatCurrency(total, bizCC)}*`];
        await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(lines.join('\n')) });
        await ctx.sender.sendButtons({
          to: ctx.from,
          body: ' ',
          buttons: [{ id: 'back_to_account', title: getFlowCopy(ctx.copyLang, 'nav.back') }],
        });
      }
      ctx.session.session_data._my_account_route = 'my_account_menu';
      return { valid: true, data: { _my_account_route: 'my_account_menu' } };
    }

    // Handle contracts inline
    if (action === 'acct_contracts' || action === 'my contracts' || action === 'contracts') {
      const phoneP = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
      const phoneN = ctx.from.startsWith('+') ? ctx.from.slice(1) : ctx.from;
      const { data: contracts } = await ctx.supabase
        .from('contracts')
        .select('id, title, status, signed_at, created_at, token, businesses:business_id(name)')
        .or(`signer_phone.eq.${sanitizeFilterValue(phoneP)},signer_phone.eq.${sanitizeFilterValue(phoneN)}`)
        .order('created_at', { ascending: false })
        .limit(10);

      if (!contracts || contracts.length === 0) {
        await ctx.sender.sendButtons({
          to: ctx.from,
          body: getFlowCopy(ctx.copyLang, 'account.no_contracts'),
          buttons: [{ id: 'back_to_account', title: getFlowCopy(ctx.copyLang, 'nav.back') }],
        });
      } else {
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
        const pending = contracts.filter(c => c.status === 'pending');
        const signed = contracts.filter(c => c.status === 'signed');
        const lines = ['📋 *Your Contracts*', ''];
        if (pending.length > 0) {
          lines.push('⏳ *Pending:*');
          for (const c of pending) { lines.push(`• ${c.title} — ${appUrl}/sign/${c.token}`); }
          lines.push('');
        }
        if (signed.length > 0) {
          lines.push('✅ *Signed:*');
          for (const c of signed) {
            const d = c.signed_at ? new Date(c.signed_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '';
            lines.push(`• ${c.title} — ${d}`);
          }
        }
        await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(lines.join('\n')) });
        await ctx.sender.sendButtons({
          to: ctx.from,
          body: ' ',
          buttons: [{ id: 'back_to_account', title: getFlowCopy(ctx.copyLang, 'nav.back') }],
        });
      }
      ctx.session.session_data._my_account_route = 'my_account_menu';
      return { valid: true, data: { _my_account_route: 'my_account_menu' } };
    }

    // Handle quotes inline
    if (action === 'acct_quotes' || action === 'my quotes' || action === 'quotes') {
      const phoneP = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
      const phoneN = ctx.from.startsWith('+') ? ctx.from.slice(1) : ctx.from;
      const { data: quotes } = await ctx.supabase
        .from('quote_requests')
        .select('id, status, quoted_amount, created_at, businesses:business_id(name)')
        .or(`customer_phone.eq.${sanitizeFilterValue(phoneP)},customer_phone.eq.${sanitizeFilterValue(phoneN)}`)
        .order('created_at', { ascending: false })
        .limit(10);

      if (!quotes || quotes.length === 0) {
        await ctx.sender.sendButtons({
          to: ctx.from,
          body: getFlowCopy(ctx.copyLang, 'account.no_quotes'),
          buttons: [{ id: 'back_to_account', title: getFlowCopy(ctx.copyLang, 'nav.back') }],
        });
      } else {
        const emoji: Record<string, string> = { pending: '⏳', quoted: '💰', accepted: '✅', rejected: '❌', expired: '⌛' };
        const lines = ['📋 *Your Price Requests*', ''];
        for (const q of quotes) {
          const biz = q.businesses as any;
          const d = new Date(q.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
          const e = emoji[q.status] || '📋';
          let line = `${e} ${biz?.name || 'Business'} — ${d}`;
          if (q.status === 'quoted' && q.quoted_amount) line += ` — ${q.quoted_amount}`;
          else if (q.status === 'pending') line += ' — Awaiting response';
          lines.push(line);
        }
        await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(lines.join('\n')) });
        await ctx.sender.sendButtons({
          to: ctx.from,
          body: ' ',
          buttons: [{ id: 'back_to_account', title: getFlowCopy(ctx.copyLang, 'nav.back') }],
        });
      }
      ctx.session.session_data._my_account_route = 'my_account_menu';
      return { valid: true, data: { _my_account_route: 'my_account_menu' } };
    }

    // ACC-184: My Instant Win History — inline handler
    if (action === 'acct_promo_history' || action === 'my instant win history' || action === 'promo history') {
      if (!ctx.business) {
        await ctx.sender.sendText({ to: ctx.from, text: await ctx.t("Something went wrong. Please try again.") });
        ctx.session.session_data._my_account_route = 'my_account_menu';
        return { valid: true, data: { _my_account_route: 'my_account_menu' } };
      }
      const { getPromoHistory, renderPromoHistoryMessage } = await import('@/lib/promotions/history');
      const entries = await getPromoHistory(ctx.business.id, ctx.from);
      const message = renderPromoHistoryMessage(entries);
      await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(message) });
      await ctx.sender.sendButtons({
        to: ctx.from,
        body: ' ',
        buttons: [{ id: 'back_to_account', title: getFlowCopy(ctx.copyLang, 'nav.back') }],
      });
      ctx.session.session_data._my_account_route = 'my_account_menu';
      return { valid: true, data: { _my_account_route: 'my_account_menu' } };
    }

    // Route to flow steps — bookings/orders are stub steps in this flow,
    // subscriptions/loyalty/invoices are steps in their own flows.
    // All found via cross-flow lookup in the executor.
    const routeMap: Record<string, string> = {
      'acct_bookings': 'my_bookings',
      'my bookings': 'my_bookings',
      'bookings': 'my_bookings',
      'acct_orders': 'my_orders',
      'my orders': 'my_orders',
      'orders': 'my_orders',
      'track': 'my_orders',
      'acct_subscriptions': 'list_subscriptions',
      'subscriptions': 'list_subscriptions',
      'acct_loyalty': 'loyalty_menu',
      'acct_invoices': 'invoice_list',
      'my points': 'loyalty_menu',
      'points': 'loyalty_menu',
      'loyalty': 'loyalty_menu',
      'my invoices': 'invoice_list',
      'invoices': 'invoice_list',
    };

    const targetStep = routeMap[action];
    if (targetStep) {
      ctx.session.session_data._my_account_route = targetStep;
      return { valid: true, data: { _my_account_route: targetStep } };
    }

    return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.pick_option') };
  },

  async next(ctx: FlowContext) {
    const route = ctx.session.session_data._my_account_route as string;
    // If explicitly done, end the flow
    if (route === 'done') return null;
    // Back to main capability selection menu
    if (route === 'back_to_capabilities') return 'select_capability';
    // If handled inline (giving, contracts, quotes, receipt), return to My Account menu
    if (route === 'select_capability') return 'my_account_menu';
    // Otherwise route to the flow step
    return route || 'my_account_menu';
  },
};

// ── My Bookings Stub ──
// Shows bookings listing via prompt(). Follow-up messages (booking_123, ticket_456)
// are intercepted by bot.service.ts before the executor runs.
const myBookingsStep: FlowStepConfig = {
  id: 'my_bookings',

  async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
    const phoneP = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
    const phoneN = ctx.from.startsWith('+') ? ctx.from.slice(1) : ctx.from;

    const [{ data: activeBookings }, { data: tickets }, { data: activeReservations }, { data: cancelledBookings }, { data: cancelledReservations }] = await Promise.all([
      ctx.supabase.from('bookings')
        .select('id, date, time, party_size, reference_code, status, businesses (name)')
        .eq('user_id', ctx.session.user_id!)
        .in('status', ['confirmed', 'pending'])
        .gte('date', new Date().toISOString().split('T')[0])
        .order('date', { ascending: true }).limit(5),
      ctx.supabase.from('event_tickets')
        .select('id, ticket_code, guest_name, status, created_at, event:events!event_id(name, date, time, venue)')
        .or(`guest_phone.eq.${sanitizeFilterValue(phoneP)},guest_phone.eq.${sanitizeFilterValue(phoneN)}`)
        .eq('status', 'valid')
        .order('created_at', { ascending: false }).limit(5),
      ctx.supabase.from('reservations')
        .select('id, check_in, check_out, reference_code, guest_name, status, property_id, businesses:business_id(name)')
        .or(`guest_phone.eq.${sanitizeFilterValue(phoneP)},guest_phone.eq.${sanitizeFilterValue(phoneN)}`)
        .in('status', ['confirmed', 'pending', 'checked_in'])
        .gte('check_out', new Date().toISOString().split('T')[0])
        .order('check_in', { ascending: true }).limit(5),
      ctx.supabase.from('bookings')
        .select('id, date, time, party_size, reference_code, status, businesses (name)')
        .eq('user_id', ctx.session.user_id!)
        .eq('status', 'cancelled')
        .gte('date', new Date().toISOString().split('T')[0])
        .order('date', { ascending: true }).limit(5),
      ctx.supabase.from('reservations')
        .select('id, check_in, check_out, reference_code, guest_name, status, property_id, businesses:business_id(name)')
        .or(`guest_phone.eq.${sanitizeFilterValue(phoneP)},guest_phone.eq.${sanitizeFilterValue(phoneN)}`)
        .eq('status', 'cancelled')
        .gte('check_out', new Date().toISOString().split('T')[0])
        .order('check_in', { ascending: true }).limit(5),
    ]);

    const upcoming = mergeBookingHistory(activeBookings || [], cancelledBookings || []).sort((a, b) => a.date.localeCompare(b.date));
    const reservations = mergeBookingHistory(activeReservations || [], cancelledReservations || []).sort((a, b) => a.check_in.localeCompare(b.check_in));

    const items: { title: string; description: string; postbackText: string }[] = [];
    if (upcoming) {
      for (const r of upcoming) {
        const biz = r.businesses as unknown as { name: string } | null;
        const dateLabel = new Date(r.date + 'T00:00').toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' });
        items.push({ title: biz?.name || 'Business', description: `${bookingHistoryStatus(r.status)} • ${dateLabel} at ${r.time} • ${r.party_size} ${getCategoryLabels(ctx.business?.category || 'restaurant').quantityLabel}`, postbackText: `booking_${r.id}` });
      }
    }
    if (tickets) {
      for (const t of tickets) {
        const evt = t.event as unknown as { name: string; date: string; time?: string; venue?: string } | null;
        const dateLabel = evt?.date ? new Date(evt.date + 'T00:00').toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' }) : '';
        items.push({ title: evt?.name || 'Event', description: `${dateLabel} • Ticket: ${t.ticket_code}`, postbackText: `ticket_${t.id}` });
      }
    }
    if (reservations) {
      for (const r of reservations) {
        const biz = r.businesses as unknown as { name: string } | null;
        const checkIn = new Date(r.check_in + 'T00:00').toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
        const checkOut = new Date(r.check_out + 'T00:00').toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
        items.push({ title: biz?.name || 'Stay', description: `${bookingHistoryStatus(r.status)} • ${checkIn} → ${checkOut} • Ref: ${r.reference_code}`, postbackText: `reservation_${r.id}` });
      }
    }

    if (items.length === 0) {
      return [{ type: 'text' as const, text: getFlowCopy(ctx.copyLang, 'account.no_bookings') }];
    }
    return bookingHistoryPages(items).map(page => ({
      type: 'list' as const,
      title: getFlowCopy(ctx.copyLang, 'account.bookings_title'),
      body: getFlowCopy(ctx.copyLang, 'account.bookings_body'),
      buttonLabel: getFlowCopy(ctx.copyLang, 'account.view_all'),
      items: page,
    }));
  },

  // validate/next are never called — bot.service.ts intercepts at current_step === 'my_bookings'
  async validate() { return { valid: true }; },
  async next() { return null; },
};

// ── My Orders Stub ──
// Shows orders listing via prompt(). Follow-up messages (order_123)
// are intercepted by bot.service.ts before the executor runs.
const myOrdersStep: FlowStepConfig = {
  id: 'my_orders',

  async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
    const { data: orders } = await ctx.supabase
      .from('orders')
      .select('id, reference_code, status, total_amount, created_at, businesses (name, country_code)')
      .eq('user_id', ctx.session.user_id!)
      .in('status', ['pending', 'confirmed', 'processing', 'ready', 'shipped'])
      .order('created_at', { ascending: false }).limit(10);

    if (!orders || orders.length === 0) {
      return [{
        type: 'buttons' as const,
        body: getFlowCopy(ctx.copyLang, 'account.no_orders'),
        buttons: [{ id: 'back_to_account', title: getFlowCopy(ctx.copyLang, 'nav.back') }],
      }];
    }

    const statusLabel: Record<string, string> = { pending: 'Pending', confirmed: 'Confirmed', processing: 'Processing', ready: 'Ready', shipped: 'Shipped' };
    const statusEmoji: Record<string, string> = { pending: '🕐', confirmed: '✅', processing: '🔧', ready: '📦', shipped: '🚚' };

    if (orders.length <= 2) {
      const lines = orders.map((o) => {
        const b = o.businesses as unknown as { name: string; country_code?: string } | null;
        const cc = (b?.country_code as CountryCode) || 'NG';
        const dateLabel = new Date(o.created_at).toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
        return `${statusEmoji[o.status] || '📋'} *${o.reference_code}* — ${statusLabel[o.status] || o.status}\n   ${b?.name || 'Order'} • ${dateLabel} • ${formatCurrency(o.total_amount || 0, cc)}`;
      });
      return [
        { type: 'text' as const, text: `📦 *Your Orders*\n\n${lines.join('\n\n')}` },
        { type: 'buttons' as const, body: 'Select an order or go back:', buttons: [...orders.slice(0, 2).map((o) => ({ id: `order_${o.id}`, title: truncTitle(`${o.reference_code}`) })), { id: 'back_to_account', title: getFlowCopy(ctx.copyLang, 'nav.back') }] },
      ];
    }

    const items = orders.map((o) => {
      const b = o.businesses as unknown as { name: string; country_code?: string } | null;
      const cc = (b?.country_code as CountryCode) || 'NG';
      return {
        title: truncTitle(`${o.reference_code}`, 24),
        description: `${statusLabel[o.status] || o.status} • ${b?.name || 'Order'} • ${formatCurrency(o.total_amount || 0, cc)}`.slice(0, 72),
        postbackText: `order_${o.id}`,
      };
    });
    items.push({ title: getFlowCopy(ctx.copyLang, 'nav.back_to_menu'), description: getFlowCopy(ctx.copyLang, 'nav.return_to_account'), postbackText: 'back_to_account' });

    return [{
      type: 'list' as const,
      title: getFlowCopy(ctx.copyLang, 'orders.your_orders_title'),
      body: '📦 Select an order to view details:\n\nType *menu* to go back.',
      buttonLabel: getFlowCopy(ctx.copyLang, 'orders.view_orders'),
      items,
    }];
  },

  // validate/next are never called — bot.service.ts intercepts at current_step === 'my_orders'
  async validate() { return { valid: true }; },
  async next() { return null; },
};

// ── Instant Win Entry Step ──
// Thin dedicated step that shows active campaign context/instructions.
// Prevents select_capability recursion when promo_verification is the sole capability.
// After displaying, returns to select_capability for the next inbound message
// (which will be the actual promo code, handled by handlePromoVerification).
const promoEntryStep: FlowStepConfig = {
  id: 'promo_entry',
  async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
    if (!ctx.business) {
      return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];
    }
    const caps = (ctx.session.session_data.capabilities as CapabilityId[]) || [];
    if (!caps.includes('promo_verification')) {
      return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.unavailable') }];
    }
    try {
      const { getActivePromoEntryCampaigns, renderPromoEntryMessage } = await import('@/lib/promotions/entry');
      const campaigns = await getActivePromoEntryCampaigns(ctx.business.id);
      if (campaigns.length === 0) {
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'menu.no_promotions') }];
      }
      return [{ type: 'text', text: renderPromoEntryMessage(campaigns) }];
    } catch {
      return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic_retry') }];
    }
  },
  async validate(): Promise<ValidationResult> {
    // Any response from the customer after seeing the entry prompt is a promo code attempt.
    // Return valid so next() can route back to select_capability,
    // where the next inbound message will be handled by handlePromoVerification.
    return { valid: true };
  },
  async next() {
    // Return to capability selection — the customer's next message (the actual code)
    // will be handled by handlePromoVerification in the existing-session path.
    return 'select_capability';
  },
};

export const capabilitySelectionFlow: FlowDefinition = {
  type: 'scheduling', // placeholder — this is a pseudo-flow
  steps: [selectCapabilityStep, promoEntryStep, myAccountMenuStep, myBookingsStep, myOrdersStep],
};

export { getFirstStepForCapability };
