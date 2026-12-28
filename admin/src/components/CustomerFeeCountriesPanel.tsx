/**
 * Pass the payment fee to the customer: per-country settings and the signed country reading
 * (requirements F6, F54, S11, S27; M703 `customer_fee`).
 *
 * Lets a full admin record or re-sign a country's reading and set the country's settings: open or
 * closed, the gateway's standard local-card price, the rounding unit, the example sale, and which
 * money routes are open. Saving goes through the versioned commercial settings writer
 * (POST /api/admin/platform-settings/commercial) with a step-up code bound to this exact value.
 *
 * Three things the server decides, not this screen:
 *  - THE GATE: a country is only saved as open when its reading says "allowed" and is complete
 *    (the database validator, M703).
 *  - THE SIGNER RULE: a new or changed reading must name the admin saving it, signed today. The
 *    screen fills the signer from the session so an honest save passes, but the route checks it
 *    against the verified session (`customerFeeSignatureProblem`).
 *  - Nothing here opens a country by itself: every country starts closed, with every route closed.
 *
 * The screen checks the value with the same shared validator the server uses before it asks for a
 * code, so a save is not refused after the admin has typed one.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { CountryRow } from '@/lib/countries';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import {
  CUSTOMER_FEE_ROUTES,
  customerFeeConfigProblem,
  customerFeeTodayUtc,
  normalizeSignerEmail,
  type CustomerFeeConfig,
  type CustomerFeeCountry,
  type CustomerFeeReading,
  type CustomerFeeRoute,
  type CustomerFeeVerdict,
} from '@shared/customer-fee-config';

const KEY = 'customer_fee';

export const ROUTE_LABELS: Record<CustomerFeeRoute, string> = {
  platform: "Waaiio's account",
  platform_split: "Waaiio's account, split to the shop",
  byo: "The shop's own Paystack account",
};

const VERDICT_LABELS: Record<CustomerFeeVerdict, string> = {
  allowed: 'Allowed',
  not_allowed: 'Not allowed',
  unclear: 'Unclear',
};

/** Admin wording approved with the requirements (2.9); who signs updated by the Owner on 2026-12-28 ("Any full admin"). */
export const NO_READING_TEXT =
  "You can't open this country yet. Add a reading that says it is allowed, signed by a full admin in their own name.";
export const REVIEW_DUE_TEXT = 'Review due. Check that the rules have not changed.';

/** The editable form for one country. Money stays in minor units, as it is stored. */
interface CountryForm {
  open: boolean;
  percentage: string;
  flatMinor: string;
  flatWaivedBelowMinor: string;
  capMinor: string;
  roundingUnitMinor: string;
  exampleSaleMinor: string;
  routes: Record<CustomerFeeRoute, boolean>;
  verdict: CustomerFeeVerdict;
  dateRead: string;
  sources: string;
  reason: string;
  writtenBy: string;
  reviewBy: string;
  document: string;
  bankTransferSentenceAllowed: boolean;
  /** Sign the reading again as the current admin, even if nothing in it changed. */
  resign: boolean;
}

function blankForm(): CountryForm {
  return {
    open: false,
    percentage: '', flatMinor: '', flatWaivedBelowMinor: '', capMinor: '',
    roundingUnitMinor: '', exampleSaleMinor: '',
    routes: { platform: false, platform_split: false, byo: false },
    verdict: 'unclear', dateRead: '', sources: '', reason: '', writtenBy: '', reviewBy: '',
    document: '', bankTransferSentenceAllowed: false, resign: false,
  };
}

function formFrom(entry: CustomerFeeCountry): CountryForm {
  const r = entry.reading;
  return {
    open: entry.open === true,
    percentage: String(entry.price?.percentage ?? ''),
    flatMinor: String(entry.price?.flat_minor ?? ''),
    flatWaivedBelowMinor: String(entry.price?.flat_waived_below_minor ?? ''),
    capMinor: entry.price?.cap_minor == null ? '' : String(entry.price.cap_minor),
    roundingUnitMinor: String(entry.rounding_unit_minor ?? ''),
    exampleSaleMinor: String(entry.example_sale_minor ?? ''),
    routes: {
      platform: entry.routes?.platform === true,
      platform_split: entry.routes?.platform_split === true,
      byo: entry.routes?.byo === true,
    },
    verdict: r?.verdict ?? 'unclear',
    dateRead: r?.date_read ?? '',
    sources: (r?.sources ?? []).join('\n'),
    reason: r?.reason ?? '',
    writtenBy: r?.written_by ?? '',
    reviewBy: r?.review_by ?? '',
    document: r?.document ?? '',
    bankTransferSentenceAllowed: r?.bank_transfer_sentence_allowed === true,
    resign: false,
  };
}

/** A whole number from a text box, or the text itself so the validator reports it. */
function num(text: string): number | string {
  const t = text.trim();
  if (t === '') return t;
  const n = Number(t);
  return Number.isFinite(n) ? n : t;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The country entry this form saves.
 *
 * The signer is never typed. A reading identical to the one already saved keeps its signature, so
 * changing a price or closing a route does not sign it again. Anything else in the reading, or
 * "sign again", signs it now as `signerEmail`, dated `today` (UTC) — which the server checks.
 */
export function buildCountryEntry(
  form: CountryForm,
  saved: CustomerFeeCountry | null,
  signerEmail: string,
  today: string,
): CustomerFeeCountry {
  const unsigned = {
    verdict: form.verdict,
    date_read: form.dateRead.trim(),
    sources: form.sources.split('\n').map(s => s.trim()).filter(Boolean),
    reason: form.reason.trim(),
    written_by: form.writtenBy.trim(),
    review_by: form.reviewBy.trim(),
    document: form.document.trim(),
    bank_transfer_sentence_allowed: form.bankTransferSentenceAllowed,
  };
  const keepSaved = saved?.reading && !form.resign
    && sameJson(unsigned, {
      verdict: saved.reading.verdict,
      date_read: saved.reading.date_read,
      sources: saved.reading.sources,
      reason: saved.reading.reason,
      written_by: saved.reading.written_by,
      review_by: saved.reading.review_by,
      document: saved.reading.document,
      bank_transfer_sentence_allowed: saved.reading.bank_transfer_sentence_allowed,
    });
  const reading: CustomerFeeReading = keepSaved
    ? saved!.reading
    : { ...unsigned, owner_signed_by: normalizeSignerEmail(signerEmail), owner_signed_at: today };
  return {
    open: form.open,
    price: {
      percentage: num(form.percentage) as number,
      flat_minor: num(form.flatMinor) as number,
      flat_waived_below_minor: num(form.flatWaivedBelowMinor) as number,
      cap_minor: form.capMinor.trim() === '' ? null : num(form.capMinor) as number,
    },
    rounding_unit_minor: num(form.roundingUnitMinor) as number,
    example_sale_minor: num(form.exampleSaleMinor) as number,
    routes: { ...form.routes },
    reading,
  };
}

function minorHint(text: string, currency: string): string {
  const n = Number(text);
  if (text.trim() === '' || !Number.isFinite(n)) return '';
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).format(n / 100);
  } catch {
    return String(n / 100);
  }
}

export function CustomerFeeCountriesPanel({
  countries,
  canMutate,
  signerEmail,
}: {
  countries: CountryRow[];
  canMutate: boolean;
  signerEmail: string;
}) {
  const [config, setConfig] = useState<CustomerFeeConfig | null>(null);
  const [versionId, setVersionId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState<CountryForm>(blankForm());
  const [changeReason, setChangeReason] = useState('');
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [saving, setSaving] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  // Closed until an admin opens it, so the Countries page makes no extra request on load.
  const [expanded, setExpanded] = useState(false);
  const stepUp = useStepUp();
  const stepUpCallbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);
  // The editor's heading takes focus when it opens, so keyboard and screen reader users land in it.
  const editorHeadingRef = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => { if (editing) editorHeadingRef.current?.focus(); }, [editing]);
  // The emergency stop asks for its reason here, in the panel (null = not asking).
  const [stopReason, setStopReason] = useState<string | null>(null);
  // Where focus goes back to once a form closes: the Edit button (`edit-<code>`), the "Add a reading
  // for" list (`add`), or the stop button (`stop`). Kept until that element is on screen, since a
  // save reloads the panel first.
  const [returnFocus, setReturnFocus] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!returnFocus) return;
    const el = sectionRef.current?.querySelector<HTMLElement>(`[data-return-focus="${returnFocus}"]`)
      ?? (returnFocus.startsWith('edit-') ? sectionRef.current?.querySelector<HTMLElement>('[data-return-focus="add"]') : null);
    if (el) { el.focus(); setReturnFocus(null); }
  });
  // Busy from the moment the security check starts, not only once the save itself runs.
  const busy = saving || stepUp.state.phase === 'preparing';
  const today = customerFeeTodayUtc();

  // Saving replaces the whole value, so nothing can be saved until the current one is loaded.
  useEffect(() => {
    if (!expanded) return;
    let cancelled = false;
    setVersionId(null);
    (async () => {
      try {
        const res = await adminApiGet('/api/admin/countries/messaging-config');
        const body = res.ok
          ? await res.json().catch(() => null) as { version?: { id: string; config_snapshot: Record<string, unknown> } | null } | null
          : null;
        if (cancelled) return;
        if (!body || !res.ok) {
          setLoadError('Could not load the payment fee settings. Reload the page before editing.');
          return;
        }
        const current = body.version?.config_snapshot?.[KEY];
        setConfig(current && typeof current === 'object' ? current as CustomerFeeConfig : {});
        setVersionId(body.version?.id ?? null);
        setLoadError('');
      } catch {
        if (!cancelled) setLoadError('Could not load the payment fee settings. Reload the page before editing.');
      }
    })();
    return () => { cancelled = true; };
  }, [expanded, reloadTick]);

  const byCountry = config?.by_country ?? {};
  const currencyOf = (code: string) => countries.find(c => c.code === code)?.currency_code ?? 'USD';
  const nameOf = (code: string) => countries.find(c => c.code === code)?.name ?? code;
  const recorded = Object.keys(byCountry).sort();
  const unrecorded = useMemo(
    () => countries.map(c => c.code).filter(code => !(code in byCountry)).sort(),
    [countries, byCountry],
  );
  const loaded = config !== null && !loadError;

  function startEdit(code: string) {
    setError(''); setSuccess(''); setChangeReason('');
    setEditing(code);
    setForm(byCountry[code] ? formFrom(byCountry[code]) : blankForm());
  }

  /** `onSaved` runs only once the save has succeeded: a cancelled or failed check keeps the form. */
  function save(next: CustomerFeeConfig, description: string, summary: string, onSaved: () => void) {
    setError(''); setSuccess('');
    const problem = customerFeeConfigProblem(next);
    if (problem) { setError(`Cannot save: ${problem}`); return; }
    if (!description.trim()) { setError('Say why you are making this change.'); return; }
    stepUp.reset();
    const params = { key: KEY, value: next, description: description.trim(), expected_version_id: versionId };
    const onAuthorized = async (stepUpId: string) => {
      setSaving(true);
      try {
        const res = await adminApiFetch('/api/admin/platform-settings/commercial', {
          key: KEY, value: next, description: description.trim(), expectedVersionId: versionId, stepUpId,
        });
        const data = await res.json().catch(() => ({})) as { error?: string };
        if (!res.ok) throw new Error(data.error || 'Could not save.');
        setSuccess('Saved.');
        onSaved();
        setReloadTick(t => t + 1);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not save.');
      } finally {
        setSaving(false);
      }
    };
    stepUpCallbackRef.current = onAuthorized;
    stepUp.execute({
      actionType: 'commercial_config',
      targetId: KEY,
      params,
      description: summary,
      onAuthorized,
    }).catch((e: unknown) => {
      // A failure here comes before the code dialog opens (the security check could not start),
      // so the dialog cannot show it: say it on the panel, or Save looks as if it did nothing.
      // Save errors after the code are caught in onAuthorized and code errors show in the dialog.
      setError(e instanceof Error && e.message ? e.message : 'Could not start the security check.');
    });
  }

  function saveCountry() {
    if (!editing || !config) return;
    const entry = buildCountryEntry(form, byCountry[editing] ?? null, signerEmail, today);
    const next: CustomerFeeConfig = { ...config, by_country: { ...byCountry, [editing]: entry } };
    const code = editing;
    save(next, changeReason, `Payment fee settings for ${nameOf(code)}${entry.open ? ' (open)' : ' (closed)'}`,
      () => { setEditing(null); setReturnFocus(`edit-${code}`); });
  }

  function toggleStop(reason: string) {
    if (!config) return;
    const stop = config.stop !== true;
    save({ ...config, stop }, reason, stop ? 'Turn the payment fee off in every country' : 'Lift the payment fee emergency stop',
      () => { setStopReason(null); setReturnFocus('stop'); });
  }

  const currentEntry = editing ? byCountry[editing] ?? null : null;
  const draft = editing ? buildCountryEntry(form, currentEntry, signerEmail, today) : null;
  const willSign = !!draft && draft.reading !== currentEntry?.reading;
  const canOpen = form.verdict === 'allowed';

  return (
    <section ref={sectionRef} className="mt-8 rounded-2xl border border-gray-200 bg-white p-6" aria-labelledby="customer-fee-heading">
      <h2 id="customer-fee-heading" className="text-lg font-semibold text-gray-900">Payment fee paid by customers</h2>
      <p className="mt-1 text-sm text-gray-500">
        Lets a shop add the payment fee to its customer's total. A country stays closed until its reading
        says this is allowed and a full admin has signed it in their own name. Every country and every money route starts closed.
      </p>
      {!expanded && (
        <button type="button" onClick={() => setExpanded(true)}
          className="mt-3 rounded-xl border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
          Show payment fee settings
        </button>
      )}

      {loadError && <p role="alert" className="mt-3 text-sm text-red-600">{loadError}</p>}
      {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}
      {success && <p role="status" className="mt-3 text-sm text-green-700">{success}</p>}

      {loaded && (
        <>
          <div className="mt-4 flex items-center justify-between rounded-xl bg-gray-50 px-4 py-3">
            <div>
              <p className="text-sm font-medium text-gray-900">Emergency stop</p>
              <p className="text-xs text-gray-500">
                {config!.stop === true
                  ? 'On: no customer is charged the payment fee in any country.'
                  : 'Off: open countries work as set below.'}
              </p>
            </div>
            {canMutate && stopReason === null && (
              <button type="button" data-return-focus="stop" onClick={() => setStopReason('')} disabled={busy || !versionId}
                className="rounded-xl border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50">
                {config!.stop === true ? 'Lift the stop' : 'Turn it off everywhere'}
              </button>
            )}
          </div>
          {canMutate && stopReason !== null && (
            <form className="mt-2 rounded-xl border border-gray-200 px-4 py-3"
              onSubmit={e => { e.preventDefault(); if (stopReason.trim()) toggleStop(stopReason.trim()); }}>
              <label className="block text-sm text-gray-700">
                {config!.stop === true ? 'Why are you lifting the emergency stop?' : 'Why are you turning the payment fee off everywhere?'}
                <textarea autoFocus aria-required="true" rows={2} value={stopReason} onChange={e => setStopReason(e.target.value)}
                  className="mt-1 block w-full rounded-lg border border-gray-300 px-2 py-1" />
              </label>
              <div className="mt-2 flex gap-2">
                <button type="submit" disabled={busy || !stopReason.trim()}
                  className="rounded-xl bg-brand px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
                  {config!.stop === true ? 'Lift the stop' : 'Turn it off everywhere'}
                </button>
                <button type="button" onClick={() => { setStopReason(null); setReturnFocus('stop'); }}
                  className="rounded-xl border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700">Cancel</button>
              </div>
            </form>
          )}

          <table className="mt-4 w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase text-gray-500">
                <th className="py-2">Country</th><th>State</th><th>Reading</th><th>Signed</th><th><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {recorded.length === 0 && (
                <tr><td colSpan={5} className="py-3 text-gray-500">No country has a reading. Every country is closed.</td></tr>
              )}
              {recorded.map(code => {
                const entry = byCountry[code];
                const reviewDue = typeof entry.reading?.review_by === 'string' && entry.reading.review_by < today;
                return (
                  <tr key={code} className="border-t border-gray-100" data-testid={`customer-fee-row-${code}`}>
                    <td className="py-2">{nameOf(code)} ({code})</td>
                    <td>{entry.open && entry.reading?.verdict === 'allowed' ? 'Open' : 'Closed'}</td>
                    <td>
                      {entry.reading ? VERDICT_LABELS[entry.reading.verdict] ?? '—' : '—'}
                      {reviewDue && <span className="ml-2 text-amber-700">{REVIEW_DUE_TEXT}</span>}
                    </td>
                    <td>{entry.reading?.owner_signed_by} · {entry.reading?.owner_signed_at}</td>
                    <td className="text-right">
                      {canMutate && (
                        <button type="button" data-return-focus={`edit-${code}`} onClick={() => startEdit(code)} aria-label={`Edit ${nameOf(code)}`} className="text-brand hover:underline">Edit</button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {canMutate && unrecorded.length > 0 && !editing && (
            <label className="mt-4 block text-sm text-gray-700">
              Add a reading for
              <select aria-label="Add a reading for" data-return-focus="add" className="ml-2 rounded-lg border border-gray-300 px-2 py-1"
                value="" onChange={e => { if (e.target.value) startEdit(e.target.value); }}>
                <option value="">Choose a country…</option>
                {unrecorded.map(code => <option key={code} value={code}>{nameOf(code)} ({code})</option>)}
              </select>
            </label>
          )}

          {editing && draft && (
            <div className="mt-6 rounded-xl border border-gray-200 p-4" data-testid="customer-fee-editor">
              <h3 ref={editorHeadingRef} tabIndex={-1} className="font-semibold text-gray-900 focus:outline-none">{nameOf(editing)} ({editing})</h3>

              <fieldset className="mt-4">
                <legend className="text-sm font-medium text-gray-900">Reading</legend>
                <p className="text-xs text-gray-500">
                  A full admin signs a reading, in their own name, and this screen records who and when. Saving a new
                  or changed reading signs it in your name ({normalizeSignerEmail(signerEmail)}), dated today ({today}, UTC).
                </p>
                <div className="mt-2 grid grid-cols-2 gap-3">
                  <label className="text-sm">Verdict
                    <select aria-label="Verdict" className="mt-1 block w-full rounded-lg border border-gray-300 px-2 py-1"
                      value={form.verdict}
                      onChange={e => {
                        const verdict = e.target.value as CustomerFeeVerdict;
                        // Saving "not allowed" or "unclear" closes the country in the same step (F54).
                        setForm(f => ({ ...f, verdict, open: verdict === 'allowed' ? f.open : false }));
                      }}>
                      {(Object.keys(VERDICT_LABELS) as CustomerFeeVerdict[]).map(v => <option key={v} value={v}>{VERDICT_LABELS[v]}</option>)}
                    </select>
                  </label>
                  <label className="text-sm">Date read
                    <input aria-label="Date read" type="date" className="mt-1 block w-full rounded-lg border border-gray-300 px-2 py-1"
                      value={form.dateRead} onChange={e => setForm(f => ({ ...f, dateRead: e.target.value }))} />
                  </label>
                  <label className="text-sm">Written by
                    <input aria-label="Written by" className="mt-1 block w-full rounded-lg border border-gray-300 px-2 py-1"
                      value={form.writtenBy} onChange={e => setForm(f => ({ ...f, writtenBy: e.target.value }))} />
                  </label>
                  <label className="text-sm">Review by (at most 12 months after the date read)
                    <input aria-label="Review by" type="date" className="mt-1 block w-full rounded-lg border border-gray-300 px-2 py-1"
                      value={form.reviewBy} onChange={e => setForm(f => ({ ...f, reviewBy: e.target.value }))} />
                  </label>
                  <label className="col-span-2 text-sm">Rules read, with links (one per line)
                    <textarea aria-label="Rules read" rows={3} className="mt-1 block w-full rounded-lg border border-gray-300 px-2 py-1"
                      value={form.sources} onChange={e => setForm(f => ({ ...f, sources: e.target.value }))} />
                  </label>
                  <label className="col-span-2 text-sm">Short reason
                    <textarea aria-label="Short reason" rows={2} className="mt-1 block w-full rounded-lg border border-gray-300 px-2 py-1"
                      value={form.reason} onChange={e => setForm(f => ({ ...f, reason: e.target.value }))} />
                  </label>
                  <label className="col-span-2 text-sm">Name of the full private document
                    <input aria-label="Document name" className="mt-1 block w-full rounded-lg border border-gray-300 px-2 py-1"
                      value={form.document} onChange={e => setForm(f => ({ ...f, document: e.target.value }))} />
                  </label>
                  <label className="col-span-2 flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={form.bankTransferSentenceAllowed}
                      onChange={e => setForm(f => ({ ...f, bankTransferSentenceAllowed: e.target.checked }))} />
                    We may tell customers that bank transfer has no payment fee
                  </label>
                  {currentEntry && (
                    <label className="col-span-2 flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={form.resign}
                        onChange={e => setForm(f => ({ ...f, resign: e.target.checked }))} />
                      Sign this reading again as me, today
                    </label>
                  )}
                </div>
                <p className="mt-2 text-xs text-gray-600" data-testid="customer-fee-signature">
                  {willSign
                    ? `Saving signs this reading as ${normalizeSignerEmail(signerEmail)} on ${today}.`
                    : `Signed by ${currentEntry?.reading.owner_signed_by} on ${currentEntry?.reading.owner_signed_at}. Unchanged, so it keeps that signature.`}
                </p>
              </fieldset>

              <fieldset className="mt-4">
                <legend className="text-sm font-medium text-gray-900">Gateway's standard local-card price</legend>
                <p className="text-xs text-gray-500">Percentage as a number (for example 1.5). Every amount below it is in minor units.</p>
                <div className="mt-2 grid grid-cols-2 gap-3">
                  {([
                    ['percentage', 'Percentage', false],
                    ['flatMinor', 'Flat part', true],
                    ['flatWaivedBelowMinor', 'No flat part below', true],
                    ['capMinor', 'Cap (empty for none)', true],
                    ['roundingUnitMinor', 'Round the fee up to steps of', true],
                    ['exampleSaleMinor', 'Example sale shown to shops', true],
                  ] as const).map(([field, label, money]) => (
                    <label key={field} className="text-sm">{label}
                      <input aria-label={label} inputMode="decimal" className="mt-1 block w-full rounded-lg border border-gray-300 px-2 py-1"
                        value={form[field]} onChange={e => setForm(f => ({ ...f, [field]: e.target.value }))} />
                      {money && <span className="text-xs text-gray-400">{minorHint(form[field], currencyOf(editing))}</span>}
                    </label>
                  ))}
                </div>
              </fieldset>

              <fieldset className="mt-4">
                <legend className="text-sm font-medium text-gray-900">Money routes open here</legend>
                {CUSTOMER_FEE_ROUTES.map(route => (
                  <label key={route} className="mt-1 flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={form.routes[route]}
                      onChange={e => setForm(f => ({ ...f, routes: { ...f.routes, [route]: e.target.checked } }))} />
                    {ROUTE_LABELS[route]}
                  </label>
                ))}
              </fieldset>

              <fieldset className="mt-4">
                <legend className="text-sm font-medium text-gray-900">Country</legend>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" aria-label="Open this country" checked={form.open} disabled={!canOpen}
                    onChange={e => setForm(f => ({ ...f, open: e.target.checked }))} />
                  Open this country
                </label>
                {!canOpen && <p className="mt-1 text-xs text-amber-700">{NO_READING_TEXT}</p>}
              </fieldset>

              <label className="mt-4 block text-sm">Why are you making this change?
                <input aria-label="Why are you making this change?" className="mt-1 block w-full rounded-lg border border-gray-300 px-2 py-1"
                  value={changeReason} onChange={e => setChangeReason(e.target.value)} />
              </label>

              <div className="mt-4 flex justify-end gap-3">
                <button type="button" onClick={() => { setReturnFocus(`edit-${editing}`); setEditing(null); setError(''); }}
                  className="rounded-xl border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">Cancel</button>
                <button type="button" onClick={saveCountry} disabled={busy || !versionId}
                  className="rounded-xl bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-50">
                  {saving ? 'Saving…' : 'Save'}
                </button>
              </div>
            </div>
          )}
        </>
      )}

      <StepUpDialog
        open={stepUp.state.phase === 'awaiting-code' || stepUp.state.phase === 'verifying'}
        description={stepUp.state.description} method={stepUp.state.method}
        error={stepUp.state.error}
        loading={stepUp.state.phase === 'verifying'}
        onSubmit={(code) => { if (stepUpCallbackRef.current) void stepUp.submitCode(code, stepUpCallbackRef.current); }}
        onCancel={() => { stepUp.reset(); stepUpCallbackRef.current = null; }}
      />
    </section>
  );
}
