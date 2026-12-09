/**
 * Fair-use WhatsApp replies for one shop (M598/M602; r4.2 Q10, §18, R-A2): this month's counts, never-counted
 * replies by purpose, config faults, free-reply top-up and the shop's extra-reply price.
 * Admin only (the Businesses page is admin-only); the server checks the role again, and each change needs a step-up the database consumes.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { fmtDate } from '@/lib/formatters';

type Status = {
  active: boolean; pays_meta_itself: boolean; plan?: string; trial?: boolean; used?: number; included?: number; topup?: number;
  exempt_count?: number; over_limit_count?: number; grace_count?: number; grace_cap?: number;
  currency?: string | null; price_minor?: number; price_source?: string; credit_minor?: number; soft?: boolean; level?: string;
};
type Override = {
  id: string; currency_code: string; rate_minor: number; reason: string; starts_at: string; ends_at: string;
  created_at: string; removed_at: string | null; removed_reason: string | null;
};
type View = {
  status: Status | null; exemptByPurpose: Record<string, number>; overrides: Override[];
  alerts: { kind: string; country_code: string; words: string }[];
};

export const REPLY_PANEL_ROLES = ['admin'];

/** The database trims exactly these (btrim with ASCII spaces and controls); the step-up is bound to the trimmed text. */
const trimReason = (s: string) => s.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '');
/** Whole seconds, UTC: the form the database binds the price step-up to. */
const wholeSeconds = (d: Date) => new Date(Math.floor(d.getTime() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const money = (minor: number | undefined, currency: string | null | undefined) =>
  currency ? `${currency} ${((minor ?? 0) / 100).toFixed(2)}` : '—';

export function ReplyFairUsePanel({ businessId, businessName, role }: { businessId: string; businessName: string; role?: string }) {
  const allowed = !!role && REPLY_PANEL_ROLES.includes(role);
  const stepUp = useStepUp();
  const callbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [replies, setReplies] = useState('');
  const [topupReason, setTopupReason] = useState('');
  const [price, setPrice] = useState('');
  const [priceEnd, setPriceEnd] = useState('');
  const [priceReason, setPriceReason] = useState('');
  const [removeReason, setRemoveReason] = useState('');

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const res = await adminApiGet(`/api/admin/businesses/${businessId}/replies`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setLoadError(data.error || 'Could not load replies.'); return; }
      // Read only the expected shape; anything else shows as nothing rather than breaking the side panel.
      setView({
        status: data && typeof data.status === 'object' ? data.status as Status | null : null,
        exemptByPurpose: data && data.exemptByPurpose && typeof data.exemptByPurpose === 'object' ? data.exemptByPurpose : {},
        overrides: Array.isArray(data?.overrides) ? data.overrides : [],
        alerts: Array.isArray(data?.alerts) ? data.alerts : [],
      });
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load replies.');
    }
  }, [businessId]);

  useEffect(() => { if (allowed) void load(); }, [allowed, load]);

  if (!allowed) return null;

  /** Runs one change behind a step-up; the route's answer (or refusal) is shown as it is. */
  async function change(actionType: string, targetId: string, params: Record<string, unknown>, description: string,
    path: string, body: Record<string, unknown>) {
    setMessage('');
    setBusy(true);
    const onAuthorized = async (stepUpId: string) => {
      callbackRef.current = null;
      try {
        const res = await adminApiFetch(path, { ...body, stepUpId });
        const data = await res.json().catch(() => ({}));
        setMessage(res.ok ? 'Saved.' : data.error || 'Not saved. Please try again.');
        if (res.ok) await load();
      } catch {
        setMessage('Not saved. Please try again.');
      } finally {
        setBusy(false);
      }
    };
    callbackRef.current = onAuthorized;
    try {
      await stepUp.execute({ actionType, targetId, params, description, onAuthorized });
    } catch (err) {
      callbackRef.current = null;
      setBusy(false);
      setMessage(err instanceof Error ? err.message : 'Authorization failed');
      stepUp.reset();
    }
  }

  function addTopup() {
    const n = Number(replies);
    const reason = trimReason(topupReason);
    if (!Number.isInteger(n) || n < 1 || n > 600) { setMessage('Enter between 1 and 600 free replies.'); return; }
    if (reason.length < 10) { setMessage('Enter a reason of 10 to 500 characters.'); return; }
    void change('reply_topup', businessId, { reason, replies: n },
      `Give ${businessName} ${n} extra free replies this month: ${reason}`,
      `/api/admin/businesses/${businessId}/replies/topup`, { replies: n, reason });
  }

  function setShopPrice() {
    const currency = view?.status?.currency;
    const rateMinor = Math.round(Number(price) * 100);
    const reason = trimReason(priceReason);
    if (!currency) { setMessage("This shop has no billing currency."); return; }
    if (price.trim() === '' || !Number.isFinite(rateMinor) || rateMinor < 0) { setMessage('Enter a price of 0 or more.'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(priceEnd)) { setMessage('Enter an end date.'); return; }
    if (reason.length < 10) { setMessage('Enter a reason of 10 to 500 characters.'); return; }
    const startsAt = wholeSeconds(new Date());
    const endsAt = wholeSeconds(new Date(`${priceEnd}T00:00:00Z`));
    void change('reply_rate_set', businessId,
      { currency, ends_at: endsAt, rate_minor: rateMinor, reason, starts_at: startsAt },
      `Set ${businessName}'s extra-reply price to ${money(rateMinor, currency)} until ${priceEnd}: ${reason}`,
      `/api/admin/businesses/${businessId}/replies/price`, { currency, rateMinor, reason, startsAt, endsAt });
  }

  function removePrice(o: Override) {
    const reason = trimReason(removeReason);
    if (reason.length < 10) { setMessage('Enter a reason of 10 to 500 characters to remove the price.'); return; }
    void change('reply_rate_remove', o.id, { reason },
      `Remove ${businessName}'s extra-reply price ${money(o.rate_minor, o.currency_code)}: ${reason}`,
      `/api/admin/reply-prices/${o.id}/remove`, { reason });
  }

  const st = view?.status;
  const active = view?.overrides.find(o => !o.removed_at);

  return (
    <section aria-labelledby="reply-fair-use-title" className="mt-6 border-t border-gray-200 pt-4">
      <h3 id="reply-fair-use-title" className="text-sm font-semibold text-gray-900">WhatsApp replies (fair use)</h3>
      {loadError && <p role="alert" className="mt-2 text-sm text-red-600">{loadError}</p>}
      {message && <p role="status" className="mt-2 text-sm text-gray-700">{message}</p>}
      {view && (
        <div className="mt-2 space-y-3 text-sm">
          {!st?.active ? (
            <p className="text-gray-600">{st?.pays_meta_itself ? 'This shop pays Meta itself: replies are never counted.' : 'Counting is not on for this shop.'}</p>
          ) : (
            <ul className="space-y-1 text-gray-700">
              <li>Used {st.used} of {st.included} free replies ({st.plan}{st.trial ? ', trial' : ''}{st.soft ? ', first month: nothing charged' : ''}); admin top-up {st.topup}</li>
              <li>Over the limit {st.over_limit_count}; grace {st.grace_count} of {st.grace_cap}; never counted {st.exempt_count}</li>
              <li>Extra-reply price {money(st.price_minor, st.currency)} ({st.price_source}); messaging credit {money(st.credit_minor, st.currency)}; level {st.level}</li>
            </ul>
          )}
          {Object.keys(view.exemptByPurpose).length > 0 && (
            <p className="text-gray-700">Never counted by purpose: {Object.entries(view.exemptByPurpose).map(([k, n]) => `${k} ${n}`).join(', ')}</p>
          )}
          {view.alerts.map(a => (
            <p key={`${a.kind}-${a.country_code}`} role="alert" className="text-amber-700">{a.words}</p>
          ))}

          <fieldset className="space-y-2" disabled={busy}>
            <legend className="font-medium text-gray-900">Extra free replies this month</legend>
            <input aria-label="Free replies (1 to 600)" type="number" min={1} max={600} value={replies}
              onChange={e => setReplies(e.target.value)} className="w-28 rounded border px-2 py-1" />
            <input aria-label="Top-up reason" value={topupReason} onChange={e => setTopupReason(e.target.value)}
              placeholder="Reason (10 to 500 characters)" className="w-full rounded border px-2 py-1" />
            <button type="button" onClick={addTopup} className="rounded bg-brand px-3 py-1 text-white">Add free replies</button>
          </fieldset>

          <fieldset className="space-y-2" disabled={busy || !st?.currency}>
            <legend className="font-medium text-gray-900">Shop extra-reply price{st?.currency ? ` (${st.currency})` : ''}</legend>
            <input aria-label="Price per extra reply" type="number" min={0} step="0.01" value={price}
              onChange={e => setPrice(e.target.value)} className="w-28 rounded border px-2 py-1" />
            <input aria-label="Price end date" type="date" value={priceEnd} onChange={e => setPriceEnd(e.target.value)}
              className="rounded border px-2 py-1" />
            <input aria-label="Price reason" value={priceReason} onChange={e => setPriceReason(e.target.value)}
              placeholder="Reason (10 to 500 characters)" className="w-full rounded border px-2 py-1" />
            <button type="button" onClick={setShopPrice} className="rounded bg-brand px-3 py-1 text-white">Set price</button>
          </fieldset>

          {active && (
            <fieldset className="space-y-2" disabled={busy}>
              <legend className="font-medium text-gray-900">
                Current shop price {money(active.rate_minor, active.currency_code)} until {fmtDate(active.ends_at)}
              </legend>
              <input aria-label="Removal reason" value={removeReason} onChange={e => setRemoveReason(e.target.value)}
                placeholder="Reason (10 to 500 characters)" className="w-full rounded border px-2 py-1" />
              <button type="button" onClick={() => removePrice(active)} className="rounded border border-red-600 px-3 py-1 text-red-700">Remove price</button>
            </fieldset>
          )}

          {view.overrides.length > 0 && (
            <details>
              <summary className="cursor-pointer text-gray-700">Price history</summary>
              <ul className="mt-1 space-y-1 text-xs text-gray-600">
                {view.overrides.map(o => (
                  <li key={o.id}>
                    {money(o.rate_minor, o.currency_code)} from {fmtDate(o.starts_at)} to {fmtDate(o.ends_at)}: {o.reason}
                    {o.removed_at ? ` — removed ${fmtDate(o.removed_at)} (${o.removed_reason})` : ''}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      <StepUpDialog
        // 'error' stays open too: the dialog shows why and its Cancel frees the controls again.
        open={!!callbackRef.current && (stepUp.state.phase === 'awaiting-code' || stepUp.state.phase === 'verifying' || stepUp.state.phase === 'error')}
        description={stepUp.state.description} method={stepUp.state.method}
        error={stepUp.state.error} loading={stepUp.state.phase === 'verifying'}
        onSubmit={async code => { if (callbackRef.current) await stepUp.submitCode(code, callbackRef.current); }}
        onCancel={() => { stepUp.reset(); callbackRef.current = null; setBusy(false); }}
      />
    </section>
  );
}
