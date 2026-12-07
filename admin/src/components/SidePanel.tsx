import { useEffect, useId, useRef, type ReactNode } from 'react';

interface SidePanelProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Record details beside the list (admin redesign F13, S8): the list stays on
 * screen, the panel opens on the right (full width on phones, Q4), Esc or ✕
 * closes it, keyboard focus moves into the panel and stays there (Tab wraps),
 * and on close focus returns to whatever opened it — the row.
 */
export function SidePanel({ open, onClose, title, children }: SidePanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    if (!open) return;
    returnTo.current = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      const panel = panelRef.current;
      if (!panel) return;
      const active = document.activeElement;
      // A dialog or overlay opened on top (step-up code, suspend confirmation)
      // owns the keys: Esc is left to it, and Tab from inside the panel moves
      // into it, so it can always be reached and finished from the keyboard.
      const onTop = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"], .fixed.inset-0')]
        .find(el => el !== panel && !panel.contains(el));
      if (onTop) {
        if (event.key === 'Tab' && (!active || active === document.body || panel.contains(active))) {
          const target = onTop.querySelector<HTMLElement>(FOCUSABLE);
          if (target) { event.preventDefault(); target.focus(); }
        }
        return;
      }
      // Nothing on top: the keys are the panel's, wherever focus is (another
      // row clicked, the search box) — Esc closes, Tab comes back inside.
      if (event.key === 'Escape') { event.preventDefault(); close.current(); return; }
      if (event.key !== 'Tab') return;
      const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (items.length === 0) { event.preventDefault(); panel.focus(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && (active === first || active === panel)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
      else if (!panel.contains(active)) { event.preventDefault(); first.focus(); }
    };
    // Focus returns to the last row (or control) used outside the panel,
    // e.g. another row clicked while the panel was open.
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as HTMLElement | null;
      const panel = panelRef.current;
      if (!target || !panel || panel.contains(target)) return;
      if (target.closest('[aria-modal="true"], .fixed.inset-0')) return;
      returnTo.current = target;
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocusIn);
      // Back to the row (or whatever opened the panel), if it is still on the page.
      const target = returnTo.current;
      if (target && document.contains(target)) target.focus();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l border-gray-200 bg-white shadow-2xl outline-none sm:max-w-2xl dark:border-gray-700 dark:bg-gray-900"
    >
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between border-b border-gray-200 px-4 py-3 sm:px-6 dark:border-gray-700">
          <h3 id={titleId} className="text-lg font-semibold text-gray-900 dark:text-gray-100">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Close panel" className="rounded p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200">
            <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">{children}</div>
        <div className="border-t border-gray-200 px-4 py-3 sm:px-6 dark:border-gray-700">
          <button
            type="button"
            onClick={onClose}
            className="w-full rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
