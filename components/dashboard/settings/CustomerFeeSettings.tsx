'use client';

/**
 * Settings → Payments → "Payment fee" (F1, F2, F3, F4, F7).
 *
 * One switch, one statement, one worked example. The server decides everything: whether the
 * section may be shown at all, whether the switch may be turned on, what the example says and
 * which words a refusal carries. This screen renders what it is given and never works a figure
 * out for itself.
 *
 * Shape and behaviour follow `MerchantTaxSettings`, the proven shop-setting section: the same
 * generation guard against a stale response overwriting a newer one, the same `AbortController`
 * on unmount, the same disabled fieldset while saving, and the same `role="status"` /
 * `role="alert"` pair.
 */

import { useEffect, useRef, useState } from 'react';
import { formatCurrencyCode } from '@/lib/constants';
import {
  CUSTOMER_FEE_HELP_TEXT,
  CUSTOMER_FEE_PAUSED_TEXT,
  CUSTOMER_FEE_SAVE_FAILED,
  CUSTOMER_FEE_STATE_TEXT,
  CUSTOMER_FEE_SWITCH_LABEL,
  type CustomerFeeExample,
  type CustomerFeeLockReason,
} from '@/lib/payments/customerFeeShop';

interface Money {
  currency: string;
  unitsPerMajor: number;
}

interface State {
  available: boolean;
  enabled: boolean;
  hasBeenOn: boolean;
  lock: { reason: CustomerFeeLockReason; message: string } | null;
  example: CustomerFeeExample | null;
  money: Money | null;
  ownAccountWarning: string | null;
  statement: { version: number; text: string };
}

/**
 * The one place a figure from the server becomes words on the screen. The factor comes with the
 * figures rather than from a constant here, so the amounts and the units they are in are decided
 * together. F8 is what this serves: the browser never works a fee out for itself. (S1, the column
 * the fee is stored in, belongs to a later slice and was cited here in error.)
 */
function amount(minor: number, money: Money): string {
  return formatCurrencyCode(minor / money.unitsPerMajor, money.currency);
}

export function CustomerFeeSettings({ businessId, reveal = false }: { businessId: string; reveal?: boolean }) {
  const generation = useRef(0);
  const section = useRef<HTMLElement>(null);
  const [state, setState] = useState<State | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [ticked, setTicked] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    generation.current++;
    setLoading(true); setState(null); setSaving(false); setTicked(false); setError(''); setSaved('');
    fetch(`/api/businesses/${businessId}/customer-fee`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error(`customer-fee read failed: ${response.status}`);
        const body = (await response.json()) as State;
        if (!controller.signal.aborted) setState(body);
      })
      // A read that fails leaves the country unknown, and in a closed country F4 says the shop
      // sees nothing at all — so nothing is what it gets, exactly as `CustomerFeeNotice` does
      // with the same failure. The line this used to show ("We could not check this just now")
      // was never approved wording, and it would have appeared in closed countries too.
      // Raised by review on PR #1591.
      .catch(() => { /* no section, and the rest of the page is untouched */ })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); generation.current++; };
  }, [businessId]);

  // "Turn it on" on the dashboard notice lands here, so the section is brought into view rather
  // than left below the Payments accordion for the owner to find (F56).
  useEffect(() => {
    if (!reveal || loading || !state?.available) return;
    // Focus first, and never let the scroll stop it: scrolling alone leaves a keyboard or
    // screen-reader user where they were, with no idea the page moved, so the focus move is the
    // part that matters. The section carries tabIndex={-1} to receive it. `scrollIntoView` is
    // called defensively because it does not exist in every environment this renders in.
    section.current?.focus?.();
    section.current?.scrollIntoView?.({ block: 'center' });
  }, [reveal, loading, state?.available]);

  async function change(enabled: boolean) {
    if (!state) return;
    const requestGeneration = generation.current;
    setSaving(true); setError(''); setSaved('');
    try {
      const response = await fetch(`/api/businesses/${businessId}/customer-fee`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        // The version goes up only when turning it on: that is what records the tick (F3).
        body: JSON.stringify(enabled ? { enabled: true, statementVersion: state.statement.version } : { enabled: false }),
      });
      const body = await response.json();
      if (requestGeneration !== generation.current) return;
      if (!response.ok) throw new Error(body.error || CUSTOMER_FEE_SAVE_FAILED);
      // Re-read rather than trust the reply: the example follows the shop's plan, and turning it
      // on also ends the dashboard notice (F56).
      setState(current => (current ? { ...current, enabled: body.enabled === true, hasBeenOn: current.hasBeenOn || body.enabled === true } : current));
      setTicked(false);
      setSaved(body.enabled === true ? CUSTOMER_FEE_STATE_TEXT.on : CUSTOMER_FEE_STATE_TEXT.off);
    } catch (err) {
      // Nothing changed: the switch is left exactly as the server last reported it (F3).
      if (requestGeneration === generation.current) setError(err instanceof Error ? err.message : CUSTOMER_FEE_SAVE_FAILED);
    } finally {
      if (requestGeneration === generation.current) setSaving(false);
    }
  }

  // A closed country shows the shop nothing at all (F4). While it is still loading there is
  // nothing to show either, and a read that failed is the same case: the country is unknown, so
  // the section stays away rather than announcing itself where it does not belong.
  if (loading) return <p role="status" className="mt-4 text-sm text-gray-600">Loading the payment fee setting…</p>;
  if (!state) return null;
  if (!state.available) return null;

  const locked = state.lock !== null;
  // F30: on, and tax turned on since. Saying "On. Your customers pay the fee." beside the tax
  // refusal would be two contradictory statements about the same money.
  const paused = state.enabled && state.lock?.reason === 'tax_enabled';
  const example = state.example;
  const money = state.money;

  return <section ref={section} id="customer-fee" tabIndex={-1} className="mt-6 max-w-3xl rounded-xl border border-gray-200 bg-white p-5 focus:outline-none" aria-labelledby="customer-fee-heading">
    <h2 id="customer-fee-heading" className="text-lg font-semibold text-gray-900">Payment fee</h2>

    {/* The state, in the approved words, whichever way it is set (F1). */}
    <p className="mt-1 text-sm font-medium text-gray-900">
      {paused ? CUSTOMER_FEE_PAUSED_TEXT : state.enabled ? CUSTOMER_FEE_STATE_TEXT.on : CUSTOMER_FEE_STATE_TEXT.off}
    </p>
    <p className="mt-2 text-sm text-gray-600">{CUSTOMER_FEE_HELP_TEXT}</p>

    {/* Why it cannot be turned on, in the server's words. Turning it off is never blocked, so a
        shop that was switched on before a refusal appeared still gets its switch (F30). */}
    {locked && <p id="customer-fee-lock" role="status" className="mt-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{state.lock!.message}</p>}

    {/* The worked example at this shop's own plan rate (F2). */}
    {example && money && <div className="mt-4 rounded-lg bg-gray-50 p-4">
      <h3 className="text-sm font-semibold text-gray-900">On a {amount(example.goodsMinor, money)} sale</h3>
      <dl className="mt-2 space-y-1 text-sm text-gray-700">
        <div className="flex justify-between"><dt>Your customer pays</dt><dd className="font-medium">{amount(example.totalMinor, money)}</dd></div>
        <div className="flex justify-between"><dt>Payment fee they pay</dt><dd>{amount(example.customerFeeMinor, money)}</dd></div>
        <div className="flex justify-between"><dt>Waaiio takes</dt><dd>{amount(example.platformFeeMinor, money)}</dd></div>
        <div className="flex justify-between"><dt>Paystack takes</dt><dd>{amount(example.gatewayFeeMinor, money)}</dd></div>
        <div className="flex justify-between border-t border-gray-200 pt-1"><dt className="font-semibold text-gray-900">You keep</dt><dd className="font-semibold text-gray-900">{amount(example.shopKeepsMinor, money)}</dd></div>
      </dl>
      <p className="mt-2 text-xs text-gray-600">This is an estimate. Foreign cards cost more.</p>
    </div>}

    {state.ownAccountWarning && <p className="mt-4 text-sm text-gray-700">{state.ownAccountWarning}</p>}

    {/* One switch: the whole estimated cost or none of it (F7). */}
    {state.enabled
      ? <button type="button" disabled={saving} onClick={() => change(false)}
          className="mt-5 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-900 disabled:opacity-50">
          {saving ? 'Saving…' : 'Turn it off'}
        </button>
      : <fieldset disabled={saving || locked} className="mt-5">
          <label className="flex items-start gap-2 text-sm text-gray-700">
            <input type="checkbox" className="mt-1" checked={ticked} onChange={e => { setTicked(e.target.checked); setSaved(''); }} />
            <span>{state.statement.text}</span>
          </label>
          <button type="button" disabled={saving || locked || !ticked} onClick={() => change(true)}
            aria-describedby={locked ? 'customer-fee-lock' : undefined}
            className="mt-4 rounded-lg bg-purple-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
            {saving ? 'Saving…' : CUSTOMER_FEE_SWITCH_LABEL}
          </button>
        </fieldset>}

    {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
    {saved && <p role="status" className="mt-3 text-sm text-green-700">{saved}</p>}
  </section>;
}
