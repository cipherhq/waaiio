'use client';

import { useEffect, useState } from 'react';

/**
 * The bell polls this same route every 60 seconds. When one of its later checks
 * succeeds, the banner — which fetches once on mount and is mounted in the
 * layout, so it survives client-side navigation — would otherwise keep saying
 * "Couldn't check just now" until a full reload, long after it was true.
 *
 * Reuses the refresh shape of FormsMissingBanner: the notifier lives beside the
 * banner that listens for it. This adds no timer of its own (Owner decision
 * 2026-12-25: no new retry timer); it rides on the bell's existing poll.
 */
const RECOVERED_EVENT = 'waaiio:alerts-recovered';

/** Called by the bell when a check succeeds after an earlier one failed. */
export function alertsRecovered(): void {
  window.dispatchEvent(new Event(RECOVERED_EVENT));
}

interface Alert {
  id: string;
  type: string;
  severity: string;
  title: string;
  message: string;
  is_read: boolean;
  created_at: string;
}

export function AlertBanner() {
  const [alerts, setAlerts] = useState<Alert[]>([]);
  const [expanded, setExpanded] = useState(false);
  /**
   * The shop's alerts could not be checked. The Owner chose to show this on the
   * banner as well as the bell (2026-12-25), knowing it is the most visible
   * surface, so that a failed check is not mistaken for a quiet day.
   *
   * Set ONLY by a 503 from the route. A signed-out owner (401) and an owner with
   * no shop (200 and an empty list) must never raise this banner: the Owner
   * accepted a banner for a failed check, not for the ordinary cases.
   */
  const [couldNotCheck, setCouldNotCheck] = useState(false);
  /** A dismiss the server did not accept. */
  const [saveFailed, setSaveFailed] = useState(false);

  useEffect(() => {
    const check = () => {
      fetch('/api/dashboard/alerts?page=1')
        .then(
          r => {
            if (r.status === 503) {
              setCouldNotCheck(true);
              return null;
            }
            // Without this check an error body flowed into the list below, where
            // `data.alerts || []` turned it into a reassuring empty banner.
            if (!r.ok) return null;
            return r.json();
          },
          // Attached to the request itself, not to the whole chain: a request
          // that never arrived is a failed check, but a throw further down
          // (dedup, a malformed success body) must not raise the loudest band
          // in the product. Those land in the trailing catch instead.
          () => {
            setCouldNotCheck(true);
            return null;
          },
        )
        .then(data => {
          if (!data) return;
          const unread = (data.alerts || []).filter((a: Alert) => !a.is_read);
          // Deduplicate by message — keep only the latest per unique message
          const seen = new Map<string, Alert>();
          for (const a of unread) {
            const key = a.message.replace(/\d+/g, '').trim(); // Normalize numbers for dedup
            if (!seen.has(key) || new Date(a.created_at) > new Date(seen.get(key)!.created_at)) {
              seen.set(key, a);
            }
          }
          // A check that worked clears an earlier failure, so the band goes.
          setCouldNotCheck(false);
          setAlerts(Array.from(seen.values()).slice(0, 5));
        })
        .catch(() => {});
    };
    check();
    window.addEventListener(RECOVERED_EVENT, check);
    return () => window.removeEventListener(RECOVERED_EVENT, check);
  }, []);

  if (alerts.length === 0 && couldNotCheck) {
    return (
      <div role="status" className="border-b border-gray-200 bg-gray-50 px-4 py-2.5">
        <div className="mx-auto max-w-6xl">
          <div className="flex items-center gap-2">
            <svg aria-hidden="true" className="h-5 w-5 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
            </svg>
            <span className="text-sm font-semibold text-gray-700">Couldn&apos;t check just now</span>
            <span className="text-xs text-gray-500">We&apos;ll try again in a moment.</span>
          </div>
        </div>
      </div>
    );
  }

  if (alerts.length === 0) return null;

  const criticalCount = alerts.filter(a => a.severity === 'critical').length;
  const bgColor = criticalCount > 0 ? 'bg-red-50 border-red-200' : 'bg-amber-50 border-amber-200';
  const iconColor = criticalCount > 0 ? 'text-red-500' : 'text-amber-500';
  const textColor = criticalCount > 0 ? 'text-red-900' : 'text-amber-900';

  async function markAsRead(ids: string[]) {
    try {
      const res = await fetch('/api/dashboard/alerts', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertIds: ids }),
      });
      // The alert stays on screen when the server refused it. Removing it
      // regardless made a failed dismiss look exactly like a successful one.
      if (!res.ok) {
        setSaveFailed(true);
        return;
      }
      setSaveFailed(false);
      setAlerts(prev => prev.filter(a => !ids.includes(a.id)));
    } catch {
      setSaveFailed(true);
    }
  }

  return (
    <div className={`border-b ${bgColor} px-4 py-2.5`}>
      <div className="mx-auto max-w-6xl">
        <div className="flex items-center justify-between">
          <button
            onClick={() => setExpanded(!expanded)}
            className="flex items-center gap-2"
          >
            <svg aria-hidden="true" className={`h-5 w-5 ${iconColor}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
            </svg>
            <span className={`text-sm font-semibold ${textColor}`}>
              {alerts.length} unread alert{alerts.length !== 1 ? 's' : ''}
            </span>
            <svg aria-hidden="true" className={`h-4 w-4 ${textColor} transition ${expanded ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
            </svg>
          </button>
          <button
            onClick={() => markAsRead(alerts.map(a => a.id))}
            className="text-xs font-medium text-gray-500 hover:text-gray-700 transition"
          >
            Dismiss all
          </button>
        </div>

        {saveFailed && (
          <p role="alert" className="mt-1 text-xs text-gray-600">Couldn&apos;t save that just now. We&apos;ll try again.</p>
        )}

        {expanded && (
          <div className="mt-3 space-y-2">
            {alerts.map(alert => (
              <div key={alert.id} className="flex items-start justify-between rounded-lg bg-white p-3 shadow-sm">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                      alert.severity === 'critical' ? 'bg-red-100 text-red-700' :
                      alert.severity === 'warning' ? 'bg-yellow-100 text-yellow-700' :
                      'bg-blue-100 text-blue-700'
                    }`}>
                      {alert.severity}
                    </span>
                    <span className="text-sm font-semibold text-gray-900">{alert.title}</span>
                  </div>
                  <p className="mt-0.5 text-xs text-gray-600">{alert.message}</p>
                  <p className="mt-0.5 text-[10px] text-gray-400">
                    {new Date(alert.created_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
                  </p>
                </div>
                <button
                  onClick={() => markAsRead([alert.id])}
                  className="ml-2 shrink-0 text-gray-400 hover:text-gray-600"
                >
                  <svg aria-hidden="true" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
