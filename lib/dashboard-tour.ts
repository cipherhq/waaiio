/**
 * First-login dashboard tour (Owner decisions 2026-12-14: "Short: 5–6 stops",
 * "Skippable, restart from Help").
 *
 * The tour points at things already on the dashboard, marked with a
 * `data-tour` attribute. A stop whose target is not on the page is skipped:
 * the Sidebar only renders links for features the shop has, so a shop without
 * payments gets no "Get paid" stop, and a shop with no products, services,
 * orders or customers link gets no menu stop.
 */

export type TourStopId = 'checklist' | 'menu' | 'shop-link' | 'test-bot' | 'get-paid' | 'help';

export interface TourStop {
  id: TourStopId;
  title: string;
  body: string;
  /** The element to highlight. */
  target: Element;
}

/** businesses.metadata key that records the tour was shown (saved through /api/business/metadata). */
export const TOUR_METADATA_KEY = 'dashboard_tour';
/** Per-browser backup of the same record, so a failed save never shows the tour twice. */
export const tourSeenStorageKey = (businessId: string) => `waaiio_dashboard_tour_seen_${businessId}`;
/** The Help page's "Take the tour" link opens the dashboard with this query. */
export const TOUR_RESTART_HREF = '/dashboard?tour=1';
/**
 * Set by the dashboard home once it and its setup checklist have finished
 * loading. The tour waits for it, so it never starts over a loading spinner.
 */
export const TOUR_READY_SELECTOR = '[data-tour-ready="true"]';
/** Below this width the desktop sidebar is hidden (`hidden md:flex`) and the ☰ menu button shows. */
export const TOUR_PHONE_MAX_WIDTH = 768;

/**
 * Optional sign-up cut-off for the automatic tour. null = every shop, existing
 * ones included, sees it once on its next visit to the dashboard home, then only
 * from Help (Owner decision 2026-12-14, "Every shop, once").
 */
export const TOUR_AUTO_START_FROM: string | null = null;

/** Sidebar links that make up the "menu" stop, in the order they are named. */
export const MENU_TOUR_HREFS = [
  '/dashboard/products',
  '/dashboard/services',
  '/dashboard/appointments-management',
  '/dashboard/orders',
  '/dashboard/customers',
] as const;

/** The `data-tour` value the Sidebar puts on one of its links, if any. */
export function sidebarTourTarget(href: string): string | undefined {
  if ((MENU_TOUR_HREFS as readonly string[]).includes(href)) return 'menu-item';
  if (href === '/dashboard/payouts') return 'get-paid';
  return undefined;
}

/** Has the dashboard home finished loading, so every stop that will appear is on the page? */
export function isTourPageReady(root: ParentNode = document): boolean {
  return !!root.querySelector(TOUR_READY_SELECTOR);
}

interface TourBusiness {
  created_at?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** Should the tour open by itself on this visit? */
export function shouldAutoStartTour(input: {
  business: TourBusiness;
  isImpersonating: boolean;
  pathname: string;
  seenInThisBrowser: boolean;
  autoStartFrom?: string | null;
}): boolean {
  const { business, isImpersonating, pathname, seenInThisBrowser } = input;
  const autoStartFrom = input.autoStartFrom === undefined ? TOUR_AUTO_START_FROM : input.autoStartFrom;
  if (isImpersonating) return false;
  if (pathname !== '/dashboard') return false;
  if (seenInThisBrowser) return false;
  if (business.metadata && business.metadata[TOUR_METADATA_KEY]) return false;
  if (autoStartFrom) {
    const created = business.created_at ? Date.parse(business.created_at) : NaN;
    if (!Number.isFinite(created) || created < Date.parse(autoStartFrom)) return false;
  }
  return true;
}

/** A menu link's name, without any unread-count badge. */
function labelOf(el: Element): string {
  const named = el.querySelector('[data-tour-label]');
  const text = (named ?? el).textContent || '';
  return text.replace(/(^|\s)\d+\+?(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
}

function listWords(words: string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** Highlight a collapsed sidebar section's toggle until its destination is visible. */
export function visibleTourTarget(target: Element): Element {
  const section = target.closest('[data-tour-section][hidden]');
  const toggle = section?.previousElementSibling;
  return toggle && toggle.getAttribute('aria-controls') === section?.id ? toggle : target;
}

/** The stops this shop has, in order, read from what is on the page now. */
export function buildTourStops(root: ParentNode = document, opts: { phone?: boolean } = {}): TourStop[] {
  const stops: TourStop[] = [];
  const one = (name: string) => root.querySelector(`[data-tour="${name}"]`);
  // On a phone the sidebar is hidden, so the menu stops point at the ☰ button instead.
  const menuButton = opts.phone ? one('menu-button') : null;

  const checklist = one('checklist');
  // The checklist hides itself once it is finished or dismissed.
  if (checklist && checklist.childElementCount > 0) {
    stops.push({
      id: 'checklist', target: checklist, title: 'Your setup checklist',
      body: 'Start here. Work through these steps to get your shop ready for customers. Ticked steps are done.',
    });
  }

  const menuItems = Array.from(root.querySelectorAll('[data-tour="menu-item"]'));
  const collapsedMenuItem = menuItems.find(item => visibleTourTarget(item) !== item);
  if (menuItems.length > 0 && menuButton) {
    stops.push({
      id: 'menu', target: menuButton, title: 'Your menu',
      body: 'Tap ☰ to open the menu. Everything for your shop is there. Expand collapsed sections to see their links.',
    });
  } else if (menuItems.length > 0) {
    const names = Array.from(new Set(menuItems.map(labelOf).filter(Boolean)));
    stops.push({
      id: 'menu', target: collapsedMenuItem ?? menuItems[0], title: 'Your menu',
      body: `Use the menu to manage your shop. ${names.length ? `${listWords(names)} ${names.length === 1 ? 'is' : 'are'} where you'll spend most of your time.` : ''}${collapsedMenuItem ? ' Expand collapsed sections to see their links.' : ''}`.trim(),
    });
  }

  const shopLink = one('shop-link');
  if (shopLink) {
    stops.push({
      id: 'shop-link', target: shopLink, title: 'Get your shop link',
      body: 'Copy your WhatsApp shop link and share it on your status, social media or with customers. It opens a chat with your bot.',
    });
  }

  const testBot = one('test-bot');
  if (testBot) {
    stops.push({
      id: 'test-bot', target: testBot, title: 'Test your bot',
      body: 'Open your shop link on your phone and send a message, just like a customer would, to see how your bot replies.',
    });
  }

  const getPaid = one('get-paid');
  const payoutSection = getPaid?.closest('[data-tour-section]')?.getAttribute('data-tour-section');
  const payoutSectionHint = payoutSection ? ` Expand ${payoutSection} if needed.` : '';
  if (getPaid && menuButton) {
    stops.push({
      id: 'get-paid', target: menuButton, title: 'Get paid',
      body: `Open the menu ☰, then ${labelOf(getPaid) || 'Payouts'}, to set up your payout details.${payoutSectionHint}`,
    });
  } else if (getPaid) {
    stops.push({
      id: 'get-paid', target: getPaid, title: 'Get paid',
      body: `${visibleTourTarget(getPaid) !== getPaid && payoutSection ? `Find ${labelOf(getPaid) || 'Payouts'} in ${payoutSection}.${payoutSectionHint} ` : ''}Set up your payout details here so you receive the money customers pay you.`,
    });
  }

  const help = one('help');
  if (help) {
    stops.push({
      id: 'help', target: help, title: 'Help is here',
      body: 'Tap this button on any page for help with that page. You can take this tour again from the Help page.',
    });
  }

  return stops;
}

/**
 * Records that the tour was shown, on the server and in this browser. Never throws.
 * Resolves true only when the server saved it (a 2xx reply); the browser record
 * is kept either way, so a failed save never shows the tour twice here.
 */
export async function recordTourShown(businessId: string, now: Date = new Date()): Promise<boolean> {
  try { localStorage.setItem(tourSeenStorageKey(businessId), now.toISOString()); } catch { /* private mode */ }
  try {
    const res = await fetch('/api/business/metadata', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ business_id: businessId, set: { [TOUR_METADATA_KEY]: { shown_at: now.toISOString() } } }),
    });
    return !!res && res.ok;
  } catch {
    return false; // the browser record still stops a repeat here
  }
}

export interface TourRect { top: number; left: number; width: number; height: number }
export type TourCardPlacement = 'below' | 'above' | 'pinned';

/** Desktop tour card width (matches `w-[340px]`). */
export const TOUR_CARD_WIDTH = 340;
const SCREEN_MARGIN = 12;
/** Room kept clear at the bottom-right for the Help button (fixed bottom-6 right-4, 40px). */
const HELP_BUTTON_CLEARANCE = 16 + 40 + 12;

/**
 * Where the desktop tour card goes, so all of it (with Next and Skip) stays on
 * screen. Below the highlighted part if it fits, else above it; if neither fits
 * (a target taller than the screen, like a long setup checklist), it is pinned to
 * the bottom of the screen, kept clear of the Help button.
 */
export function placeTourCard(input: { rect: TourRect; cardHeight: number; viewportWidth: number; viewportHeight: number; gap?: number }): {
  top: number; left: number; placement: TourCardPlacement;
} {
  const { rect, viewportWidth: vw, viewportHeight: vh } = input;
  const gap = input.gap ?? 18;
  const h = Math.max(0, input.cardHeight);
  const fitsBelow = rect.top + rect.height + gap + h <= vh - SCREEN_MARGIN;
  const fitsAbove = rect.top - gap - h >= SCREEN_MARGIN;
  let placement: TourCardPlacement;
  let top: number;
  if (fitsBelow) { placement = 'below'; top = rect.top + rect.height + gap; }
  else if (fitsAbove) { placement = 'above'; top = rect.top - gap - h; }
  else { placement = 'pinned'; top = vh - SCREEN_MARGIN - h; }
  top = Math.max(SCREEN_MARGIN, Math.min(top, vh - SCREEN_MARGIN - h));
  const maxLeft = placement === 'pinned'
    ? vw - TOUR_CARD_WIDTH - HELP_BUTTON_CLEARANCE
    : vw - TOUR_CARD_WIDTH - SCREEN_MARGIN;
  const left = Math.max(SCREEN_MARGIN, Math.min(rect.left, maxLeft));
  return { top, left, placement };
}
