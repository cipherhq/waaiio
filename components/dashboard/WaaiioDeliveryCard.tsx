'use client';
/**
 * Waaiio Delivery card in Settings → Payments, next to Delivery Zones (requirements r3.1 WD-F1–F5, OL4; M603).
 *
 * Hidden while Waaiio's platform switch is off. Otherwise: "not available in your area yet" outside an open
 * city or plan; the pickup location (server-geocoded and approved by Waaiio); the shop terms with the
 * prohibited items; and the shop's own switch, which the server refuses without the current terms accepted
 * and a pickup location (OL-T2). Approved wording W-D40–W-D43.
 */
import { useCallback, useEffect, useState } from 'react';
import AddressAutocomplete from '@/components/ui/AddressAutocomplete';

interface PickupRow { id: string; version: number; formatted_address: string; lat: number; lng: number; notes: string | null;
  pickup_phone: string; geocode_distance_m: number; needs_review?: boolean }
interface ShopState {
  platform_enabled: boolean; plan_ok: boolean; area_open: boolean; enabled: boolean;
  accepted_terms_version: number | null;
  terms: { version: number; body: string; prohibited_items: string[] } | null;
  approved: PickupRow | null; pending: PickupRow | null; last_rejected_reason: string | null;
  profile_lat: number | null; profile_lng: number | null; business_phone: string | null;
}
interface Candidate { placeId: string; formattedAddress: string; lat: number; lng: number }

/** Plain words for the server's refusal codes. */
const WORDS: Record<string, string> = {
  pin_too_far: 'Your pin is more than 150 m from the address we found.',
  country_mismatch: 'That address is not in your country.',
  outside_service_area: 'Waaiio Delivery is not available in your area yet.',
  plan: 'Waaiio Delivery is not available in your area yet.',
  platform_off: 'Waaiio Delivery is not available in your area yet.',
  invalid_phone: 'Check the pickup phone number.',
  notes_too_long: 'Pickup notes can be up to 200 characters.',
  maps_unavailable: 'Address search is not available right now. Please try again later.',
  not_found: 'We could not find that address. Check it and try again.',
  no_terms: 'Waaiio Delivery is not available in your area yet.',
  terms_not_accepted: 'Accept the Waaiio Delivery shop terms first.',
  pickup_required: 'Set your pickup location first.',
  invalid_location: 'Something went wrong. Please try again.',
  not_owner: 'Something went wrong. Please try again.',
  not_available: 'Waaiio Delivery is not available in your area yet.',
};
/** A known code gets its plain words; a raw code never reaches the shop (unknown codes get the fallback). */
const say = (code: string | undefined, fallback: string) => (code ? WORDS[code] ?? fallback : fallback);

function metresBetween(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const r = 6371008.8, rad = Math.PI / 180;
  const h = Math.sin(((bLat - aLat) * rad) / 2) ** 2
    + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(((bLng - aLng) * rad) / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(h));
}

export function WaaiioDeliveryCard({ businessId, countryCode }: { businessId: string; countryCode?: string }) {
  const [state, setState] = useState<ShopState | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [typed, setTyped] = useState('');
  const [pin, setPin] = useState<{ lat: number; lng: number } | null>(null);
  const [farBy, setFarBy] = useState<number | null>(null);
  const [notes, setNotes] = useState('');
  const [phone, setPhone] = useState('');
  const [accepted, setAccepted] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/waaiio-delivery/shop?businessId=${encodeURIComponent(businessId)}`);
      if (!res.ok) { setState(null); return; }
      const body = await res.json();
      setState(body.state as ShopState);
    } catch {
      setState(null);
    }
  }, [businessId]);
  useEffect(() => { void load(); }, [load]);

  async function post(body: Record<string, unknown>) {
    const res = await fetch('/api/waaiio-delivery/shop', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ businessId, ...body }),
    });
    return { ok: res.ok, body: await res.json().catch(() => ({})) as Record<string, any> };
  }

  async function lookup() {
    setError(''); setBusy(true);
    try {
      const r = await post({ action: 'lookup', address: typed });
      if (!r.ok) { setError(r.body.code ? say(r.body.code, 'Something went wrong. Please try again.') : (r.body.error || 'Something went wrong.')); return; }
      setCandidate(r.body.candidate as Candidate);
      setPin(null); setFarBy(null);
    } finally { setBusy(false); }
  }

  async function confirm(requestReview = false) {
    if (!candidate) return;
    setError(''); setBusy(true);
    try {
      const r = await post({ action: 'submit_pickup', placeId: candidate.placeId, pinLat: pin?.lat ?? null, pinLng: pin?.lng ?? null,
        notes, phone, requestReview });
      if (!r.ok) {
        if (r.body.code === 'pin_too_far') setFarBy(Number(r.body.distanceM));
        setError(r.body.code ? say(r.body.code, 'Something went wrong. Please try again.') : (r.body.error || 'Your pickup location was not saved. Please try again.'));
        return;
      }
      setCandidate(null); setPin(null); setFarBy(null);
      await load();
    } finally { setBusy(false); }
  }

  function movePin() {
    setError('');
    if (!navigator.geolocation) { setError('Your browser cannot share your location.'); return; }
    navigator.geolocation.getCurrentPosition(
      p => { setPin({ lat: p.coords.latitude, lng: p.coords.longitude }); setFarBy(null); },
      () => setError('We could not read your location. Allow location access and try again.'),
      { enableHighAccuracy: true, timeout: 15_000 },
    );
  }

  async function setEnabled(enabled: boolean) {
    setError(''); setBusy(true);
    try {
      const r = await post({ action: 'set_enabled', enabled, termsVersion: enabled ? state?.terms?.version ?? null : null });
      if (!r.ok) { setError(r.body.code ? say(r.body.code, 'Something went wrong. Please try again.') : (r.body.error || 'Your change was not saved. Please try again.')); return; }
      await load();
    } finally { setBusy(false); }
  }

  if (!state || !state.platform_enabled) return null;

  const available = state.plan_ok && state.area_open;
  const shown = state.pending ?? state.approved;
  const differs = shown && state.profile_lat !== null && state.profile_lng !== null
    && metresBetween(Number(state.profile_lat), Number(state.profile_lng), Number(shown.lat), Number(shown.lng)) > 1000;
  const termsCurrent = state.terms && state.accepted_terms_version === state.terms.version;

  return (
    <section aria-label="Waaiio Delivery" className="rounded-lg border border-gray-200 bg-white p-4 shadow-sm">
      <h3 className="text-sm font-bold text-gray-900">Waaiio Delivery</h3>
      <p className="mt-1 text-xs text-gray-500">
        Waaiio Delivery: Waaiio riders deliver your orders. Customers pay the delivery fee to Waaiio when they pay for their order. You keep your item money as usual.
      </p>
      {!available ? (
        <p className="mt-3 text-sm text-gray-700">Waaiio Delivery is not available in your area yet.</p>
      ) : (
        <div className="mt-3 space-y-4">
          {error && <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

          <div>
            <h4 className="text-xs font-semibold uppercase text-gray-500">Pickup location</h4>
            {state.approved && <p className="mt-1 text-sm text-gray-800">{state.approved.formatted_address}</p>}
            {state.pending && (
              <p className="mt-1 text-sm text-amber-700">
                {state.approved ? 'Waiting for Waaiio to approve your new pickup location.' : 'Waiting for Waaiio to approve your pickup location.'}
              </p>
            )}
            {!state.pending && state.last_rejected_reason && (
              <p className="mt-1 text-sm text-red-700">Waaiio could not approve your pickup location: {state.last_rejected_reason}</p>
            )}
            {differs && <p className="mt-1 text-sm text-gray-700">Your business address and your pickup location are different. Riders go to the pickup location.</p>}

            {!candidate ? (
              <div className="mt-2 space-y-2">
                <AddressAutocomplete countryCode={countryCode}
                  onManualChange={v => setTyped(v)}
                  onSelect={r => {
                    if (r.placeId && typeof r.latitude === 'number' && typeof r.longitude === 'number') {
                      setCandidate({ placeId: r.placeId, formattedAddress: r.formattedAddress || r.address, lat: r.latitude, lng: r.longitude });
                    }
                  }} />
                <button type="button" disabled={busy || typed.trim() === ''} onClick={lookup}
                  className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 disabled:opacity-50">Find this address</button>
              </div>
            ) : (
              <div className="mt-2 space-y-2 rounded-md bg-gray-50 p-3">
                <p className="text-sm text-gray-800">{candidate.formattedAddress}</p>
                <p className="text-sm font-medium text-gray-900">Is this exactly where riders collect orders?</p>
                {pin && <p className="text-xs text-gray-500">Pin moved to where you are now.</p>}
                <label className="block text-xs text-gray-600">Pickup notes (gate, floor, landmark)
                  <input aria-label="Pickup notes" maxLength={200} value={notes} onChange={e => setNotes(e.target.value)}
                    className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm" />
                </label>
                <label className="block text-xs text-gray-600">Pickup phone
                  <input aria-label="Pickup phone" value={phone} placeholder={state.business_phone ?? ''} onChange={e => setPhone(e.target.value)}
                    className="mt-1 w-full rounded-md border border-gray-300 px-2 py-1.5 text-sm" />
                </label>
                <div className="flex flex-wrap gap-2">
                  <button type="button" disabled={busy} onClick={() => confirm(false)}
                    className="rounded-md bg-brand px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50">Yes, this is right</button>
                  <button type="button" disabled={busy} onClick={movePin}
                    className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700">Move the pin</button>
                  {farBy !== null && (
                    <button type="button" disabled={busy} onClick={() => confirm(true)}
                      className="rounded-md border border-amber-400 px-3 py-1.5 text-sm text-amber-800">Ask Waaiio to check my pin</button>
                  )}
                </div>
              </div>
            )}
          </div>

          {state.terms ? (
            <div>
              <h4 className="text-xs font-semibold uppercase text-gray-500">Waaiio Delivery shop terms (version {state.terms.version})</h4>
              <p className="mt-1 whitespace-pre-line text-sm text-gray-700">{state.terms.body}</p>
              <p className="mt-2 text-sm font-medium text-gray-800">Never hand a Waaiio rider:</p>
              <ul className="ml-5 list-disc text-sm text-gray-700">{state.terms.prohibited_items.map(i => <li key={i}>{i}</li>)}</ul>
              {!termsCurrent && (
                <label className="mt-2 flex items-center gap-2 text-sm text-gray-800">
                  <input type="checkbox" checked={accepted} onChange={e => setAccepted(e.target.checked)} />
                  I accept the Waaiio Delivery shop terms
                </label>
              )}
            </div>
          ) : null}

          <label className="flex items-center gap-2 text-sm font-medium text-gray-900">
            <input type="checkbox" role="switch" aria-label="Use Waaiio Delivery" checked={state.enabled} disabled={busy
              || (!state.enabled && (!state.terms || !(termsCurrent || accepted) || !(state.approved || state.pending)))}
              onChange={e => setEnabled(e.target.checked)} />
            Use Waaiio Delivery
          </label>
        </div>
      )}
    </section>
  );
}
