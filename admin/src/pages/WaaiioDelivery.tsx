/**
 * Waaiio Delivery admin (requirements r3.1 §10b PR-1, WD-F40; M603). Switched off until the Owner turns the
 * platform switch on at G-PILOT.
 *
 *  - Pickup approvals (admin, operations): approve or reject each shop's confirmed pickup location.
 *  - On-call admin (admin, operations): who covers each city's dispatch desk each day (OL2).
 *  - Tariffs (admin, finance): versions, a new version with step-up, and a test calculator.
 *  - Settings, service area and shop terms (admin): tighten freely; loosening needs a recorded Owner OK.
 *
 * Every change is checked again on the server and inside the database; this page only shapes the request.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { useAdminSession } from '@/components/AdminLayout';
import {
  cityAreaStepUpParams, settingStepUpParams, tariffStepUpParams, termsStepUpParams, type TariffInput,
} from '../../../lib/waaiio-delivery/step-up-params';

type Row = Record<string, any>;
interface Overview {
  cities: Row[]; tariffs: Row[]; settings: Row[]; changes: Row[]; terms: Row | null; onCall: Row[];
  pendingPickups: Row[]; admins: Array<{ id: string; email: string; role: string }>; role: string;
}

const naira = (minor: number | null | undefined) => (minor === null || minor === undefined ? '—' : `₦${(Number(minor) / 100).toLocaleString('en-NG')}`);

/** Plain words for the server's refusal codes. An unknown code shows as it is. */
const WORDS: Record<string, string> = {
  owner_ok_required: 'This change makes delivery looser. Record the Owner’s OK (where and when they said yes) first.',
  reason_required: 'Write a reason (10 to 500 characters).',
  override_reason_required: 'The pin is more than 150 m from the address. Write why it is still right.',
  not_pending: 'This location was already decided or replaced.',
  unchanged: 'Nothing changed.',
  desk_hours_order: 'The desk must open before it closes.',
  radius_order: 'The first offer radius cannot be wider than the widest radius.',
  out_of_range: 'That value is outside the allowed range.',
  waaiio_share_negative: 'At some distance the rider would be paid more than the customer pays. Change the tariff.',
  maximum_below_minimum: 'The maximum price is below the minimum price.',
  not_an_admin: 'That person is not a Waaiio admin.',
  day_out_of_range: 'Choose a day from today to 60 days ahead.',
  prohibited_items_required: 'List at least one prohibited item.',
  body_length: 'The terms text is too short or too long.',
  invalid_area: 'Check the centre and the radius.',
  step_up_required: 'Confirmation expired. Please try again.',
};
const say = (code: string | undefined, fallback: string) => {
  const key = (code ?? '').replace(/^(pickup_decide|tariff|setting|city|terms|on_call)_/, '');
  return WORDS[key] ?? (code || fallback);
};

const box = 'rounded-2xl border border-gray-200 bg-white p-4 dark:bg-gray-900 dark:border-gray-700';
const input = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm dark:bg-gray-800 dark:border-gray-600 dark:text-white';
const button = 'rounded-lg bg-purple-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50';
const secondary = 'rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800';

export default function WaaiioDelivery() {
  const role = useAdminSession()?.role;
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const stepUp = useStepUp();
  const callbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await adminApiGet('/api/admin/waaiio-delivery');
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Could not load Waaiio Delivery');
      setData(body);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load Waaiio Delivery');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  /** POST an action; a step-up is asked first when `confirm` is given. */
  async function send(body: Record<string, unknown>, done: string, confirm?: { actionType: string; targetId: string; params: Record<string, unknown>; description: string }) {
    setError(''); setNotice('');
    const run = async (stepUpId?: string) => {
      const res = await adminApiFetch('/api/admin/waaiio-delivery', stepUpId ? { ...body, stepUpId } : body);
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(say(out.code, out.error || 'The change was not saved.'));
      setNotice(done);
      await load();
      return out;
    };
    try {
      if (!confirm) return await run();
      const onAuthorized = async (stepUpId: string) => { await run(stepUpId); };
      callbackRef.current = onAuthorized;
      await stepUp.execute({ ...confirm, onAuthorized });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The change was not saved.');
      stepUp.reset();
    }
    return null;
  }

  const shownError = error || (stepUp.state.phase === 'error' ? stepUp.state.error : '');
  const isAdmin = role === 'admin';
  const desk = role === 'admin' || role === 'operations';
  const tariffs = role === 'admin' || role === 'finance';
  const platformOn = data?.settings.find(s => s.key === 'waaiio_delivery_enabled')?.value === true;
  // M619: the sign-up-only switch opens rider sign-up while customers still can't order.
  const signupOnly = !platformOn && data?.settings.find(s => s.key === 'waaiio_delivery_rider_signup_enabled')?.value === true;

  return (
    <div className="max-w-5xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Waaiio Delivery</h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
          Pickup approvals, the on-call admin, tariffs and delivery settings. Customers see nothing yet.
        </p>
        {data && (
          <p className={`mt-2 inline-block rounded-full px-3 py-1 text-xs font-semibold ${platformOn ? 'bg-green-100 text-green-800' : signupOnly ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-700'}`}>
            {platformOn ? 'Waaiio Delivery is ON' : signupOnly ? 'Rider sign-up only (customers can’t order yet)' : 'Waaiio Delivery is OFF'}
          </p>
        )}
      </div>
      {shownError && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{shownError}</div>}
      {notice && <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-700">{notice}</div>}
      {!data ? <p className="text-sm text-gray-500">Loading…</p> : (
        <>
          {desk && <PickupApprovals rows={data.pendingPickups} send={send} />}
          {desk && <OnCall data={data} send={send} />}
          {tariffs && <Tariffs data={data} send={send} />}
          {isAdmin && <Settings data={data} send={send} />}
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

type Send = (body: Record<string, unknown>, done: string,
  confirm?: { actionType: string; targetId: string; params: Record<string, unknown>; description: string }) => Promise<unknown>;

function PickupApprovals({ rows, send }: { rows: Row[]; send: Send }) {
  const [reason, setReason] = useState<Record<string, string>>({});
  return (
    <section className={box} aria-label="Pickup approvals">
      <h2 className="font-semibold text-gray-900 dark:text-white">Pickup approvals ({rows.length})</h2>
      {rows.length === 0 ? <p className="mt-2 text-sm text-gray-500">No pickup locations are waiting.</p> : (
        <ul className="mt-3 divide-y divide-gray-100 dark:divide-gray-800">
          {rows.map(p => {
            const far = Number(p.geocode_distance_m) > 150;
            return (
              <li key={p.id} className="space-y-2 py-3 text-sm">
                <div className="font-medium text-gray-900 dark:text-white">{p.business_name} — version {p.version}</div>
                <div className="text-gray-600 dark:text-gray-300">{p.formatted_address}</div>
                <div className="text-gray-500">
                  Pin {Number(p.geocode_distance_m)} m from the address{far ? ' · shop asked us to check' : ''}
                  {p.profile_distance_m !== null && p.profile_distance_m > 1000 ? ` · ${(p.profile_distance_m / 1000).toFixed(1)} km from the shop's profile location` : ''}
                  {p.notes ? ` · Notes: ${p.notes}` : ''} · Phone {p.pickup_phone}
                </div>
                <a className="text-purple-600 underline" target="_blank" rel="noreferrer noopener"
                  href={`https://www.google.com/maps/search/?api=1&query=${Number(p.lat)},${Number(p.lng)}`}>Open the pin in Google Maps</a>
                <input className={input} placeholder={far ? 'Why the pin is right (needed to approve) or why you reject' : 'Reason (needed to reject)'}
                  value={reason[p.id] ?? ''} onChange={e => setReason(r => ({ ...r, [p.id]: e.target.value }))} />
                <div className="flex gap-2">
                  <button type="button" className={button}
                    onClick={() => send({ action: 'decide_pickup', locationId: p.id, decision: 'approve', overrideReason: far ? reason[p.id] ?? '' : null },
                      'Pickup location approved.')}>Approve</button>
                  <button type="button" className={secondary}
                    onClick={() => send({ action: 'decide_pickup', locationId: p.id, decision: 'reject', reason: reason[p.id] ?? '' },
                      'Pickup location rejected. The shop sees your reason.')}>Reject</button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function OnCall({ data, send }: { data: Overview; send: Send }) {
  const days = useMemo(() => Array.from({ length: 14 }, (_, i) => new Date(Date.now() + i * 86_400_000).toISOString().slice(0, 10)), []);
  const name = (id: string) => data.admins.find(a => a.id === id)?.email ?? id.slice(0, 8);
  return (
    <section className={box} aria-label="On-call admin">
      <h2 className="font-semibold text-gray-900 dark:text-white">On-call admin</h2>
      <p className="text-sm text-gray-500">With nobody on call, customers are not offered Waaiio Delivery that day.</p>
      {data.cities.map(c => (
        <div key={c.id} className="mt-3">
          <h3 className="text-sm font-medium text-gray-800 dark:text-gray-200">{c.name}</h3>
          <table className="mt-1 w-full text-sm">
            <tbody>
              {days.map(day => {
                const current = data.onCall.find(o => o.city_id === c.id && o.day === day);
                return (
                  <tr key={day} className="border-t border-gray-100 dark:border-gray-800">
                    <td className="py-1 pr-2 text-gray-600">{day}</td>
                    <td className="py-1">
                      <select aria-label={`On call ${c.name} ${day}`} className={input} value={current?.admin_user_id ?? ''}
                        onChange={e => send({ action: 'set_on_call', cityId: c.id, day, adminUserId: e.target.value || null },
                          e.target.value ? `${name(e.target.value)} is on call on ${day}.` : `Nobody is on call on ${day}.`)}>
                        <option value="">Nobody</option>
                        {data.admins.map(a => <option key={a.id} value={a.id}>{a.email} ({a.role})</option>)}
                      </select>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ))}
    </section>
  );
}

const TARIFF_FIELDS: Array<{ key: keyof TariffInput; label: string; money?: boolean; optional?: boolean }> = [
  { key: 'base_fee_minor', label: 'Base fee (₦)', money: true },
  { key: 'per_km_minor', label: 'Per km (₦)', money: true },
  { key: 'minimum_fee_minor', label: 'Minimum price (₦)', money: true },
  { key: 'maximum_fee_minor', label: 'Maximum price (₦, blank = none)', money: true, optional: true },
  { key: 'max_distance_km', label: 'Longest trip (km)' },
  { key: 'rounding_step_minor', label: 'Round up to (₦)', money: true },
  { key: 'rider_share_bps', label: 'Rider share (%)' },
  { key: 'min_rider_pay_minor', label: 'Minimum rider pay (₦)', money: true },
];

/** Form values (naira, percent) ↔ tariff (minor units, basis points). */
function toTariff(form: Record<string, string>): TariffInput {
  const n = (k: string) => Number(form[k]);
  const money = (k: string) => Math.round(n(k) * 100);
  return {
    base_fee_minor: money('base_fee_minor'), per_km_minor: money('per_km_minor'), minimum_fee_minor: money('minimum_fee_minor'),
    maximum_fee_minor: (form.maximum_fee_minor ?? '').trim() === '' ? null : money('maximum_fee_minor'),
    max_distance_km: n('max_distance_km'), rounding_step_minor: money('rounding_step_minor'),
    rider_share_bps: Math.round(n('rider_share_bps') * 100), min_rider_pay_minor: money('min_rider_pay_minor'),
  };
}
function toForm(t: Row): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of TARIFF_FIELDS) {
    const v = t[f.key];
    out[f.key] = v === null || v === undefined ? '' : f.key === 'rider_share_bps' ? String(Number(v) / 100)
      : f.money ? String(Number(v) / 100) : String(Number(v));
  }
  return out;
}

function Tariffs({ data, send }: { data: Overview; send: Send }) {
  const [cityId, setCityId] = useState<string>(data.cities[0]?.id ?? '');
  const history = data.tariffs.filter(t => t.city_id === cityId);
  const current = history[0];
  const [form, setForm] = useState<Record<string, string>>(() => (current ? toForm(current) : {}));
  const [reason, setReason] = useState('');
  const [tariffOwnerOk, setTariffOwnerOk] = useState('');
  const [km, setKm] = useState('10');
  const [address, setAddress] = useState('');
  const [businessId, setBusinessId] = useState('');
  const [result, setResult] = useState('');

  async function calculate(body: Record<string, unknown>) {
    setResult('');
    const res = await adminApiFetch('/api/admin/waaiio-delivery', { action: 'quote', ...body });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) { setResult(say(out.code, out.error || 'Could not calculate')); return; }
    const q = out.quote;
    setResult(q.offered
      ? `Customer pays ${naira(q.feeMinor)} · rider gets ${naira(q.riderPayMinor)} · Waaiio keeps ${naira(q.waaiioShareMinor)} (${(q.roadTenthsKm / 10).toFixed(1)} km)`
      : `Not offered: ${q.reason}${q.blockers?.length ? ` (also: ${q.blockers.join(', ')})` : ''}`);
  }

  const tariff = toTariff(form);
  return (
    <section className={box} aria-label="Tariffs">
      <h2 className="font-semibold text-gray-900 dark:text-white">Tariffs</h2>
      <select aria-label="City" className={`${input} mt-2 max-w-xs`} value={cityId} onChange={e => {
        setCityId(e.target.value);
        const t = data.tariffs.find(x => x.city_id === e.target.value);
        setForm(t ? toForm(t) : {});
      }}>
        {data.cities.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
      <table className="mt-3 w-full text-sm">
        <thead><tr className="text-left text-gray-500"><th>Version</th><th>Base</th><th>Per km</th><th>Min</th><th>Max</th><th>Km</th><th>Rider</th><th>Reason</th></tr></thead>
        <tbody>
          {history.map(t => (
            <tr key={t.id} className="border-t border-gray-100 dark:border-gray-800">
              <td>v{t.version}</td><td>{naira(t.base_fee_minor)}</td><td>{naira(t.per_km_minor)}</td><td>{naira(t.minimum_fee_minor)}</td>
              <td>{naira(t.maximum_fee_minor)}</td><td>{Number(t.max_distance_km)}</td><td>{Number(t.rider_share_bps) / 100}% (min {naira(t.min_rider_pay_minor)})</td>
              <td className="text-gray-500">{t.reason}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3 className="mt-4 text-sm font-medium text-gray-800 dark:text-gray-200">Test calculator</h3>
      <div className="mt-1 flex flex-wrap items-end gap-2">
        <label className="text-sm">Road km<input aria-label="Road km" className={input} value={km} onChange={e => setKm(e.target.value)} /></label>
        <button type="button" className={secondary} onClick={() => calculate({ cityId, km: Number(km) })}>Price with the current tariff</button>
        <button type="button" className={secondary} onClick={() => calculate({ km: Number(km), tariff })}>Price with the form below</button>
      </div>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <input aria-label="Shop id" className={`${input} max-w-xs`} placeholder="Shop id" value={businessId} onChange={e => setBusinessId(e.target.value)} />
        <input aria-label="Drop-off address" className={`${input} max-w-sm`} placeholder="Drop-off address" value={address} onChange={e => setAddress(e.target.value)} />
        <button type="button" className={secondary} onClick={() => calculate({ businessId, address })}>Price this address</button>
      </div>
      {result && <p className="mt-2 text-sm text-gray-800 dark:text-gray-200" data-testid="quote-result">{result}</p>}

      <h3 className="mt-4 text-sm font-medium text-gray-800 dark:text-gray-200">New version</h3>
      <div className="mt-1 grid grid-cols-2 gap-2 md:grid-cols-4">
        {TARIFF_FIELDS.map(f => (
          <label key={f.key} className="text-xs text-gray-600">{f.label}
            <input aria-label={f.label} className={input} value={form[f.key] ?? ''} onChange={e => setForm(v => ({ ...v, [f.key]: e.target.value }))} />
          </label>
        ))}
      </div>
      <input aria-label="Tariff reason" className={`${input} mt-2`} placeholder="Reason for the change" value={reason} onChange={e => setReason(e.target.value)} />
      <input aria-label="Tariff Owner OK" className={`${input} mt-2`} placeholder="Owner OK reference (needed for a longer maximum distance)" value={tariffOwnerOk} onChange={e => setTariffOwnerOk(e.target.value)} />
      <button type="button" className={`${button} mt-2`} disabled={!cityId}
        onClick={() => send({ action: 'create_tariff', cityId, tariff, reason, ownerOkRef: tariffOwnerOk }, 'New tariff version saved.',
          { actionType: 'delivery_tariff_create', targetId: cityId, params: tariffStepUpParams(tariff, reason, tariffOwnerOk), description: 'Save a new delivery tariff version' })}>
        Save new version
      </button>
    </section>
  );
}

function Settings({ data, send }: { data: Overview; send: Send }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [ownerOk, setOwnerOk] = useState('');
  const city = data.cities[0];
  const [area, setArea] = useState({ lat: String(city?.centre_lat ?? ''), lng: String(city?.centre_lng ?? ''), radius: String(city?.radius_km ?? ''), active: Boolean(city?.active) });
  const [termsBody, setTermsBody] = useState<string>(data.terms?.body ?? '');
  const [items, setItems] = useState<string>((data.terms?.prohibited_items ?? []).join('\n'));
  const ok = ownerOk.trim() === '' ? null : ownerOk;

  function changeSetting(key: string, current: unknown) {
    const raw = values[key] ?? String(current);
    const value: number | boolean = typeof current === 'boolean' ? raw === 'true' : Number(raw);
    void send({ action: 'set_setting', key, value, reason, ownerOkRef: ok }, `${key} saved.`,
      { actionType: 'delivery_setting_change', targetId: key, params: settingStepUpParams(value, reason, ok), description: `Change ${key}` });
  }

  return (
    <section className={box} aria-label="Delivery settings">
      <h2 className="font-semibold text-gray-900 dark:text-white">Settings, service area and shop terms</h2>
      <p className="text-sm text-gray-500">
        Making delivery stricter needs only a reason. Making it looser (or any change marked “Owner only”) also needs the Owner’s OK, written below.
      </p>
      <div className="mt-2 grid gap-2 md:grid-cols-2">
        <input aria-label="Reason" className={input} placeholder="Reason (10–500 characters)" value={reason} onChange={e => setReason(e.target.value)} />
        <input aria-label="Owner OK" className={input} placeholder="Owner OK: where and when the Owner said yes" value={ownerOk} onChange={e => setOwnerOk(e.target.value)} />
      </div>
      <table className="mt-3 w-full text-sm">
        <tbody>
          {data.settings.map(s => (
            <tr key={s.key} className="border-t border-gray-100 dark:border-gray-800">
              <td className="py-1 pr-2"><div className="font-medium">{s.key}</div><div className="text-xs text-gray-500">{s.description}{s.rule === 'owner_only' ? ' · Owner only' : ''}</div></td>
              <td className="py-1 pr-2">
                {typeof s.value === 'boolean' ? (
                  <select aria-label={s.key} className={input} value={values[s.key] ?? String(s.value)} onChange={e => setValues(v => ({ ...v, [s.key]: e.target.value }))}>
                    <option value="true">on</option><option value="false">off</option>
                  </select>
                ) : (
                  <input aria-label={s.key} className={input} value={values[s.key] ?? String(s.value)} onChange={e => setValues(v => ({ ...v, [s.key]: e.target.value }))} />
                )}
              </td>
              <td className="py-1"><button type="button" className={secondary} onClick={() => changeSetting(s.key, s.value)}>Save</button></td>
            </tr>
          ))}
        </tbody>
      </table>

      {city && (
        <>
          <h3 className="mt-4 text-sm font-medium text-gray-800 dark:text-gray-200">{city.name} service area</h3>
          <div className="mt-1 grid grid-cols-2 gap-2 md:grid-cols-4">
            <input aria-label="Centre latitude" className={input} placeholder="Centre latitude" value={area.lat} onChange={e => setArea(a => ({ ...a, lat: e.target.value }))} />
            <input aria-label="Centre longitude" className={input} placeholder="Centre longitude" value={area.lng} onChange={e => setArea(a => ({ ...a, lng: e.target.value }))} />
            <input aria-label="Radius km" className={input} placeholder="Radius (km)" value={area.radius} onChange={e => setArea(a => ({ ...a, radius: e.target.value }))} />
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={area.active} onChange={e => setArea(a => ({ ...a, active: e.target.checked }))} />City active</label>
          </div>
          <button type="button" className={`${button} mt-2`} onClick={() => {
            const a = { centreLat: Number(area.lat), centreLng: Number(area.lng), radiusKm: Number(area.radius), active: area.active };
            void send({ action: 'set_city_area', cityId: city.id, ...a, reason, ownerOkRef: ok }, 'Service area saved.',
              { actionType: 'delivery_setting_change', targetId: city.id, params: cityAreaStepUpParams(a, reason, ok), description: `Change the ${city.name} service area` });
          }}>Save service area</button>
        </>
      )}

      <h3 className="mt-4 text-sm font-medium text-gray-800 dark:text-gray-200">
        Shop terms {data.terms ? `(version ${data.terms.version} published)` : '(none published — shops cannot turn Waaiio Delivery on)'}
      </h3>
      <textarea aria-label="Terms text" className={`${input} mt-1 h-32`} value={termsBody} onChange={e => setTermsBody(e.target.value)} />
      <textarea aria-label="Prohibited items" className={`${input} mt-1 h-20`} placeholder="Prohibited items, one per line" value={items} onChange={e => setItems(e.target.value)} />
      <button type="button" className={`${button} mt-2`} onClick={() => {
        const list = items.split('\n');
        void send({ action: 'publish_terms', body: termsBody, prohibitedItems: list, ownerOkRef: ownerOk }, 'New shop terms published. Every shop must accept them again.',
          { actionType: 'delivery_setting_change', targetId: 'shop_terms', params: termsStepUpParams(termsBody, list, ownerOk), description: 'Publish new Waaiio Delivery shop terms' });
      }}>Publish new terms</button>

      <h3 className="mt-4 text-sm font-medium text-gray-800 dark:text-gray-200">Recent changes</h3>
      <ul className="mt-1 text-xs text-gray-600 dark:text-gray-400">
        {data.changes.map(c => (
          <li key={c.id}>{new Date(c.created_at).toLocaleString()} · {c.setting_key} {c.target !== c.setting_key ? `(${c.target})` : ''}: {JSON.stringify(c.old_value)} → {JSON.stringify(c.new_value)} · {c.direction}{c.owner_ok_ref ? ` · Owner OK: ${c.owner_ok_ref}` : ''} · {c.reason}</li>
        ))}
      </ul>
    </section>
  );
}
