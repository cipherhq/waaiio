'use client';

/**
 * Rider dispatch slice D: the rider web page (F53–F57, F68; wording S-W47, S-W60–S-W75). Mobile first.
 * Talks only to /api/rider/*; every answer comes from the server, which re-checks the session each time.
 */
import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { RIDER_WEB as W } from '@/lib/rider-dispatch/web-copy';
import type { RiderOverview, WebJob } from '@/lib/rider-dispatch/web';

type View =
  | { kind: 'loading' }
  | { kind: 'start'; notice?: string }
  | { kind: 'code'; code: string; phrase: string; minutes: number; whatsappUrl: string | null }
  | { kind: 'stopped'; message: string }
  | { kind: 'signed_in'; data: RiderOverview };

const POLL_MS = 3_000;
/** Coming back to the tab fires both focus and visibilitychange: one read for both (review P3-B). */
const RETURN_GAP_MS = 2_000;
/** A signed-in page re-reads itself, so a hand-over or a new offer shows without a reload. */
const REFRESH_MS = 15_000;

const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * WhatsApp-style *bold* in approved wording, as <strong>. Only `link`, the shop link the server built
 * (S-W47), becomes tappable: never a URL inside free text such as a shop's own name (review P3-D).
 */
export function Rich({ text, link }: { text: string; link?: string | null }) {
  const safeLink = link && link.startsWith('https://') ? link : null;
  const pattern = new RegExp(`(\\*[^*]+\\*${safeLink ? `|${escapeRe(safeLink)}` : ''})`, 'g');
  const parts = text.split(pattern);
  return (
    <>
      {parts.map((p, i) => (safeLink && p === safeLink
        ? <a key={i} href={safeLink} className="font-semibold underline" rel="noopener noreferrer">{p}</a>
        : p.startsWith('*') && p.endsWith('*') && p.length > 2
          ? <strong key={i}>{p.slice(1, -1)}</strong>
          : <Fragment key={i}>{p}</Fragment>))}
    </>
  );
}

async function call(path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) } });
  let body: Record<string, unknown> = {};
  try { body = await res.json(); } catch { /* empty */ }
  return { status: res.status, body };
}

const btn = 'min-h-[44px] rounded-lg px-4 py-2 text-sm font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-purple-600 disabled:opacity-50';
const primary = `${btn} bg-purple-700 text-white hover:bg-purple-800`;
const secondary = `${btn} border border-gray-300 bg-white text-gray-900 hover:bg-gray-50`;

export function RiderWeb() {
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [message, setMessage] = useState<{ text: string; link?: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  // The last background read failed (429, 503, offline): the page says so instead of going stale silently.
  const [stale, setStale] = useState(false);
  const reading = useRef(false);
  const lastRead = useRef(0);

  const load = useCallback(async (notice?: string) => {
    reading.current = true;
    lastRead.current = Date.now();
    let r: { status: number; body: Record<string, unknown> };
    try { r = await call('/api/rider/session'); } catch { r = { status: 0, body: {} }; } finally { reading.current = false; }
    if (r.status === 200 && r.body.state === 'signed_in') {
      setStale(false);
      setView({ kind: 'signed_in', data: r.body as unknown as RiderOverview });
      return;
    }
    if (r.status === 401 && r.body.state === 'ended') { setView({ kind: 'start', notice: W.sessionEnded }); return; }
    // Only a 401 means signed out. A busy or failed read (429, 503, no network) keeps a signed-in page as it is,
    // marked as not refreshed; the next refresh tries again.
    if (r.status !== 401) setStale(true);
    setView(v => (r.status !== 401 && v.kind === 'signed_in' ? v : { kind: 'start', notice }));
  }, []);

  useEffect(() => { void load(); }, [load]);

  const signedInNow = view.kind === 'signed_in';
  useEffect(() => {
    if (!signedInNow) return;
    const refresh = () => {
      if (document.visibilityState !== 'visible' || reading.current) return;
      if (Date.now() - lastRead.current < RETURN_GAP_MS) return;
      void load();
    };
    const timer = setInterval(refresh, REFRESH_MS);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [signedInNow, load]);

  const act = useCallback(async (payload: Record<string, unknown>) => {
    setBusy(true);
    setMessage(null);
    try {
      let r: { status: number; body: Record<string, unknown> };
      try { r = await call('/api/rider/action', { method: 'POST', body: JSON.stringify(payload) }); } catch { r = { status: 0, body: {} }; }
      if (r.status === 401) { setView({ kind: 'start', notice: W.sessionEnded }); return; }
      if (typeof r.body.message === 'string') {
        setMessage({ text: r.body.message, link: typeof r.body.link === 'string' ? r.body.link : null });
      } else if (r.status === 0 || r.status >= 400) {
        setMessage({ text: W.tapFailed }); // any refused tap with no message is never silent (P2-A; A P3-2: 403/404 too)
      }
      await load();
    } finally {
      setBusy(false);
    }
  }, [load]);

  const signOut = useCallback(async () => {
    setBusy(true);
    try {
      const r = await call('/api/rider/session', { method: 'DELETE' });
      // Only a confirmed sign-out leaves the page; otherwise the rider stays signed in and can try again.
      if (r.status === 401 && r.body.state === 'signed_out') setView({ kind: 'start', notice: W.signedOut });
      else { setMessage({ text: W.tapFailed }); await load(); }
    } finally { setBusy(false); }
  }, [load]);

  return (
    <main className="mx-auto min-h-screen max-w-md bg-gray-50 px-4 py-6 text-gray-900">
      {view.kind === 'loading' && <p role="status" className="text-sm text-gray-600">…</p>}
      {(view.kind === 'start' || view.kind === 'code' || view.kind === 'stopped') && (
        <SignIn view={view} setView={setView} onSignedIn={() => load()} />
      )}
      {view.kind === 'signed_in' && (
        <Signed data={view.data} busy={busy} message={message} stale={stale} act={act} signOut={signOut} />
      )}
    </main>
  );
}

// ── Sign-in (S-W60 – S-W65) ──────────────────────────────────────────────────────────────────────────

function SignIn({ view, setView, onSignedIn }: {
  view: Extract<View, { kind: 'start' | 'code' | 'stopped' }>;
  setView: (v: View) => void;
  onSignedIn: () => void;
}) {
  const [phone, setPhone] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  // One status request at a time; an answer that comes back after the page moved on is ignored (Codex P2).
  useEffect(() => {
    if (view.kind !== 'code') return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      let r: { status: number; body: Record<string, unknown> };
      try { r = await call('/api/rider/login/status', { method: 'POST' }); } catch { r = { status: 0, body: {} }; }
      if (cancelled) return;
      const state = r.body.state;
      // Still waiting, or busy / failed for a moment (429, 5xx, offline): keep waiting (review P2: a limit
      // never ends a sign-in in progress).
      if (state === 'waiting' || r.status === 0 || r.status === 429 || r.status >= 500) {
        timer = setTimeout(poll, POLL_MS);
        return;
      }
      cancelled = true;
      if (state === 'signed_in') onSignedIn();
      else if (state === 'cancelled') setView({ kind: 'stopped', message: W.cancelled });
      else if (state === 'no_links') setView({ kind: 'stopped', message: W.empty.shops });
      else if (state === 'too_many') setView({ kind: 'stopped', message: W.tooMany });
      else setView({ kind: 'stopped', message: W.expired });
    };
    timer = setTimeout(poll, POLL_MS);
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [view.kind, onSignedIn, setView]);

  const start = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setSending(true);
    try {
      const r = await call('/api/rider/login', { method: 'POST', body: JSON.stringify({ phone }) });
      if (r.status === 200 && r.body.state === 'started') {
        setView({ kind: 'code', code: String(r.body.code), phrase: String(r.body.phrase), minutes: Number(r.body.expiresInMinutes ?? 10),
          whatsappUrl: typeof r.body.whatsappUrl === 'string' ? r.body.whatsappUrl : null });
      } else if (r.body.state === 'too_many') setError(W.tooMany);
      else if (r.body.state === 'slow_down') setError(W.slowDown); // the per-minute limit, not S-W64's hour
      else if (r.body.state === 'invalid_phone') setError(W.numberInvalid);
      else setError(W.expired);
    } finally { setSending(false); }
  };

  return (
    <section aria-labelledby="rider-signin-title" className="space-y-4">
      <h1 id="rider-signin-title" className="text-xl font-bold">{W.title}</h1>
      {view.kind === 'start' && (
        <>
          {view.notice && <p role="status" className="rounded-lg bg-white p-3 text-sm">{view.notice}</p>}
          <form onSubmit={start} className="space-y-3" noValidate>
            <label htmlFor="rider-phone" className="block text-sm font-medium">{W.numberLabel}</label>
            <input id="rider-phone" type="tel" inputMode="tel" autoComplete="tel" placeholder={W.numberPlaceholder}
              value={phone} onChange={e => setPhone(e.target.value)} aria-invalid={!!error} aria-describedby={error ? 'rider-phone-error' : undefined}
              className="w-full rounded-lg border border-gray-300 px-3 py-3 text-base" />
            {error && <p id="rider-phone-error" role="alert" className="text-sm text-red-700">{error}</p>}
            <button type="submit" className={`${primary} w-full`} disabled={sending}>{W.continue}</button>
          </form>
        </>
      )}
      {view.kind === 'code' && (
        <div className="space-y-3 rounded-lg bg-white p-4">
          <p><Rich text={W.sendCode} /></p>
          <p className="text-lg font-bold tracking-widest">{W.yourCode(view.code)}</p>
          <p className="font-semibold">{W.checkPhrase(view.phrase)}</p>
          {view.whatsappUrl && (
            <a href={view.whatsappUrl} className={`${primary} block w-full text-center`} rel="noopener noreferrer">{W.openWhatsApp}</a>
          )}
          <p role="status" aria-live="polite" className="text-sm text-gray-600">{W.waiting}</p>
          <p className="text-sm text-gray-600">{W.expiresIn(view.minutes)}</p>
        </div>
      )}
      {view.kind === 'stopped' && (
        <div className="space-y-3 rounded-lg bg-white p-4">
          <p role="alert">{view.message}</p>
          <button type="button" className={secondary} onClick={() => setView({ kind: 'start' })}>{W.startAgain}</button>
        </div>
      )}
    </section>
  );
}

// ── Signed in (S-W66 – S-W75) ────────────────────────────────────────────────────────────────────────

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = `rider-${title.toLowerCase().replace(/\s+/g, '-')}`;
  return (
    <section aria-labelledby={id} className="space-y-2">
      <h2 id={id} className="text-base font-bold">{title}</h2>
      {children}
    </section>
  );
}

function Signed({ data, busy, message, stale, act, signOut }: {
  data: RiderOverview; busy: boolean; message: { text: string; link?: string | null } | null; stale: boolean;
  act: (p: Record<string, unknown>) => Promise<void>; signOut: () => Promise<void>;
}) {
  const anyOnDuty = data.shops.some(s => s.status === 'on');
  const [leaving, setLeaving] = useState<string | null>(null);
  return (
    <div className="space-y-6">
      <header className="flex items-center justify-between">
        <p className="text-sm font-medium">{W.signedInAs(data.last4)}</p>
        <button type="button" className={secondary} onClick={() => void signOut()} disabled={busy}>{W.signOut}</button>
      </header>
      {stale && <p role="status" className="rounded-lg bg-gray-100 p-3 text-sm text-gray-700">{W.refreshFailed}</p>}
      {message && <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900"><Rich text={message.text} link={message.link} /></p>}

      <MyJobs data={data} busy={busy} act={act} />

      <Section title={W.sections.offers}>
        {!anyOnDuty && !data.offers.length && <p className="text-sm text-gray-600">{W.empty.offDuty}</p>}
        {anyOnDuty && !data.offers.length && <p className="text-sm text-gray-600">{W.empty.offers}</p>}
        <ul className="space-y-2">
          {data.offers.map(o => (
            <li key={o.offerToken} className="rounded-lg bg-white p-3">
              <p className="text-sm">{W.offerLine(o.shop, o.pickupArea, o.dropoffArea, o.items, o.ref, o.pkg)}</p>
              <div className="mt-2 flex gap-2">
                <button type="button" className={primary} disabled={busy} onClick={() => void act({ type: 'job', offerToken: o.offerToken, choice: 'accept' })}>{W.buttons.accept}</button>
                <button type="button" className={secondary} disabled={busy} onClick={() => void act({ type: 'job', offerToken: o.offerToken, choice: 'decline' })}>{W.buttons.cantTake}</button>
              </div>
            </li>
          ))}
        </ul>
      </Section>

      <Section title={W.sections.invites}>
        {!data.invites.length && <p className="text-sm text-gray-600">{W.empty.invites}</p>}
        <ul className="space-y-2">
          {data.invites.map(i => (
            <li key={i.inviteId} className="rounded-lg bg-white p-3">
              <p className="text-sm font-medium">{i.shop}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" className={primary} disabled={busy} onClick={() => void act({ type: 'invite', inviteId: i.inviteId, choice: 'accept' })}>{W.buttons.accept}</button>
                <button type="button" className={secondary} disabled={busy} onClick={() => void act({ type: 'invite', inviteId: i.inviteId, choice: 'decline' })}>{W.buttons.noThanks}</button>
                <button type="button" className={secondary} disabled={busy} onClick={() => void act({ type: 'invite', inviteId: i.inviteId, choice: 'block' })}>{W.buttons.stopInvites}</button>
              </div>
            </li>
          ))}
        </ul>
      </Section>

      <Section title={W.sections.shops}>
        {!data.shops.length && <p className="text-sm text-gray-600">{W.empty.shops}</p>}
        <ul className="space-y-2">
          {data.shops.map(s => (
            <li key={s.linkId} className="rounded-lg bg-white p-3">
              <p className="text-sm">{s.shop} · {W.shopStatus[s.status]}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                {s.status === 'off' && <button type="button" className={primary} disabled={busy} onClick={() => void act({ type: 'on_duty', linkId: s.linkId })}>{W.buttons.onDuty}</button>}
                {s.status === 'on' && <button type="button" className={secondary} disabled={busy} onClick={() => void act({ type: 'off_duty', linkId: s.linkId })}>{W.buttons.offDuty}</button>}
                {leaving !== s.linkId && <button type="button" className={secondary} disabled={busy} onClick={() => setLeaving(s.linkId)}>{W.buttons.leave}</button>}
              </div>
              {leaving === s.linkId && (
                <div role="group" aria-label={W.buttons.leave} className="mt-2 space-y-2">
                  <p className="text-sm">{W.leaveAsk(s.shop)}</p>
                  <div className="flex gap-2">
                    <button type="button" className={primary} disabled={busy} onClick={() => { setLeaving(null); void act({ type: 'leave', linkId: s.linkId }); }}>{W.buttons.yesLeave}</button>
                    <button type="button" className={secondary} disabled={busy} onClick={() => setLeaving(null)}>{W.buttons.no}</button>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

/** F3, F22, F23: "Jobs at once", every live job in its group, then Delivered today. */
function MyJobs({ data, busy, act }: { data: RiderOverview; busy: boolean; act: (p: Record<string, unknown>) => Promise<void> }) {
  const toPickUp = data.jobs.filter(j => j.status === 'accepted');
  const pickedUp = data.jobs.filter(j => j.status !== 'accepted');
  const nothing = !data.jobs.length && !data.delivered.length;
  return (
    <Section title={W.sections.jobs}>
      <div className="flex items-center gap-2 text-sm">
        <label htmlFor="rider-max-jobs" className="font-medium">{W.jobsAtOnce}</label>
        <select id="rider-max-jobs" value={data.maxJobs} disabled={busy}
          onChange={e => void act({ type: 'max_jobs', n: Number(e.target.value) })}
          className="min-h-[44px] rounded-lg border border-gray-300 bg-white px-3">
          {Array.from({ length: 10 }, (_, i) => i + 1).map(n => <option key={n} value={n}>{W.jobsAtOnceRow(n)}</option>)}
        </select>
      </div>
      {data.maxJobs === 1 && <p className="text-sm text-gray-600"><Rich text={W.maxJobsHint} /></p>}
      {nothing && <p className="text-sm text-gray-600">{W.noJobs}</p>}
      {toPickUp.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">{W.groups.toPickUp}</h3>
          {toPickUp.map(j => <JobCard key={j.jobId} job={j} busy={busy} act={act} />)}
        </div>
      )}
      {pickedUp.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">{W.groups.pickedUp}</h3>
          {pickedUp.map(j => <JobCard key={j.jobId} job={j} busy={busy} act={act} />)}
        </div>
      )}
      {data.delivered.length > 0 && (
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">{W.groups.deliveredToday}</h3>
          <ul className="space-y-1 text-sm">
            {data.delivered.map((d, i) => <li key={`${d.ref}-${i}`}>{d.shop} · {d.ref}</li>)}
          </ul>
          {data.moreDelivered > 0 && <p className="text-sm text-gray-600">{W.more(data.moreDelivered)}</p>}
        </div>
      )}
    </Section>
  );
}

function JobCard({ job, busy, act }: { job: WebJob; busy: boolean; act: (p: Record<string, unknown>) => Promise<void> }) {
  const [code, setCode] = useState('');
  // The code box follows the job itself: Delivered moves it to awaiting_code, and a code window that runs out
  // moves it back to picked_up, which shows Delivered again. The code is checked against this job only (F16).
  const showCodeBox = job.status === 'awaiting_code';
  const inputId = `rider-delivery-code-${job.jobId}`;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await act({ type: 'code', code, jobId: job.jobId });
    setCode('');
  };
  return (
    <div>
      <div className="space-y-2 rounded-lg bg-white p-3 text-sm">
        <p className="font-semibold">{job.shop} · {job.ref}</p>
        <p>📍 {job.pickup}{job.pickupMap && <> · <a className="underline" href={job.pickupMap} target="_blank" rel="noopener noreferrer">{W.openMap}</a></>}</p>
        <p>🏠 {job.dropoff}{job.dropoffMap && <> · <a className="underline" href={job.dropoffMap} target="_blank" rel="noopener noreferrer">{W.openMap}</a></>}</p>
        <p>👤 {job.customer} · {job.customerPhone}</p>
        <p>🛍️ {job.items}</p>
        {job.pkg && <p>📦 {job.pkg}</p>}
        {job.note && <p>{W.note(job.note)}</p>}
        {job.photo && (
          // eslint-disable-next-line @next/next/no-img-element -- a shop's own product photo URL, shown as is
          <img src={job.photo.url} alt={job.photo.caption} className="max-h-48 rounded" loading="lazy" referrerPolicy="no-referrer" />
        )}
        <p>{job.ready}</p>
        {job.shopPhone && <p>📞 {job.shopPhone}</p>}
        {job.status === 'accepted' && job.pickupCode && <p className="text-base font-bold">🔑 {W.pickupCode(job.pickupCode)}</p>}
        {job.status === 'accepted' && job.offerToken && (
          <button type="button" className={secondary} disabled={busy} onClick={() => void act({ type: 'job', offerToken: job.offerToken, choice: 'show_pickup_code' })}>{W.buttons.showCode}</button>
        )}
        {job.status === 'picked_up' && job.offerToken && (
          <button type="button" className={primary} disabled={busy} onClick={() => void act({ type: 'job', offerToken: job.offerToken, choice: 'delivered' })}>{W.buttons.delivered}</button>
        )}
        {showCodeBox && (
          <form onSubmit={submit} className="space-y-2" noValidate>
            <label htmlFor={inputId} className="block font-medium">{W.codeLabel}</label>
            <input id={inputId} inputMode="numeric" pattern="[0-9]{4}" maxLength={4} autoComplete="one-time-code"
              value={code} onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 4))}
              className="w-32 rounded-lg border border-gray-300 px-3 py-3 text-lg tracking-widest" />
            <button type="submit" className={`${primary} block`} disabled={busy || code.length !== 4}>{W.buttons.confirmDelivery}</button>
          </form>
        )}
      </div>
    </div>
  );
}
