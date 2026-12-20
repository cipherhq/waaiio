'use client';

import { useEffect, useRef, useState } from 'react';
import { WhatsAppAlertsCard } from '@/components/dashboard/WhatsAppAlertsCard';
import { formatAlertPrice } from '@/lib/merchant-notifications/types';

/**
 * #1193 F23 / W6: optional "Get told about new orders" step after the details step. Email alerts
 * are already on (free). "Turn on WhatsApp alerts" opens the same server-checked card as Settings;
 * "Email only" records the choice on the server (checklist item done); "Skip for now" leaves the
 * checklist item open. Nothing here blocks sign-up.
 */
export function StepAlerts({ businessId, businessName, countryCode, onDone }: { businessId: string; businessName: string; countryCode?: string; onDone: () => void }) {
  const [price, setPrice] = useState<string | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [showWhatsApp, setShowWhatsApp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const continueRef = useRef<HTMLButtonElement>(null);

  // The "Turn on" button disappears when the card opens, so keep keyboard focus in the step.
  useEffect(() => { if (showWhatsApp) continueRef.current?.focus(); }, [showWhatsApp]);

  useEffect(() => {
    let alive = true;
    fetch(`/api/settings/whatsapp-alerts?business_id=${encodeURIComponent(businessId)}`, { credentials: 'same-origin', cache: 'no-store' })
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (!alive) return;
        const ok = data?.available === true && data?.price && Number.isSafeInteger(data.price.cost_minor);
        setAvailable(!!ok);
        setPrice(ok ? formatAlertPrice(data.price.cost_minor, data.price.currency) : null);
      })
      .catch(() => { if (alive) setAvailable(false); });
    return () => { alive = false; };
  }, [businessId]);

  async function emailOnly() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const res = await fetch('/api/onboarding/checklist', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ business_id: businessId, item: 'alerts', action: 'email_only' }),
      });
      if (!res.ok) throw new Error('save');
      onDone();
    } catch {
      setError('Your choice could not be saved. You can set up alerts later from your dashboard.');
    } finally {
      setBusy(false);
    }
  }

  const button = 'rounded-xl border border-gray-300 px-5 py-3 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50';
  return (
    <section aria-label="Get told about new orders">
      <h2 className="text-xl font-bold text-gray-900">Get told about new orders</h2>
      <p className="mt-2 text-sm text-gray-600">
        We&apos;ll email you every new order, booking and payment — free.
        {available && price && <> Want WhatsApp alerts too? They come from the Waaiio WhatsApp number and cost {price} each from your messaging balance.</>}
      </p>
      {available === false && <p className="mt-2 text-sm text-gray-500">WhatsApp alerts aren&apos;t available for your business right now. You&apos;ll keep getting alerts by email.</p>}
      {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}

      {showWhatsApp ? (
        <div className="mt-4 space-y-4">
          <WhatsAppAlertsCard businessId={businessId} businessName={businessName} countryCode={countryCode} />
          <button ref={continueRef} type="button" onClick={onDone} className="w-full rounded-xl bg-brand py-3.5 text-sm font-bold text-white hover:bg-brand-600">Continue</button>
        </div>
      ) : (
        <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          {available && <button type="button" onClick={() => setShowWhatsApp(true)} disabled={busy} className="rounded-xl bg-whatsapp px-5 py-3 text-sm font-semibold text-white disabled:opacity-50">Turn on WhatsApp alerts</button>}
          <button type="button" onClick={() => void emailOnly()} disabled={busy} className={button}>Email only</button>
          <button type="button" onClick={onDone} disabled={busy} className={button}>Skip for now</button>
        </div>
      )}
    </section>
  );
}
