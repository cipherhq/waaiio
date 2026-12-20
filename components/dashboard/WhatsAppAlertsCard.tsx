'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { PhoneInput } from '@/components/auth/PhoneInput';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { AlertConfirmationLink, safeAlertConfirmationLink } from './AlertConfirmationLink';
import { formatAlertPrice } from '@/lib/merchant-notifications/types';

/**
 * #1193 slice 2: the owner's paid WhatsApp alerts in Settings. The server is the authority for
 * switching on (tick + exact live price, S9) and off (Q18: stops every number).
 * Wording: W1, W2, W8 (server), W9, W10, W12, W13, W14, W15, W16, W17, W18.
 */
type Price = { cost_minor: number; currency: string; gate_on: boolean };
type Status = {
  enabled: boolean; available: boolean; price: Price | null; paused: boolean;
  owner: { id?: string; address: string; confirmed: boolean; stopped: boolean } | null;
  agreement: { price_minor: number; currency: string } | null;
  price_change: { direction: 'up' | 'down'; old_minor: number; new_minor: number } | null;
  stats: { sent_this_month: number; charged_minor: number; balance_minor: number };
  legacy: { number: string } | null; default_number: string | null;
  active_whatsapp_numbers?: number;
};
const endpoint = '/api/settings/whatsapp-alerts';
const buttonClass = 'rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-800';

async function call(path: string, method = 'GET', body?: unknown) {
  const response = await fetch(path, {
    method, credentials: 'same-origin', cache: 'no-store',
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : 'WhatsApp alerts could not be updated. Please try again.');
  return data;
}

export function WhatsAppAlertsCard(props: { businessId: string; businessName: string; countryCode?: string }) {
  return <OwnerAlertsCard key={props.businessId} {...props} />;
}

function OwnerAlertsCard({ businessId, businessName, countryCode }: { businessId: string; businessName: string; countryCode?: string }) {
  const prefix = useId();
  const alive = useRef(true);
  const busyRef = useRef(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [number, setNumber] = useState('');
  // The tick is stored with the price shown when it was ticked (S9) and only counts while it is live.
  const [agreedAt, setAgreedAt] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [link, setLink] = useState<{ url: string; address: string; expiresAt?: string; retickedStopped?: boolean } | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await call(`${endpoint}?business_id=${encodeURIComponent(businessId)}`) as Status;
      if (!alive.current) return;
      setStatus(data);
      if (data.owner?.confirmed) { setLink(null); setCopied(false); }
      setNumber(current => current || data.legacy?.number || data.owner?.address || data.default_number || '');
      setError('');
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : 'WhatsApp alerts could not be loaded.');
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [businessId]);

  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; }; }, [load]);
  const priceKey = status?.price ? `${status.price.currency}:${status.price.cost_minor}` : '';
  const agreed = !!priceKey && agreedAt === priceKey;
  const setAgreed = (value: boolean) => setAgreedAt(value ? priceKey : null);

  async function act(operation: () => Promise<void>) {
    if (busyRef.current) return; // a double click makes one request (one agreement)
    busyRef.current = true; setBusy(true); setError('');
    try { await operation(); }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : 'Please try again.'); }
    finally { busyRef.current = false; if (alive.current) setBusy(false); }
  }

  const switchOn = () => act(async () => {
    if (!status?.price || !agreed || !number.trim()) return;
    // Older settings stored formatted international numbers. Associate the
    // invitation with the same canonical address used by the enrollment API.
    const parsed = parsePhoneNumberFromString(number.trim());
    if (!parsed?.isValid()) throw new Error('Enter a valid international phone number.');
    const address = parsed.number;
    const data = await call(endpoint, 'POST', { business_id: businessId, action: 'on', number: address, agreed,
      price_minor: status.price.cost_minor, currency: status.price.currency });
    if (!alive.current) return;
    const url = safeAlertConfirmationLink(data.invitation?.url);
    setLink(url ? { url, address, expiresAt: data.invitation?.expires_at, retickedStopped: status.owner?.stopped === true && status.owner.address === address } : null); setCopied(false); setAgreed(false); setEditing(false);
    await load();
  });
  const resume = () => act(async () => {
    await call(endpoint, 'POST', { business_id: businessId, action: 'resume' });
    if (alive.current) await load();
  });
  // F7: an unconfirmed owner number can get a new WhatsApp confirmation link at any time.
  const newLink = () => act(async () => {
    if (!status?.owner?.id) return;
    const data = await call('/api/settings/merchant-notifications/enrollment', 'POST', { business_id: businessId, id: status.owner.id });
    const url = safeAlertConfirmationLink(data.url);
    if (!url) throw new Error('The confirmation link could not be created. Please try again.');
    if (alive.current) { setLink({ url, address: status.owner.address, expiresAt: data.expires_at }); setCopied(false); }
  });
  const switchOff = () => act(async () => {
    await call(endpoint, 'POST', { business_id: businessId, action: 'off' });
    if (alive.current) { setLink(null); await load(); }
  });

  if (loading) return <p className="text-sm text-gray-500">Loading WhatsApp alerts...</p>;
  const price = status?.price ? formatAlertPrice(status.price.cost_minor, status.price.currency) : null;
  const unavailable = !status?.enabled || !status.available || !price;
  const priceUp = status?.price_change?.direction === 'up';
  const on = !!status?.owner && !!status.agreement && !status.paused && !priceUp;
  const showForm = !unavailable && (!on || editing);
  const currentLink = link?.address === status?.owner?.address ? link : null;
  // STOP remains recorded until the recipient consumes the new invitation.
  // Display that new invitation only after the explicit re-tick in this form.
  const pendingLink = currentLink && !status?.owner?.confirmed && (!status?.owner?.stopped || currentLink.retickedStopped) ? currentLink : null;

  return (
    <section aria-label="WhatsApp alerts" className="rounded-xl border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-700/30">
      <p className="text-sm font-medium text-gray-900 dark:text-gray-100">WhatsApp alerts</p>
      {unavailable ? (
        <p className="mt-1 text-xs text-gray-500">WhatsApp alerts aren&apos;t available for your business right now. You&apos;ll keep getting alerts by email.</p>
      ) : (
        <p className="mt-1 text-xs text-gray-500">Get a WhatsApp message for every new order, booking and payment. {price} per alert from your messaging balance.</p>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}

      {!unavailable && status?.legacy && !status.owner && !editing && (
        <div role="status" className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
          <p>WhatsApp alerts now cost {price} each from your messaging balance. Confirm to keep getting them on {status.legacy.number}. Until you confirm, we&apos;ll only send alerts by email.</p>
          <button type="button" className={`${buttonClass} mt-2`} onClick={() => { setNumber(status.legacy!.number); setEditing(true); }}>Confirm WhatsApp alerts</button>
        </div>
      )}
      {!unavailable && priceUp && status?.agreement && (
        <div role="status" className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
          <p>The price of a WhatsApp alert has gone up from {formatAlertPrice(status.price_change!.old_minor, status.agreement.currency)} to {price}. We&apos;ve paused WhatsApp alerts for {businessName} until you confirm the new price. Email alerts are still on.</p>
        </div>
      )}
      {!unavailable && status?.price_change?.direction === 'down' && status.agreement && (
        <p className="mt-3 text-xs text-green-700 dark:text-green-400">Good news: WhatsApp alerts now cost {price} each (was {formatAlertPrice(status.price_change.old_minor, status.agreement.currency)}).</p>
      )}

      {!unavailable && on && !editing && status?.owner && (
        <div className="mt-3 space-y-2">
          {status.owner.stopped ? (
            <p className="text-xs text-amber-700">{status.owner.address}: Stopped — they replied STOP</p>
          ) : status.owner.confirmed ? (
            <p className="text-xs text-gray-700 dark:text-gray-300">WhatsApp alerts are on for {status.owner.address}. Each alert costs {price} from your messaging balance.</p>
          ) : (
            <p className="text-xs text-gray-700 dark:text-gray-300">Confirm {status.owner.address} on WhatsApp to start your alerts.</p>
          )}
          {pendingLink && (
            <AlertConfirmationLink url={pendingLink.url} expiresAt={pendingLink.expiresAt} label={status.owner.address} onCopy={() => void act(async () => {
              await navigator.clipboard.writeText(pendingLink.url);
              if (alive.current) setCopied(true);
            })} />
          )}
          {copied && pendingLink && <p role="status" className="text-xs text-green-700">Confirmation link copied. Share it privately with the recipient.</p>}
          {/* An idle STOPped number must re-tick through Change number. */}
          {!status.owner.confirmed && !status.owner.stopped && status.owner.id && (
            <button type="button" className={buttonClass} disabled={busy} onClick={() => void newLink()}>{currentLink ? 'Renew confirmation link' : 'Get a new confirmation link'}</button>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonClass} disabled={busy} onClick={() => { setNumber(status.owner!.address); setEditing(true); }}>Change number</button>
            <button type="button" className={buttonClass} disabled={busy} onClick={() => void switchOff()}>Turn off WhatsApp alerts</button>
          </div>
        </div>
      )}

      {/* F13 / W9: business-wide, also for staff-only or switched-off businesses. */}
      {!unavailable && status?.price && (on || (status.active_whatsapp_numbers ?? 0) > 0 || status.stats.charged_minor > 0) && (
        <p className="mt-2 text-xs text-gray-500">
          {status.stats.sent_this_month} WhatsApp alerts this month · {formatAlertPrice(status.stats.charged_minor, status.price.currency)} charged · Balance {formatAlertPrice(status.stats.balance_minor, status.price.currency)} · <a href="/dashboard/billing" className="font-medium text-brand underline">Top up</a>
        </p>
      )}
      {(unavailable || (!on && !editing)) && (status?.active_whatsapp_numbers ?? 0) > 0 && !(unavailable && status?.paused) && (
        <div className="mt-3 flex flex-wrap gap-2">
          {/* Q18: one switch for everyone, also when only staff numbers are set up, and while alerts
              are temporarily unavailable (switching off is always allowed; resuming is not). */}
          {status?.paused && !unavailable
            ? <button type="button" className={buttonClass} disabled={busy} onClick={() => void resume()}>Turn WhatsApp alerts back on for your team</button>
            : <button type="button" className={buttonClass} disabled={busy} onClick={() => void switchOff()}>Turn off WhatsApp alerts for everyone</button>}
        </div>
      )}

      {showForm && (
        <form className="mt-3 space-y-3" onSubmit={event => { event.preventDefault(); void switchOn(); }}>
          {status?.paused && <p className="text-xs text-gray-600 dark:text-gray-400">WhatsApp alerts are off for everyone on your team. Turn them back on below; your team&apos;s numbers stay in the list.</p>}
          <div>
            <label htmlFor={`${prefix}-number`} className="text-xs font-medium text-gray-700 dark:text-gray-300">Your personal WhatsApp number</label>
            <div className="mt-1"><PhoneInput inputId={`${prefix}-number`} value={number} onChange={value => { setNumber(value); setAgreed(false); }} countryCode={countryCode} disabled={busy} international /></div>
            <p className="mt-1 text-[11px] text-gray-400">Select the country code and enter your personal number. Use your own phone, not your bot number.</p>
          </div>
          <p className="text-xs text-gray-700 dark:text-gray-300">Each WhatsApp alert costs {price} and comes from your messaging balance. Alerts come from the Waaiio WhatsApp number. Keep your balance topped up so alerts keep coming. Email alerts stay free.</p>
          {status?.price && !status.price.gate_on && <p className="text-xs text-gray-500">Not charged yet — charging starts when messaging billing is switched on.</p>}
          <label className="flex items-start gap-2 text-xs text-gray-700 dark:text-gray-300">
            <input type="checkbox" checked={agreed} onChange={event => setAgreed(event.target.checked)} className="mt-0.5" />
            <span>I agree to pay {price} per WhatsApp alert from my messaging balance, and I agree to receive WhatsApp alerts from Waaiio about new orders, bookings and payments for {businessName} on {number.trim() || 'this number'}. Reply STOP to any alert to stop them.</span>
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={!agreed || !number.trim() || busy} className="rounded-lg bg-whatsapp px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
              {priceUp ? 'Confirm new price' : 'Turn on WhatsApp alerts'}
            </button>
            {editing && <button type="button" className={buttonClass} onClick={() => { setEditing(false); setAgreed(false); }}>Cancel</button>}
          </div>
        </form>
      )}
    </section>
  );
}
