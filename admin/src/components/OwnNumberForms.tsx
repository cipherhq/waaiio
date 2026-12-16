import { useState } from 'react';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';

/** #1336 S13: one row of GET /api/admin/own-number-forms. */
interface MissingForm {
  form_id: string; title: string; meta_name: string; case: 1 | 2 | 3; retry_used: boolean; in_progress: boolean;
  status: string | null; meta_flow_id: string | null;
}
interface Listing { account: string | null; forms: MissingForm[]; case_2_check: string }

const CASE_TEXT: Record<MissingForm['case'], string> = {
  1: 'Meta form known: finish it',
  2: 'Outcome unknown: check Facebook first',
  3: 'Not attempted: publish it',
};

/**
 * Support's "Finish forms" tool: WhatsApp forms of one shop that were not set up again after a Reconnect moved its
 * own number to a new Meta account. The server decides what is missing and claims each row before changing it.
 */
export default function OwnNumberForms() {
  const [businessId, setBusinessId] = useState('');
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState('');
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [ids, setIds] = useState<Record<string, string>>({});

  // `clear` is false for the reload after an action, so that action's outcome stays on screen.
  async function load(id = businessId.trim(), clear = true) {
    if (clear) { setError(''); setMessage(''); }
    try {
      const res = await adminApiGet(`/api/admin/own-number-forms?businessId=${encodeURIComponent(id)}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'Unable to load forms');
      setListing(body as Listing);
    } catch (err) {
      setListing(null);
      setError(err instanceof Error ? err.message : 'Unable to load forms');
    }
  }

  async function act(form: MissingForm, action: 'finish' | 'bind' | 'restart' | 'publish') {
    setBusy(form.form_id); setError(''); setMessage('');
    try {
      const res = await adminApiFetch('/api/admin/own-number-forms', {
        businessId: businessId.trim(), formId: form.form_id, action,
        ...(action === 'bind' ? { metaFlowId: ids[form.form_id] ?? '' } : {}),
        ...(action === 'restart' ? { checked: checked[form.form_id] === true } : {}),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'The form was not finished');
      setMessage(`${form.title}: published.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The form was not finished');
    } finally {
      setBusy('');
      await load(businessId.trim(), false);
    }
  }

  return (
    <section className="space-y-5" aria-labelledby="own-number-forms-title">
      <div>
        <h2 id="own-number-forms-title" className="text-lg font-semibold text-gray-900">Finish WhatsApp forms</h2>
        <p className="mt-1 text-sm text-gray-500">Forms of a shop that were not set up again after its own number was reconnected under a new Meta account.</p>
      </div>
      <form className="flex gap-2" onSubmit={e => { e.preventDefault(); void load(); }}>
        <label className="sr-only" htmlFor="own-number-forms-business">Business ID for missing forms</label>
        <input id="own-number-forms-business" value={businessId} onChange={e => setBusinessId(e.target.value)} placeholder="Business ID for missing forms"
          className="w-96 rounded-lg border border-gray-300 px-3 py-2 font-mono text-sm" />
        <button type="submit" className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white">Show forms</button>
      </form>
      {error && <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="rounded-lg bg-green-50 p-3 text-sm text-green-700">{message}</p>}
      {listing && (listing.forms.length === 0
        ? <p className="text-sm text-gray-500">No missing forms for this shop.</p>
        : <div className="space-y-3">
          <p className="text-sm text-gray-500">Current WhatsApp account: <span className="font-mono">{listing.account}</span></p>
          {listing.forms.map(form => (
            <div key={form.form_id} className="rounded-lg border border-gray-200 p-4" role="group" aria-label={form.title}>
              <h3 className="font-semibold">{form.title}</h3>
              <p className="text-sm text-gray-600">{CASE_TEXT[form.case]} · automatic retry {form.retry_used ? 'used' : 'not used'}{form.status ? ` · ${form.status}` : ''}</p>
              <p className="text-xs text-gray-500">Name in Facebook: <span className="font-mono">{form.meta_name}</span>{form.meta_flow_id && <> · Meta form <span className="font-mono">{form.meta_flow_id}</span></>}</p>
              {form.in_progress
                ? <p className="mt-2 text-sm text-amber-700">In progress; try again in a few minutes.</p>
                : <div className="mt-3 space-y-2">
                  {form.case === 1 && <button disabled={!!busy} onClick={() => act(form, 'finish')} className="rounded-lg border px-3 py-1.5 text-sm">Finish from the Meta form</button>}
                  {form.case === 3 && <button disabled={!!busy} onClick={() => act(form, 'publish')} className="rounded-lg border px-3 py-1.5 text-sm">Publish</button>}
                  {form.case === 2 && <>
                    <div className="flex gap-2">
                      <label className="sr-only" htmlFor={`meta-id-${form.form_id}`}>Form id from Facebook</label>
                      <input id={`meta-id-${form.form_id}`} value={ids[form.form_id] ?? ''} onChange={e => setIds({ ...ids, [form.form_id]: e.target.value })}
                        placeholder="Form id from Facebook, if you found one" className="w-72 rounded-lg border border-gray-300 px-3 py-1.5 font-mono text-sm" />
                      <button disabled={!!busy || !(ids[form.form_id] ?? '').trim()} onClick={() => act(form, 'bind')} className="rounded-lg border px-3 py-1.5 text-sm">Use this form</button>
                    </div>
                    <label className="flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={checked[form.form_id] === true} onChange={e => setChecked({ ...checked, [form.form_id]: e.target.checked })} />
                      {listing.case_2_check}
                    </label>
                    <button disabled={!!busy || checked[form.form_id] !== true} onClick={() => act(form, 'restart')} className="rounded-lg border px-3 py-1.5 text-sm">Start again</button>
                  </>}
                </div>}
            </div>
          ))}
        </div>)}
    </section>
  );
}
