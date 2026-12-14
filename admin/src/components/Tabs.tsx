import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

export interface TabItem {
  id: string;
  label: ReactNode;
  content: ReactNode;
}

interface TabsProps {
  tabs: TabItem[];
  /** Accessible name for the tab strip, e.g. "Account details". */
  ariaLabel: string;
  /** Id of the tab shown first; defaults to the first tab. */
  defaultTabId?: string;
}

/**
 * Accessible tabbed layout (WAI-ARIA tablist), used to break a long record
 * detail panel into sections instead of one long scroll.
 *
 * Every panel stays mounted; inactive ones are hidden with `hidden`
 * (display:none). Keeping them mounted means data already loaded for the
 * record (financials, capabilities, services…) stays in place when switching
 * tabs — switching changes nothing but which section is on screen.
 *
 * Each tab is an ordinary tab stop (no roving tabindex), so the tab strip sits
 * cleanly inside a focus-trapped panel (the first tab and the panel's own Close
 * button stay the first and last focusables). Arrow keys, Home and End move
 * between tabs and activate them; Enter/Space and click activate the focused
 * tab.
 */
export function Tabs({ tabs, ariaLabel, defaultTabId }: TabsProps) {
  const base = useId();
  const [activeId, setActiveId] = useState(defaultTabId ?? tabs[0]?.id);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // Fall back to the first tab if the active id is no longer present.
  const active = tabs.some(tab => tab.id === activeId) ? activeId : tabs[0]?.id;

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = index;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    setActiveId(tabs[next].id);
    tabRefs.current[next]?.focus();
  };

  return (
    <div>
      <div
        role="tablist"
        aria-label={ariaLabel}
        className="-mx-4 flex gap-1 overflow-x-auto border-b border-gray-200 px-4 sm:-mx-6 sm:px-6 dark:border-gray-700"
      >
        {tabs.map((tab, index) => {
          const selected = tab.id === active;
          return (
            <button
              key={tab.id}
              ref={el => { tabRefs.current[index] = el; }}
              type="button"
              role="tab"
              id={`${base}-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`${base}-panel-${tab.id}`}
              onClick={() => setActiveId(tab.id)}
              onKeyDown={event => onKeyDown(event, index)}
              className={`-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition ${
                selected
                  ? 'border-brand text-brand'
                  : 'border-transparent text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>
      {tabs.map(tab => (
        <div
          key={tab.id}
          role="tabpanel"
          id={`${base}-panel-${tab.id}`}
          aria-labelledby={`${base}-tab-${tab.id}`}
          className={tab.id === active ? 'pt-4' : 'hidden'}
        >
          {tab.content}
        </div>
      ))}
    </div>
  );
}
