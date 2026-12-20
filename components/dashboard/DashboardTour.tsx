'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useDashboard } from './DashboardProvider';
import {
  buildTourStops,
  isTourPageReady,
  placeTourCard,
  recordTourShown,
  shouldAutoStartTour,
  TOUR_PHONE_MAX_WIDTH,
  tourSeenStorageKey,
  visibleTourTarget,
  type TourStop,
} from '@/lib/dashboard-tour';

/**
 * How long to wait for the dashboard home (and its checklist) to finish loading.
 * If it never settles, the tour does not open and is not recorded as shown, so
 * it simply tries again on the next visit.
 */
export const TOUR_START_WAIT_MS = 20000;
const START_POLL_MS = 150;

interface Rect { top: number; left: number; width: number; height: number }

const sameRect = (a: Rect | null, b: Rect | null) =>
  a === b || (!!a && !!b && a.top === b.top && a.left === b.left && a.width === b.width && a.height === b.height);

function visibleRect(el: Element): Rect | null {
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return null; // hidden (e.g. the desktop sidebar on a phone)
  return { top: r.top, left: r.left, width: r.width, height: r.height };
}

/**
 * First-login dashboard tour. Opens once by itself on the dashboard home for a
 * new shop, and again whenever the shop picks "Take the tour" on the Help page
 * (which links to /dashboard?tour=1). Never during admin impersonation.
 */
export function DashboardTour({ startWaitMs = TOUR_START_WAIT_MS }: { startWaitMs?: number } = {}) {
  const { business, isImpersonating } = useDashboard();
  const pathname = usePathname();
  const router = useRouter();
  const [stops, setStops] = useState<TourStop[] | null>(null);
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<Rect | null>(null);
  const [wide, setWide] = useState(false);
  const [cardHeight, setCardHeight] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const returnFocus = useRef<Element | null>(null);

  // Decide whether to open, once the page and its checklist have finished loading.
  useEffect(() => {
    if (isImpersonating || pathname !== '/dashboard') return;
    const restart = new URLSearchParams(window.location.search).get('tour') === '1';
    let seenInThisBrowser = false;
    try { seenInThisBrowser = !!localStorage.getItem(tourSeenStorageKey(business.id)); } catch { /* ignore */ }
    const auto = shouldAutoStartTour({ business, isImpersonating, pathname, seenInThisBrowser });
    if (!restart && !auto) return;

    let cancelled = false;
    const started = Date.now();
    const tryStart = () => {
      if (cancelled) return;
      if (!isTourPageReady(document)) {
        // Still a spinner: keep waiting. Gave up: open nothing and record nothing.
        if (Date.now() - started < startWaitMs) timer = window.setTimeout(tryStart, START_POLL_MS);
        return;
      }
      const found = buildTourStops(document, { phone: window.innerWidth < TOUR_PHONE_MAX_WIDTH });
      if (found.length === 0) return;
      returnFocus.current = document.activeElement;
      setIndex(0);
      setStops(found);
      if (auto) void recordTourShown(business.id);
      if (restart) router.replace('/dashboard');
    };
    let timer = window.setTimeout(tryStart, 0);
    return () => { cancelled = true; window.clearTimeout(timer); };
    // business.id identifies the shop; the rest of business is read once per visit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [business.id, isImpersonating, pathname, startWaitMs]);

  const stop = stops?.[index] ?? null;

  const close = useCallback(() => {
    setStops(null);
    setRect(null);
    const el = returnFocus.current as HTMLElement | null;
    if (el && typeof el.focus === 'function' && document.contains(el)) el.focus();
  }, []);

  // Leaving the dashboard home ends the tour.
  useEffect(() => { if (pathname !== '/dashboard') close(); }, [pathname, close]);

  // Switching shop ends the tour: its stops belong to the shop it opened for.
  // The start check above then runs again for the new shop.
  const shownFor = useRef(business.id);
  useEffect(() => {
    if (shownFor.current !== business.id) { shownFor.current = business.id; close(); }
  }, [business.id, close]);

  // Highlight the current stop, and keep it in place on scroll, resize and when the
  // page's layout shifts (for example a banner appearing above the target).
  useLayoutEffect(() => {
    if (!stop) return;
    const measure = () => {
      setWide(window.innerWidth >= TOUR_PHONE_MAX_WIDTH);
      const next = visibleRect(visibleTourTarget(stop.target));
      setRect(prev => (sameRect(prev, next) ? prev : next));
      const h = dialogRef.current?.getBoundingClientRect().height ?? 0;
      setCardHeight(prev => (prev === h ? prev : h));
    };
    const el = visibleTourTarget(stop.target) as HTMLElement;
    if (typeof el.scrollIntoView === 'function' && visibleRect(el)) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    // Watch added/removed nodes and whether a sidebar section becomes hidden.
    // The highlight's own style changes cannot set off another measurement.
    // Page changes can come in bursts; measure at most once per frame for them.
    let frame = 0;
    const measureSoon = () => {
      if (frame || typeof requestAnimationFrame === 'undefined') { if (!frame) measure(); return; }
      frame = requestAnimationFrame(() => { frame = 0; measure(); });
    };
    const mutations = typeof MutationObserver !== 'undefined' ? new MutationObserver(measureSoon) : null;
    mutations?.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
    const resizes = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    resizes?.observe(el);
    if (el !== stop.target) resizes?.observe(stop.target);
    resizes?.observe(document.body);
    if (dialogRef.current) resizes?.observe(dialogRef.current);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      mutations?.disconnect();
      resizes?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [stop]);

  // Move focus to the stop's title so screen readers read each stop.
  useEffect(() => { if (stop) titleRef.current?.focus(); }, [stop]);

  if (!stops || !stop) return null;

  const last = index === stops.length - 1;
  const pad = 6;
  // On a computer the card sits next to the highlighted part and always stays fully
  // on screen (placeTourCard). On a phone it is a sheet at the bottom, or at the top
  // when the highlighted part is in the bottom half (like the Help button).
  const inBottomHalf = !!rect && rect.top + rect.height / 2 > window.innerHeight / 2;
  const placed = rect && wide
    ? placeTourCard({
        rect, cardHeight: cardHeight || 220, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, gap: pad + 12,
      })
    : null;
  const card = placed ? { top: placed.top, left: placed.left } : null;
  const sheet = inBottomHalf ? 'top-3' : 'bottom-3';

  return (
    <>
      {/* Dim the page and cut out the highlighted part. Clicks pass through. */}
      {rect ? (
        <div
          aria-hidden="true"
          data-testid="tour-highlight"
          className="pointer-events-none fixed z-[60] rounded-xl ring-2 ring-brand transition-all"
          style={{
            top: rect.top - pad, left: rect.left - pad, width: rect.width + pad * 2, height: rect.height + pad * 2,
            boxShadow: '0 0 0 9999px rgba(17, 24, 39, 0.55)',
          }}
        />
      ) : (
        <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-[60] bg-gray-900/55" />
      )}

      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        data-placement={placed ? placed.placement : sheet === 'top-3' ? 'top' : 'bottom'}
        onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}
        className={`fixed z-[61] rounded-2xl border border-gray-200 bg-white p-5 shadow-xl dark:border-gray-700 dark:bg-gray-800 ${
          card ? 'w-[340px]' : `inset-x-3 ${sheet} sm:inset-x-auto sm:left-1/2 sm:w-[380px] sm:-translate-x-1/2`
        }`}
        style={card ?? undefined}
      >
        <p className="text-xs font-medium text-gray-500 dark:text-gray-400">
          Step {index + 1} of {stops.length}
        </p>
        <h2 id={titleId} ref={titleRef} tabIndex={-1} className="mt-1 text-base font-semibold text-gray-900 outline-none dark:text-gray-100">
          {stop.title}
        </h2>
        <p id={bodyId} className="mt-1.5 text-sm text-gray-600 dark:text-gray-300">{stop.body}</p>

        <div className="mt-4 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={close}
            className="min-h-11 rounded-lg px-3 text-sm font-medium text-gray-500 hover:text-gray-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand dark:text-gray-400 dark:hover:text-gray-100"
          >
            Skip tour
          </button>
          <div className="flex gap-2">
            {index > 0 && (
              <button
                type="button"
                onClick={() => setIndex(i => i - 1)}
                className="min-h-11 rounded-lg border border-gray-200 px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
              >
                Back
              </button>
            )}
            <button
              type="button"
              onClick={() => (last ? close() : setIndex(i => i + 1))}
              className="min-h-11 rounded-lg bg-brand px-4 text-sm font-semibold text-white hover:bg-brand-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
            >
              {last ? 'Done' : 'Next'}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
