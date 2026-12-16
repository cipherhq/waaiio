/**
 * Waaiio Delivery riders (requirements r3.1 §10b PR-4, WD-F43; M605). Switched off until the Owner turns the
 * platform switch on at G-PILOT: riders can only sign up while it is on, but the desk can prepare.
 *
 *  - Sign-ups (admin, operations): the queue, one application with its photos (60-second private links), the
 *    duplicate flags, the bank name check, the NIN check, and approve / ask for more / reject (OL6, OL-T4).
 *    The desk can also start a sign-up for a rider who walked in, fill answers, add photos and the bank account.
 *  - Riders (admin, operations): pause, suspend or remove an approved rider, with a reason.
 *  - Bank changes and earnings (admin, finance): approve or reject a bank change, correct an earning, each with
 *    a step-up bound to exactly the values sent. Earnings only: payouts are PR-6.
 *  - Rider terms (admin): publish a new version with the Owner's OK and a step-up.
 *
 * Every change is checked again on the server and inside the database; this page only shapes the request.
 * The browser never sees an ID or account number (only the last 4 digits) and never reads the bucket directly.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { useAdminSession } from '@/components/AdminLayout';
import WaaiioDeliveryManualPayments from '@/components/WaaiioDeliveryManualPayments';
import { adjustStepUpParams, approveStepUpParams, bankDecisionStepUpParams, riderTermsStepUpParams } from '../../../lib/waaiio-delivery/riders/step-up-params';

type Row = Record<string, any>;
interface Overview {
  role: string; applications: Row[]; members: Row[]; bankChanges: Row[]; earnings: Row[]; terms: Row | null; cities: Row[];
}
interface Detail { application: Row; documents: Row[]; accounts: Row[]; duplicates: Row[] | null }

const API = '/api/admin/waaiio-delivery/riders';
const naira = (minor: number | null | undefined) => (minor === null || minor === undefined ? '—' : `₦${(Number(minor) / 100).toLocaleString('en-NG')}`);
const when = (t: string | null | undefined) => (t ? new Date(t).toLocaleString() : '—');

export const DOCUMENT_LABELS: Record<string, string> = {
  id_photo: 'ID photo', nin_photo: 'NIN slip or card', selfie: 'Selfie', licence: "Rider's licence", vehicle_licence: 'Vehicle licence',
  proof_of_ownership: 'Proof of ownership', roadworthiness: 'Roadworthiness', insurance: 'Insurance', lasrra: 'LASRRA card', lasdri: 'LASDRI card',
};
const REDO_ITEMS: Array<[string, string]> = [
  ['full_name', 'Name'], ['date_of_birth', 'Date of birth'], ['city', 'City'], ['vehicle_type', 'Vehicle'], ['plate_number', 'Plate number'],
  ['id_number', 'ID number'], ['nin_number', 'NIN'], ['bank', 'Bank account'], ['emergency_contact', 'Emergency contact'],
  ['lasrra_held', 'LASRRA answer'], ['lasdri_held', 'LASDRI answer'],
  ...Object.entries(DOCUMENT_LABELS),
];
const DESK_FIELDS: Array<[string, string]> = [
  ['full_name', 'Name on ID'], ['date_of_birth', 'Date of birth (YYYY-MM-DD)'], ['vehicle_type', 'Vehicle (bike, tricycle, car)'],
  ['plate_number', 'Plate number'], ['id_type', 'ID type (nin, voters_card, drivers_licence)'], ['id_number', 'ID number'],
  ['nin_number', 'NIN'], ['lasrra_held', 'Has LASRRA card (yes/no)'], ['lasdri_held', 'Has LASDRI card (yes/no)'],
  ['emergency_name', 'Emergency contact name'], ['emergency_phone', 'Emergency contact phone'],
];

/** Plain words for the server's refusal codes. An unknown code shows as it is. */
const WORDS: Record<string, string> = {
  incomplete: 'Some items are still missing.',
  nin_not_checked: 'Record a NIN check that matches first.',
  nin_photo_missing: 'The NIN slip or card photo is missing.',
  name_override_required: 'The bank name does not match the ID name. Write why it is still the same person.',
  duplicate_identity: 'This ID, NIN or bank account belongs to another rider.',
  too_young: 'The rider is under the minimum age.',
  reason_required: 'Write a reason (10 to 500 characters).',
  redo_required: 'Tick what the rider must send again.',
  not_open: 'Not open: Waaiio Delivery must be on with rider terms published, and the sign-up must still be open.',
  not_submitted: 'The rider has not submitted this sign-up yet.',
  invalid_request: 'Check what you entered.',
  already_member: 'This number is already a Waaiio Delivery rider.',
  platform_off: 'Waaiio Delivery is switched off.',
  removed: 'This rider was removed and cannot come back.',
  invalid_value: 'That value is not valid.',
  not_allowed: 'That status change is not allowed.',
  phone_change_lock: 'The rider changed their phone number in the last 7 days. Wait before approving a bank change.',
  name_mismatch: 'The new account name does not match the rider’s ID name.',
  not_waiting: 'This bank change is not waiting for a decision.',
  below_zero: 'The correction would make the earning negative.',
  invalid_body: 'The terms text is too short or too long.',
  owner_ok_required: 'Record the Owner’s OK (where and when they said yes) first.',
  rider_only: 'Only the rider can do this, on WhatsApp.',
  path_taken: 'That photo belongs to another sign-up.',
  upload_not_issued: 'That upload was not started from this sign-up. Add the photo again.',
  step_up_required: 'Confirmation expired. Please try again.',
  not_found: 'Not found.',
};
/** Said after "Some items are still missing." when the rider has not yet said YES to a desk-entered account. */
const BANK_CONFIRM_MISSING = 'The rider has not confirmed the bank account on WhatsApp yet.';
const say = (code: string | undefined, fallback: string) => {
  const key = (code ?? '').replace(/^rider_(signup|decide|document|status|bank|earning|terms)_/, '');
  return WORDS[key] ?? (code || fallback);
};

const box = 'rounded-2xl border border-gray-200 bg-white p-4 dark:bg-gray-900 dark:border-gray-700';
const input = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm dark:bg-gray-800 dark:border-gray-600 dark:text-white';
const button = 'rounded-lg bg-purple-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50';
const secondary = 'rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800';
const muted = 'text-xs text-gray-500 dark:text-gray-400';

type Confirm = { actionType: string; targetId: string; params: Record<string, unknown>; description: string };
type Send = (body: Record<string, unknown>, done: string, confirm?: Confirm) => Promise<Row | null>;

export default function WaaiioDeliveryRiders() {
  const role = useAdminSession()?.role;
  const [data, setData] = useState<Overview | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reloads, setReloads] = useState(0);
  const stepUp = useStepUp();
  const callbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await adminApiGet(API);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Could not load riders');
      setData(body);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load riders');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const send: Send = async (body, done, confirm) => {
    setError(''); setNotice('');
    let result: Row | null = null;
    const run = async (stepUpId?: string) => {
      const res = await adminApiFetch(API, stepUpId ? { ...body, stepUpId } : body);
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        const words = say(out.code, out.error || 'The change was not saved.');
        const items: string[] = out.detail ? out.detail.split(',') : [];
        const listed = items.filter(d => d !== 'bank_confirm');
        const line = listed.length ? `${words} (${listed.map(d => DOCUMENT_LABELS[d] ?? d.replace(/_/g, ' ')).join(', ')})` : words;
        throw new Error(items.includes('bank_confirm') ? `${line} ${BANK_CONFIRM_MISSING}` : line);
      }
      result = out;
      setNotice(out.riderNotified === false ? `${done} The WhatsApp message could not be delivered: please call the rider.` : done);
      setReloads(n => n + 1);
      await load();
    };
    try {
      if (!confirm) { await run(); return result; }
      const onAuthorized = async (stepUpId: string) => { await run(stepUpId); };
      callbackRef.current = onAuthorized;
      await stepUp.execute({ ...confirm, onAuthorized });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The change was not saved.');
      stepUp.reset();
    }
    return result;
  };

  const shownError = error || (stepUp.state.phase === 'error' ? stepUp.state.error : '');
  const desk = role === 'admin' || role === 'operations';
  const money = role === 'admin' || role === 'finance';

  return (
    <div className="max-w-5xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Waaiio Delivery riders</h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
          Pool rider sign-ups, approvals, bank changes and earnings. Earnings are recorded here; bank transfers made by hand are recorded and confirmed below. Waaiio sends no money from this page.
        </p>
      </div>
      {shownError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-300">{shownError}</p>}
      {notice && <p role="status" className="rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700 dark:bg-green-900/30 dark:text-green-300">{notice}</p>}
      {!data && !error && <p className={muted}>Loading…</p>}
      {data && (
        <>
          {desk && <SignUps data={data} send={send} openId={openId} setOpenId={setOpenId} reloads={reloads} />}
          {desk && <Members rows={data.members} send={send} />}
          {money && <BankChanges rows={data.bankChanges} send={send} />}
          <Earnings rows={data.earnings} send={send} canAdjust={money} />
          {money && <WaaiioDeliveryManualPayments members={data.members} />}
          {role === 'admin' && <Terms terms={data.terms} send={send} />}
        </>
      )}
      <StepUpDialog
        open={stepUp.state.phase === 'awaiting-code' || stepUp.state.phase === 'verifying'}
        description={stepUp.state.description} method={stepUp.state.method}
        error={stepUp.state.error}
        loading={stepUp.state.phase === 'verifying'}
        onSubmit={code => { if (callbackRef.current) void stepUp.submitCode(code, callbackRef.current); }}
        onCancel={() => { stepUp.reset(); callbackRef.current = null; }}
      />
    </div>
  );
}

function SignUps({ data, send, openId, setOpenId, reloads }: {
  data: Overview; send: Send; openId: string | null; setOpenId: (id: string | null) => void; reloads: number;
}) {
  const [phone, setPhone] = useState('');
  return (
    <section className={box} aria-label="Sign-ups">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Sign-ups</h2>
      <div className="mt-2 flex gap-2">
        <input aria-label="Rider phone" className={input} placeholder="Rider's WhatsApp number with country code, e.g. 2348012345678"
          value={phone} onChange={e => setPhone(e.target.value)} />
        <button type="button" className={button} onClick={async () => {
          const out = await send({ action: 'desk_start', phone }, 'Desk sign-up started. The rider finishes orientation and terms on WhatsApp (RIDER JOIN).');
          const id = out?.result?.application?.id;
          if (id) { setOpenId(id); setPhone(''); }
        }}>Start desk sign-up</button>
      </div>
      {data.applications.length === 0 ? <p className={`mt-3 ${muted}`}>No open sign-ups.</p> : (
        <table className="mt-3 w-full text-sm">
          <thead><tr className="text-left text-gray-500"><th>Name</th><th>Phone</th><th>Status</th><th>Via</th><th>Submitted</th><th /></tr></thead>
          <tbody>
            {data.applications.map(a => (
              <tr key={a.id} className="border-t border-gray-100 dark:border-gray-800">
                <td>{a.full_name ?? '—'}</td><td>{a.phone ?? '—'}</td><td>{a.status.replace('_', ' ')}</td><td>{a.channel}</td>
                <td>{when(a.submitted_at)}</td>
                <td><button type="button" className={secondary} onClick={() => setOpenId(a.id)}>Open</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {openId && <Application key={`${openId}-${reloads}`} id={openId} cities={data.cities} send={send} onClose={() => setOpenId(null)} />}
    </section>
  );
}

function Application({ id, cities, send, onClose }: { id: string; cities: Row[]; send: Send; onClose: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [loadError, setLoadError] = useState('');
  const [reason, setReason] = useState('');
  const [override, setOverride] = useState('');
  const [redo, setRedo] = useState<string[]>([]);
  const [ninNote, setNinNote] = useState('');
  useEffect(() => {
    void (async () => {
      const res = await adminApiGet(`${API}?application=${id}`);
      const body = await res.json().catch(() => ({}));
      if (res.ok) setD(body); else setLoadError(body.error || 'Could not open this sign-up');
    })();
  }, [id]);
  if (loadError) return <p role="alert" className="mt-3 text-sm text-red-700">{loadError}</p>;
  if (!d) return <p className={`mt-3 ${muted}`}>Opening…</p>;
  const a = d.application;
  const live = d.documents.filter(doc => !doc.superseded_at && !doc.deleted_at);
  const account = d.accounts.find(x => x.purpose === 'signup' && x.status !== 'cancelled');
  const dups = d.duplicates ?? [];
  const open = a.status === 'in_progress' || a.status === 'more_info';
  const city = cities.find(c => c.id === a.city_id)?.name;

  async function viewDocument(documentId: string) {
    const res = await adminApiFetch(API, { action: 'view_document', documentId });
    const out = await res.json().catch(() => ({}));
    if (res.ok && out.url) window.open(out.url, '_blank', 'noopener,noreferrer');
  }

  return (
    <div className="mt-4 rounded-xl border border-purple-200 p-4 dark:border-purple-800" aria-label="Sign-up details" role="region">
      <div className="flex items-start justify-between">
        <h3 className="font-semibold text-gray-900 dark:text-white">{a.full_name ?? 'No name yet'} · {a.phone} · {a.status.replace('_', ' ')}</h3>
        <button type="button" className={secondary} onClick={onClose}>Close</button>
      </div>
      <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm md:grid-cols-3">
        <div><dt className={muted}>Date of birth</dt><dd>{a.date_of_birth ?? '—'}</dd></div>
        <div><dt className={muted}>City</dt><dd>{city ?? '—'}</dd></div>
        <div><dt className={muted}>Vehicle</dt><dd>{a.vehicle_type ?? '—'} {a.plate_number ?? ''}</dd></div>
        <div><dt className={muted}>ID</dt><dd>{a.id_type ? `${a.id_type.replace('_', ' ')} ending ${a.id_number_last4 ?? '—'}` : '—'}</dd></div>
        <div><dt className={muted}>NIN</dt><dd>{a.nin_last4 ? `ending ${a.nin_last4}` : '—'}</dd></div>
        <div><dt className={muted}>LASRRA / LASDRI</dt><dd>{a.lasrra_held === null ? '—' : a.lasrra_held ? 'Yes' : 'No'} / {a.lasdri_held === null ? '—' : a.lasdri_held ? 'Yes' : 'No'}</dd></div>
        <div><dt className={muted}>Emergency contact</dt><dd>{a.emergency_name ?? '—'} {a.emergency_phone ?? ''}</dd></div>
        <div><dt className={muted}>Orientation</dt><dd>{a.orientation_passed_at ? `Passed ${when(a.orientation_passed_at)}` : 'Not passed'}</dd></div>
        <div><dt className={muted}>Terms</dt><dd>{a.terms_version ? `Version ${a.terms_version} accepted` : 'Not accepted'}</dd></div>
      </dl>

      {dups.length > 0 && (
        <ul className="mt-3 rounded-lg bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-900/30 dark:text-amber-200" aria-label="Duplicate flags">
          {dups.map((x, i) => (
            <li key={i}>{x.what === 'shop_phone' ? 'This number is also a shop’s phone number.'
              : `The same ${x.what.replace('_', ' ')} is on another rider’s sign-up${x.member_status && x.member_status !== 'none' && x.member_status !== 'applied' ? ` (that rider is ${x.member_status}; this blocks approval)` : ''}.`}</li>
          ))}
        </ul>
      )}

      <h4 className="mt-3 text-sm font-medium">Photos</h4>
      {live.length === 0 ? <p className={muted}>No photos yet.</p> : (
        <ul className="mt-1 flex flex-wrap gap-2">
          {live.map(doc => (
            <li key={doc.id}><button type="button" className={secondary} onClick={() => void viewDocument(doc.id)}>View {DOCUMENT_LABELS[doc.kind] ?? doc.kind}</button></li>
          ))}
        </ul>
      )}

      <h4 className="mt-3 text-sm font-medium">Bank account</h4>
      {account ? (
        <p className="text-sm">
          {account.bank_name} ending {account.account_last4} · bank says <strong>{account.resolved_name}</strong> ·{' '}
          <span className={account.name_match === 'pass' ? 'text-green-700' : 'font-semibold text-red-700'}>
            {account.name_match === 'pass' ? 'name matches the ID' : 'name does NOT match the ID'}
          </span>
        </p>
      ) : <p className={muted}>No bank account yet.</p>}
      {account && account.status === 'pending' && !account.rider_confirmed_at && (
        <p className="text-sm text-amber-700 dark:text-amber-300">Waiting for the rider to confirm this account on WhatsApp.</p>
      )}

      {open && <DeskEntry id={id} riderId={a.rider_id} channel={a.channel} cities={cities} send={send} />}

      {a.status === 'submitted' && (
        <div className="mt-4 space-y-2 border-t border-gray-200 pt-3 dark:border-gray-700">
          <h4 className="text-sm font-medium">NIN check {a.nin_check ? `(recorded: ${a.nin_check.replace('_', ' ')})` : ''}</h4>
          <div className="flex gap-2">
            <input aria-label="NIN check note" className={input} placeholder="Note (optional)" value={ninNote} onChange={e => setNinNote(e.target.value)} />
            <button type="button" className={secondary} onClick={() => void send({ action: 'nin_check', applicationId: id, result: 'match', note: ninNote || null }, 'NIN check recorded.')}>NIN matches</button>
            <button type="button" className={secondary} onClick={() => void send({ action: 'nin_check', applicationId: id, result: 'no_match', note: ninNote || null }, 'NIN check recorded.')}>NIN does not match</button>
          </div>
          <h4 className="text-sm font-medium">Decision</h4>
          <textarea aria-label="Decision reason" className={input} placeholder="Reason (needed to reject or ask for more; shown to the rider)" value={reason} onChange={e => setReason(e.target.value)} />
          {account?.name_match === 'mismatch' && (
            <textarea aria-label="Name override reason" className={input} placeholder="The bank name does not match. Why is it still the same person?" value={override} onChange={e => setOverride(e.target.value)} />
          )}
          <fieldset className="text-sm">
            <legend className={muted}>To ask for more, tick what the rider must send again:</legend>
            <div className="mt-1 grid grid-cols-2 gap-1 md:grid-cols-4">
              {REDO_ITEMS.map(([k, label]) => (
                <label key={k} className="flex items-center gap-1">
                  <input type="checkbox" checked={redo.includes(k)} onChange={e => setRedo(r => (e.target.checked ? [...r, k] : r.filter(x => x !== k)))} />{label}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="flex gap-2">
            <button type="button" className={button} onClick={() => void send({ action: 'decide', applicationId: id, decision: 'approve', nameOverrideReason: override || null }, 'Rider approved.',
              { actionType: 'delivery_rider_approve', targetId: id, params: approveStepUpParams(override),
                description: `Approve ${a.phone ?? 'this rider'} as a Waaiio Delivery rider` })}>Approve</button>
            <button type="button" className={secondary} onClick={() => void send({ action: 'decide', applicationId: id, decision: 'more_info', reason, redo }, 'Asked the rider for more.')}>Ask for more</button>
            <button type="button" className={secondary} onClick={() => void send({ action: 'decide', applicationId: id, decision: 'reject', reason }, 'Sign-up rejected.')}>Reject</button>
          </div>
        </div>
      )}
    </div>
  );
}

function DeskEntry({ id, riderId, channel, cities, send }: { id: string; riderId: string; channel: string; cities: Row[]; send: Send }) {
  // A WhatsApp sign-up's name (what the bank account must match) and bank account come only from the rider.
  const riderOwnsPayout = channel === 'whatsapp';
  const fields = riderOwnsPayout ? DESK_FIELDS.filter(([k]) => k !== 'full_name') : DESK_FIELDS;
  const [field, setField] = useState(fields[0][0]);
  const [value, setValue] = useState('');
  const [cityId, setCityId] = useState('');
  const [banks, setBanks] = useState<Array<{ code: string; name: string }> | null>(null);
  const [bankCode, setBankCode] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [kind, setKind] = useState('id_photo');
  const [file, setFile] = useState<File | null>(null);
  const [uploadError, setUploadError] = useState('');

  const typed = (): unknown => {
    if (field === 'lasrra_held' || field === 'lasdri_held') return /^y/i.test(value.trim());
    if (field === 'id_type' || field === 'vehicle_type') return value.trim().toLowerCase();
    return value;
  };

  async function loadBanks() {
    const res = await adminApiGet(`${API}?banks=1`);
    const body = await res.json().catch(() => ({}));
    setBanks(res.ok ? body.banks : []);
  }

  async function upload() {
    setUploadError('');
    if (!file || (file.type !== 'image/jpeg' && file.type !== 'image/png')) { setUploadError('Choose a JPEG or PNG photo.'); return; }
    if (file.size > 5 * 1024 * 1024) { setUploadError('The photo is over 5 MB.'); return; }
    const res = await adminApiFetch(API, { action: 'document_upload_url', applicationId: id, contentType: file.type });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.signedUrl || !String(out.path).startsWith(`${riderId}/`)) { setUploadError(say(out.code, out.error || 'Upload failed.')); return; }
    const put = await fetch(out.signedUrl, { method: 'PUT', headers: { 'content-type': file.type, 'x-upsert': 'false' }, body: file });
    if (!put.ok) { setUploadError('Upload failed.'); return; }
    await send({ action: 'document_confirm', applicationId: id, kind, path: out.path, uploadToken: out.uploadToken }, `${DOCUMENT_LABELS[kind]} added.`);
    setFile(null);
  }

  return (
    <div className="mt-4 space-y-3 border-t border-gray-200 pt-3 dark:border-gray-700" aria-label="Desk entry" role="group">
      <h4 className="text-sm font-medium">Fill in at the desk</h4>
      <div className="flex gap-2">
        <select aria-label="Field" className={input} value={field} onChange={e => setField(e.target.value)}>
          {fields.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
        <input aria-label="Value" className={input} value={value} onChange={e => setValue(e.target.value)} autoComplete="off" />
        <button type="button" className={button} onClick={async () => { await send({ action: 'desk_answer', applicationId: id, field, value: typed() }, 'Saved.'); setValue(''); }}>Save</button>
      </div>
      <div className="flex gap-2">
        <select aria-label="City" className={input} value={cityId} onChange={e => setCityId(e.target.value)}>
          <option value="">City…</option>
          {cities.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <button type="button" className={secondary} disabled={!cityId} onClick={() => void send({ action: 'desk_answer', applicationId: id, field: 'city', value: cityId }, 'City saved.')}>Save city</button>
      </div>
      {riderOwnsPayout ? <p className={muted}>For a WhatsApp sign-up, only the rider can enter the name and the bank account.</p> : (
      <div className="flex gap-2">
        {banks === null ? <button type="button" className={secondary} onClick={() => void loadBanks()}>Add bank account</button> : (
          <>
            <select aria-label="Bank" className={input} value={bankCode} onChange={e => setBankCode(e.target.value)}>
              <option value="">Bank…</option>
              {banks.map(b => <option key={b.code} value={b.code}>{b.name}</option>)}
            </select>
            <input aria-label="Account number" className={input} inputMode="numeric" placeholder="10-digit account number" value={accountNumber}
              onChange={e => setAccountNumber(e.target.value)} autoComplete="off" />
            <button type="button" className={button} disabled={!bankCode} onClick={async () => {
              await send({ action: 'desk_bank', applicationId: id, bankCode, accountNumber }, 'Bank account checked with the bank and saved.');
              setAccountNumber('');
            }}>Check and save</button>
          </>
        )}
      </div>
      )}
      <div className="flex gap-2">
        <select aria-label="Photo kind" className={input} value={kind} onChange={e => setKind(e.target.value)}>
          {Object.entries(DOCUMENT_LABELS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
        </select>
        <input aria-label="Photo file" type="file" accept="image/jpeg,image/png" className="text-sm" onChange={e => setFile(e.target.files?.[0] ?? null)} />
        <button type="button" className={secondary} disabled={!file} onClick={() => void upload()}>Add photo</button>
      </div>
      {uploadError && <p role="alert" className="text-sm text-red-700">{uploadError}</p>}
      <p className={muted}>Orientation and the rider terms are done by the rider on WhatsApp: ask them to send RIDER JOIN.</p>
    </div>
  );
}

function Members({ rows, send }: { rows: Row[]; send: Send }) {
  const [reason, setReason] = useState<Record<string, string>>({});
  const next: Record<string, Array<[string, string]>> = {
    approved: [['paused', 'Pause'], ['suspended', 'Suspend'], ['removed', 'Remove']],
    paused: [['approved', 'Resume'], ['suspended', 'Suspend'], ['removed', 'Remove']],
    suspended: [['approved', 'Reinstate'], ['removed', 'Remove']],
  };
  const done: Record<string, string> = { paused: 'Rider paused.', suspended: 'Rider suspended.', removed: 'Rider removed.', approved: 'Rider can take jobs again.' };
  return (
    <section className={box} aria-label="Riders">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Riders</h2>
      {rows.length === 0 ? <p className={`mt-2 ${muted}`}>No pool riders yet.</p> : (
        <ul className="mt-2 divide-y divide-gray-100 dark:divide-gray-800">
          {rows.map(m => (
            <li key={m.rider_id} className="py-2 text-sm">
              <div><strong>{m.name ?? '—'}</strong> · {m.phone ?? '—'} · {m.status}{m.status_reason ? ` (${m.status_reason})` : ''}
                {m.account && <span className={muted}> · {m.account.bank_name} ending {m.account.account_last4}{m.account.status === 'on_hold' ? `, on hold until ${when(m.account.hold_until)}` : ''}</span>}
              </div>
              {next[m.status] && (
                <div className="mt-1 flex gap-2">
                  <input aria-label={`Reason for ${m.phone}`} className={input} placeholder="Reason (10 to 500 characters)" value={reason[m.rider_id] ?? ''}
                    onChange={e => setReason(r => ({ ...r, [m.rider_id]: e.target.value }))} />
                  {next[m.status].map(([status, label]) => (
                    <button key={status} type="button" className={secondary}
                      onClick={() => void send({ action: 'set_status', riderId: m.rider_id, status, reason: reason[m.rider_id] ?? '' }, done[status])}>{label}</button>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function BankChanges({ rows, send }: { rows: Row[]; send: Send }) {
  const [reason, setReason] = useState<Record<string, string>>({});
  const decide = (c: Row, decision: 'approve' | 'reject') => {
    const r = reason[c.id] ?? '';
    void send({ action: 'bank_decide', accountId: c.id, decision, reason: r },
      decision === 'approve' ? 'Bank change approved. It starts after the 48-hour hold.' : 'Bank change rejected.',
      { actionType: 'delivery_rider_bank_approve', targetId: c.id, params: bankDecisionStepUpParams(decision, r),
        description: `${decision === 'approve' ? 'Approve' : 'Reject'} the bank change for ${c.phone ?? 'this rider'}` });
  };
  return (
    <section className={box} aria-label="Bank changes">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Bank changes</h2>
      {rows.length === 0 ? <p className={`mt-2 ${muted}`}>No bank changes waiting.</p> : (
        <ul className="mt-2 divide-y divide-gray-100 dark:divide-gray-800">
          {rows.map(c => (
            <li key={c.id} className="py-2 text-sm">
              <div>{c.phone ?? '—'} · new: {c.bank_name} ending {c.account_last4} · bank says <strong>{c.resolved_name}</strong> ·{' '}
                {c.name_match === 'pass' ? 'name matches' : <span className="font-semibold text-red-700">name does NOT match</span>} · {c.status.replace('_', ' ')}
                {c.status === 'on_hold' && ` until ${when(c.hold_until)}`}
              </div>
              {c.status === 'awaiting_admin' && (
                <div className="mt-1 flex gap-2">
                  <input aria-label={`Bank change reason ${c.id}`} className={input} placeholder="Reason, e.g. how you checked with the rider" value={reason[c.id] ?? ''}
                    onChange={e => setReason(r => ({ ...r, [c.id]: e.target.value }))} />
                  <button type="button" className={button} onClick={() => decide(c, 'approve')}>Approve</button>
                  <button type="button" className={secondary} onClick={() => decide(c, 'reject')}>Reject</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Earnings({ rows, send, canAdjust }: { rows: Row[]; send: Send; canAdjust: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const keyRef = useRef<string>('');
  return (
    <section className={box} aria-label="Earnings">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Earnings (last 7 days)</h2>
      <p className={muted}>What each rider has earned. Payouts are not part of this page.</p>
      {rows.length === 0 ? <p className={`mt-2 ${muted}`}>No earnings yet.</p> : (
        <table className="mt-2 w-full text-sm">
          <thead><tr className="text-left text-gray-500"><th>When</th><th>Kind</th><th>Amount</th><th>Note</th><th /></tr></thead>
          <tbody>
            {rows.map(e => (
              <tr key={e.id} className="border-t border-gray-100 align-top dark:border-gray-800">
                <td>{when(e.created_at)}</td><td>{e.kind.replace('_', ' ')}</td><td>{naira(e.amount_minor)}</td><td>{e.reason ?? ''}</td>
                <td>
                  {canAdjust && e.kind !== 'adjustment' && (open === e.id ? (
                    <div className="space-y-1">
                      <input aria-label="Correction (₦, minus to reduce)" className={input} placeholder="e.g. -500" value={amount} onChange={ev => setAmount(ev.target.value)} />
                      <input aria-label="Correction reason" className={input} placeholder="Reason" value={reason} onChange={ev => setReason(ev.target.value)} />
                      <button type="button" className={button} onClick={() => {
                        const minor = Math.round(Number(amount) * 100);
                        void send({ action: 'adjust_earning', earningId: e.id, amountMinor: minor, reason, idempotencyKey: keyRef.current },
                          'Earning corrected.',
                          { actionType: 'delivery_rider_adjust', targetId: e.id, params: adjustStepUpParams(minor, keyRef.current, reason),
                            description: `Correct an earning by ${naira(minor)}` });
                      }}>Save correction</button>
                    </div>
                  ) : (
                    <button type="button" className={secondary} onClick={() => {
                      setOpen(e.id); setAmount(''); setReason('');
                      keyRef.current = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${e.id}-${Date.now()}`;
                    }}>Correct</button>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Terms({ terms, send }: { terms: Row | null; send: Send }) {
  const [body, setBody] = useState<string>(terms?.body ?? '');
  const [ownerOk, setOwnerOk] = useState('');
  return (
    <section className={box} aria-label="Rider terms">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Rider terms</h2>
      <p className={muted}>{terms ? `Version ${terms.version} published ${when(terms.published_at)}.` : 'No rider terms published: riders cannot sign up yet.'}</p>
      <textarea aria-label="Rider terms text" className={`${input} mt-2 h-32`} value={body} onChange={e => setBody(e.target.value)} />
      <input aria-label="Owner OK" className={`${input} mt-2`} placeholder="Owner’s OK: where and when they approved this text" value={ownerOk} onChange={e => setOwnerOk(e.target.value)} />
      <button type="button" className={`${button} mt-2`} onClick={() => void send({ action: 'publish_terms', body, ownerOkRef: ownerOk },
        'New rider terms published. Riders accept them when they next sign up.',
        { actionType: 'delivery_setting_change', targetId: 'rider_terms', params: riderTermsStepUpParams(body, ownerOk), description: 'Publish new rider terms' })}>Publish new terms</button>
    </section>
  );
}
