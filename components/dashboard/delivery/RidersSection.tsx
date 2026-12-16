'use client';

/**
 * Rider dispatch step 1 (F1–F4, F7, F63–F68, S-W1 to S-W7b): add riders, see their state, pause, resume,
 * remove, re-invite or get a fresh join link, and the shop's delivery settings. Owner only; renders nothing
 * while rider dispatch is switched off (GET /api/riders returns enabled:false) or the caller is not the owner.
 */
import { useCallback, useEffect, useState } from 'react';
import { RIDER_COPY as C, shopTime } from '@/lib/rider-dispatch/copy';
import { PhoneInput } from '@/components/auth/PhoneInput';
import type { CountryCode } from '@/lib/constants';

interface Rider {
  id: string; name: string; phone: string; status: string; since: string | null; invitedAt: string | null;
  inviteExpired: boolean; inviteFailed: boolean; onDutySince: string | null; jobRef: string | null; jobRefs?: string[];
}
interface Settings { dispatch_enabled: boolean; prep_minutes: number | null; lead_minutes: number }
interface Data { enabled: boolean; planOk?: boolean; settings?: Settings; riders?: Rider[] }

const PREP = [0, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240];
const LEAD = [0, 5, 10, 15, 20, 30, 45, 60];

function addError(reason: unknown): string {
  if (reason === 'duplicate') return C.duplicate;
  if (reason === 'invalid_phone') return C.invalidPhone;
  if (reason === 'daily_limit' || reason === 'owner_daily_limit' || reason === 'once_a_day' || reason === 'no_more') return C.dailyLimit;
  if (reason === 'plan') return C.planNeeded;
  return C.failed;
}

/** Copy and Share for the invite link the server built (Owner 2026-12-10). Share opens the phone's share sheet,
 *  or WhatsApp where the browser has none. */
function LinkActions({ link, showLink }: { link: string; showLink?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch { /* the link stays on screen to copy by hand */ }
  }
  async function share() {
    if (typeof navigator.share === 'function') {
      try { await navigator.share({ url: link }); } catch { /* closed or refused: nothing to do */ }
      return;
    }
    window.open(`https://wa.me/?text=${encodeURIComponent(link)}`, '_blank', 'noopener,noreferrer');
  }
  const btn = 'rounded border border-gray-200 px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50';
  return (
    <div className="mt-2 space-y-2">
      {showLink && <p className="break-all text-xs text-gray-700 dark:text-gray-300">{link}</p>}
      <div className="flex gap-2">
      <button type="button" className={btn} onClick={copy}>{copied ? C.copied : C.copyLink}</button>
      <button type="button" className={btn} onClick={share}>{C.share}</button>
      </div>
    </div>
  );
}

export function RidersSection({ businessId, timeZone, countryCode, onUnavailable, banner }: {
  businessId: string; timeZone?: string | null; countryCode?: string | null; onUnavailable?: () => void;
  /** Shown above the section only once riders are confirmed available (and the plan allows them), so it never flashes before a redirect. */
  banner?: React.ReactNode;
}) {
  const [data, setData] = useState<Data | null>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string; link?: string; showLink?: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/riders?businessId=${encodeURIComponent(businessId)}`);
      setData(res.ok ? await res.json() : { enabled: false });
    } catch {
      setData({ enabled: false });
    }
  }, [businessId]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (data && !data.enabled) onUnavailable?.(); }, [data, onUnavailable]);

  async function send(method: 'POST' | 'PATCH', body: Record<string, unknown>) {
    const res = await fetch('/api/riders', {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ businessId, ...body }),
    });
    return res.json().catch(() => ({}));
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    // The flag box gives '' until the number has its country's full length.
    if (!phone) { setNotice({ ok: false, text: C.invalidPhone }); return; }
    // An empty name is stopped by the browser's own "required" message; a spaces-only name gets the server's refusal.
    setBusy(true);
    setNotice(null);
    try {
      const r = await send('POST', { name: name.trim(), phone });
      if (r.ok) {
        setNotice({ ok: true, text: C.added(name.trim()), link: r.inviteLink, showLink: true });
        setName('');
        setPhone('');
      } else {
        setNotice({ ok: false, text: addError(r.reason) });
      }
      await load();
    } catch {
      setNotice({ ok: false, text: C.failed });
    } finally {
      setBusy(false);
    }
  }

  async function act(rider: Rider, action: string) {
    if (busy) return;
    if (action === 'remove' && !confirm(`${C.remove} ${rider.name}?`)) return;
    setBusy(true);
    setNotice(null);
    try {
      const r = await send('PATCH', { staffId: rider.id, action });
      if (!r.ok) setNotice({ ok: false, text: addError(r.reason) });
      else if (action === 'reinvite') {
        setNotice({ ok: true, text: `${C.reinvited(rider.name)} ${C.reinviteAgain(rider.name, Number(r.reinvitesLeft ?? 0))}` });
      } else if (action === 'link') {
        const text = rider.status === 'declined' || rider.status === 'left'
          ? C.saidNo(rider.name, r.inviteLink) : C.undelivered(rider.name, r.inviteLink);
        setNotice({ ok: true, text, link: r.inviteLink });
      }
      await load();
    } catch {
      setNotice({ ok: false, text: C.failed });
    } finally {
      setBusy(false);
    }
  }

  async function saveSettings(next: Settings) {
    // After a downgrade the shop can still change times or switch dispatch off, never on (F6).
    if (data?.planOk === false) next = { ...next, dispatch_enabled: false };
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch('/api/delivery/settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessId, dispatchEnabled: next.dispatch_enabled, prepMinutes: next.prep_minutes, leadMinutes: next.lead_minutes }),
      });
      const r = await res.json().catch(() => ({}));
      setNotice(r.ok ? { ok: true, text: C.saved } : { ok: false, text: r.reason === 'plan' ? C.planNeeded : C.failed });
      await load();
    } catch {
      setNotice({ ok: false, text: C.failed });
    } finally {
      setBusy(false);
    }
  }

  if (!data || !data.enabled) return null;
  const riders = data.riders ?? [];
  const settings = data.settings ?? { dispatch_enabled: false, prep_minutes: null, lead_minutes: 10 };
  const t = (iso: string | null) => shopTime(iso, timeZone);
  const date = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : '');
  const btn = 'rounded border border-gray-200 px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50';
  const input = 'rounded-lg border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100';

  function chip(r: Rider): string {
    if (r.jobRefs && r.jobRefs.length > 1) return C.chipOnJobs(r.jobRefs);
    if (r.jobRef) return C.chipOnJob(r.jobRef);
    if (r.status === 'invited') return r.inviteExpired ? C.chipExpired : C.chipInvited(date(r.invitedAt));
    if (r.status === 'declined') return C.chipDeclined;
    if (r.status === 'left') return C.chipLeft;
    if (r.status === 'paused') return C.chipPaused;
    return r.onDutySince ? C.chipOnDuty(t(r.onDutySince)) : C.chipOffDuty;
  }

  return (
    <section className="space-y-4" aria-label={C.title}>
      {data.planOk !== false && banner}
      <div className="rounded-lg border border-gray-200 bg-white p-5 dark:border-gray-700 dark:bg-gray-800">
        <h3 className="mb-3 text-sm font-semibold text-gray-900 dark:text-gray-100">{C.title}</h3>
        {data.planOk === false ? (
          <p className="text-sm text-amber-700">{C.planNeeded}</p>
        ) : (
          <form onSubmit={add} className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <label className="flex flex-1 flex-col text-xs font-medium text-gray-600">
              {C.nameLabel}
              <input value={name} required maxLength={60} onChange={e => setName(e.target.value)} className={`mt-1 ${input}`} />
            </label>
            <div className="flex flex-1 flex-col text-xs font-medium text-gray-600">
              <label htmlFor="rider-phone">{C.phoneLabel}</label>
              <div className="mt-1 bg-white dark:bg-gray-700">
                <PhoneInput inputId="rider-phone" value={phone} onChange={setPhone} disabled={busy} acceptFullNumber
                  countryCode={(countryCode || 'NG') as CountryCode} />
              </div>
            </div>
            <button type="submit" disabled={busy} className="rounded-lg bg-black px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
              {C.addButton}
            </button>
          </form>
        )}
        <p role="status" aria-live="polite" className={`mt-2 text-xs ${notice?.ok ? 'text-green-700' : 'text-red-600'}`}>{notice?.text ?? ''}</p>
        {notice?.ok && notice.link && <LinkActions link={notice.link} showLink={notice.showLink} />}

        {riders.length > 0 && (
          <ul className="mt-3 divide-y divide-gray-100 dark:divide-gray-700">
            {riders.map(r => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div>
                  <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{r.name}</p>
                  <p className="text-xs text-gray-500">{r.phone}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-700">{chip(r)}</span>
                  {r.status === 'invited' && r.inviteExpired && data.planOk !== false && (
                    <button type="button" className={btn} disabled={busy} onClick={() => act(r, 'reinvite')}>{C.reinvite}</button>
                  )}
                  {((r.status === 'invited' && r.inviteFailed && !r.inviteExpired) || r.status === 'declined' || r.status === 'left') && (
                    <button type="button" className={btn} disabled={busy} onClick={() => act(r, 'link')}>{C.copyLink}</button>
                  )}
                  {r.status === 'active' && <button type="button" className={btn} disabled={busy} onClick={() => act(r, 'pause')}>{C.pause}</button>}
                  {r.status === 'paused' && <button type="button" className={btn} disabled={busy} onClick={() => act(r, 'resume')}>{C.resume}</button>}
                  <button type="button" className={`${btn} text-red-600`} disabled={busy} onClick={() => act(r, 'remove')}>{C.remove}</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="space-y-3 rounded-lg border border-gray-200 bg-white p-5 text-sm dark:border-gray-700 dark:bg-gray-800">
        <label className="flex items-start gap-2">
          <input type="checkbox" checked={settings.dispatch_enabled} disabled={busy || (data.planOk === false && !settings.dispatch_enabled)}
            onChange={e => saveSettings({ ...settings, dispatch_enabled: e.target.checked })} />
          <span>{C.dispatchSetting}</span>
        </label>
        <label className="flex flex-col text-xs font-medium text-gray-600">
          {C.prepLabel}
          <select value={settings.prep_minutes ?? ''} disabled={busy} className={`mt-1 ${input}`}
            onChange={e => saveSettings({ ...settings, prep_minutes: e.target.value === '' ? null : Number(e.target.value) })}>
            <option value="">{C.prepNotSet}</option>
            {PREP.map(n => <option key={n} value={n}>{n === 0 ? C.prepNow : C.prepMinutes(n)}</option>)}
          </select>
        </label>
        <label className="flex flex-col text-xs font-medium text-gray-600">
          <span className="sr-only">{C.leadLabel(settings.lead_minutes)}</span>
          <select value={settings.lead_minutes} disabled={busy} className={input}
            onChange={e => saveSettings({ ...settings, lead_minutes: Number(e.target.value) })}>
            {LEAD.map(n => <option key={n} value={n}>{C.leadLabel(n)}</option>)}
          </select>
        </label>
        <p className="text-xs text-gray-500">{C.settingsHelp}</p>
      </div>
    </section>
  );
}
