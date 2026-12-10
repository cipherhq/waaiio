'use client';

import { useCallback, useState, useEffect, useRef } from 'react';
import { useBusiness } from '@/components/dashboard/DashboardProvider';
import { FormsMissingBanner, refreshFormsMissing } from '@/components/dashboard/FormsMissingBanner';
import { useRouter } from 'next/navigation';
import { buildEmbeddedSignupLoginOptions, extractAuthCode, buildDiscoverRequestBody } from '@/lib/whatsapp/embedded-signup-config';
import { NoticeEmailStep } from '@/components/whatsapp/NoticeEmailStep';
import { OwnNumberCodeStep } from '@/components/whatsapp/OwnNumberCodeStep';
import { EmbeddedSignupSelection } from '@/components/whatsapp/EmbeddedSignupSelection';
import type { SignupAccount } from '@/lib/whatsapp/embedded-signup-session';
import { useOwnNumberOpen } from '@/hooks/useOwnNumberOpen';
import { CHANGE_WORDS, CONNECT_AGAIN_WORDS, connectHelpLink, connectWords, CONTACT_SUPPORT } from '@/lib/own-number-setup-words';
import { buildShortMerchantLink } from '@/lib/url';

declare global {
  interface Window {
    FB: any;
    fbAsyncInit: () => void;
  }
}

/** 'old-replacement': an old replacement waiting for an authenticator code; it can no longer be finished here (D18). */
type Step = 'loading' | 'error' | 'existing' | 'choose' | 'old-replacement' | 'pending-approval' | 'success';

interface CandidateAttempt {
  id: string; connection_source: string; status: string;
  /** An own-number attempt: open, ended (can start again) or stuck (support). */
  own?: boolean; attempt?: 'open' | 'ended' | 'stuck' | null; retry_at?: string | null;
  /** Connect again: the attempt waits for the emailed code once it is ready. */
  again?: boolean;
  phone_number_display: string | null; failure_message: string | null;
}

/** Connect again: only these refusals can be fixed with another code; 'failed' may also hide a connect whose
 * answer was lost, so the page reads the connection again. */
const NEW_CODE = new Set(['step_up_invalid', 'session_ended', 'failed']);

interface Discovery { connection_id: string; accounts: SignupAccount[]; refresh: boolean; /** S7c: a change to another number. */ change: boolean }

interface ExistingChannel {
  id: string;
  phone_number: string;
  display_name: string;
  connection_status: string;
  channel_type: string;
  connection_method: string;
}

/** Switching shop starts over, so nothing of the first shop is shown under the second. */
export default function ConnectWhatsAppPage() {
  const business = useBusiness();
  return (
    <>
      <FormsMissingBanner businessId={business.id} className="max-w-lg mx-auto mt-8" />
      <ConnectWhatsApp key={business.id} business={business} />
    </>
  );
}

function ConnectWhatsApp({ business }: { business: ReturnType<typeof useBusiness> }) {
  const router = useRouter();

  const [step, setStep] = useState<Step>('loading');
  const [existingChannel, setExistingChannel] = useState<ExistingChannel | null>(null);
  // Only a successful status call can make this true; a failed call leaves it unavailable.
  const [available, setAvailable] = useState(false);
  // Shown under "Coming soon" too, so an owner can confirm before connecting opens (Owner, 2026-11-30).
  const [emailStep, setEmailStep] = useState(false);
  // The shop owner's email is confirmed first (M565 refuses a first connect without it).
  const [emailConfirmed, setEmailConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connectedNumber, setConnectedNumber] = useState('');
  const [candidateAttempt, setCandidateAttempt] = useState<CandidateAttempt | null>(null);
  // A connected shop may always renew its Meta sign-in for the same number.
  const [canRefresh, setCanRefresh] = useState(false);
  // S7c: a connected shop may change to another own number while the switch is on for it.
  const [canChange, setCanChange] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Connect again: the ready attempt waiting for the emailed code. `tries` gives each new code step its own key.
  const [again, setAgain] = useState<{ attemptId: string; tries: number } | null>(null);
  const [againBusy, setAgainBusy] = useState(false);

  // FB SDK state
  const [fbSdkReady, setFbSdkReady] = useState(false);
  const fbSdkLoaded = useRef(false);
  const [fbConnecting, setFbConnecting] = useState(false);
  const [fbDiscovery, setFbDiscovery] = useState<Discovery | null>(null);

  // Approved words show only once the switch is open to everyone: during the one-shop live test the test shop
  // can still connect (`available`, `canRefresh`), but it reads today's words (approved S4 words, summary).
  const open = useOwnNumberOpen(business.id);
  const words = connectWords(open);
  // Read by the script's error handler, so the words can change without reloading Facebook's script.
  const wordsRef = useRef(words);
  wordsRef.current = words;

  const appId = (process.env.NEXT_PUBLIC_META_APP_ID || '').trim();
  const configId = (process.env.NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID || '').trim();

  // The last call wins.
  const loadId = useRef(0);
  const load = useCallback(async (): Promise<Step> => {
    const id = ++loadId.current;
    const finish = (next: Step) => { if (id === loadId.current) setStep(next); return next; };
    setStep('loading');
    setAvailable(false);
    setEmailStep(false);
    setCanRefresh(false);
    setCanChange(false);
    setRefusal(null);
    setExistingChannel(null);
    setCandidateAttempt(null);
    try {
      const res = await fetch(`/api/whatsapp/connection-status?business_id=${business.id}`, { cache: 'no-store' });
      if (!res.ok) return finish('error');
      const data = await res.json();
      if (id !== loadId.current) return 'loading';
      setAvailable(data.available === true);
      setEmailStep(data.email_step === true);
      setCanRefresh(data.refresh === true);
      setCanChange(data.change === true);
      setRefusal(typeof data.refusal === 'string' ? data.refusal : null);
      const attempt: CandidateAttempt | null = data.candidate ?? null;
      setCandidateAttempt(attempt);
      setExistingChannel(data.active_channel ?? null);

      // An old replacement waiting for its authenticator code (D18). An own-number attempt is never finished that way.
      if (attempt?.status === 'ready' && !attempt.own) return finish('old-replacement');
      if (data.active_channel) return finish('existing');
      // Connect again: a ready attempt that waits for its code, e.g. after the page was reloaded.
      if (attempt?.own && attempt.again && attempt.status === 'ready' && attempt.attempt === 'open') {
        setAgain(current => (current?.attemptId === attempt.id ? current : { attemptId: attempt.id, tries: 0 }));
        return finish('choose');
      }
      setAgain(null);
      const inProgress = attempt?.connection_source === 'embedded_signup' && attempt.status !== 'failed'
        && attempt.attempt !== 'ended' && attempt.attempt !== 'stuck';
      return finish(inProgress ? 'pending-approval' : 'choose');
    } catch {
      return finish('error');
    }
  }, [business.id]);

  useEffect(() => { void load(); }, [load]);

  // Load FB SDK (only when the owner asks for the Facebook button)
  const [showAdvanced, setShowAdvanced] = useState(false);
  /** S7c: the Facebook sign-in picks a new number to change to (?change=1 from "Your WhatsApp number"). */
  const [changing, setChanging] = useState(false);
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('change') === '1') { setChanging(true); setShowAdvanced(true); }
  }, []);
  useEffect(() => {
    if (!(available || canRefresh) || !showAdvanced || !appId || fbSdkLoaded.current) return;
    window.fbAsyncInit = function () {
      if (fbSdkLoaded.current) return;
      window.FB.init({ appId, cookie: true, xfbml: true, version: 'v22.0' });
      fbSdkLoaded.current = true;
      setFbSdkReady(true);
    };
    const stale = document.getElementById('facebook-jssdk');
    if (stale) { stale.remove(); (window as any).FB = undefined; }
    const script = document.createElement('script');
    script.id = 'facebook-jssdk';
    script.src = 'https://connect.facebook.net/en_US/sdk.js';
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => setError(wordsRef.current.sdkFailed);
    document.body.appendChild(script);
  }, [available, canRefresh, showAdvanced, appId]);

  // ── Advanced flow: Facebook Embedded Signup ──
  function launchFacebookLogin() {
    if (!appId || !configId) { setError(words.notConfigured); return; }
    setFbDiscovery(null);
    if (!window.FB || !fbSdkLoaded.current) {
      setError('Facebook is still loading. Please wait.');
      return;
    }
    setError(null);
    setFbConnecting(true);
    window.FB.login(
      function (response: any) {
        const code = extractAuthCode(response);
        if (code) {
          fetch('/api/auth/facebook/discover', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...buildDiscoverRequestBody(code), business_id: business.id, ...(changing ? { purpose: 'change' } : {}) }),
          })
            .then(r => r.json().then(d => ({ ok: r.ok, d })))
            .then(({ ok, d }) => {
              if (!ok) { setError(d.message || 'Something went wrong. Please try again.'); setFbConnecting(false); return; }
              const wabas = d.wabas || [];
              if (wabas.length === 0) { setError(words.noAccount); setFbConnecting(false); return; }
              if (!d.connection_id) { setError('Meta connection could not be saved. Please retry.'); setFbConnecting(false); return; }
              const discovery: Discovery = { connection_id: d.connection_id, accounts: wabas, refresh: d.refresh === true, change: d.change === true };
              // A refresh holds only the number the shop already has, so there is nothing to choose.
              if (discovery.refresh) return confirmFacebookNumber(discovery, wabas[0].waba_id, wabas[0].phones[0]?.id);
              setFbDiscovery(discovery);
              setFbConnecting(false);
            })
            .catch(() => { setError('Failed. Try again.'); setFbConnecting(false); });
        } else { setFbConnecting(false); setError('Cancelled.'); }
      },
      buildEmbeddedSignupLoginOptions(configId),
    );
  }

  async function confirmFacebookNumber(discovery: Discovery, accountId: string, phoneId: string) {
    const phone = discovery.accounts.find(account => account.waba_id === accountId)?.phones.find(phone => phone.id === phoneId);
    if (!phone) { setFbConnecting(false); return; }
    setFbConnecting(true);
    setError(null);
    let keep = false;
    try {
      const response = await fetch('/api/auth/facebook/callback', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ business_id: business.id, connection_id: discovery.connection_id, waba_id: accountId, phone_number_id: phoneId,
          ...(discovery.change ? { purpose: 'change' } : {}) }),
      });
      const data = await response.json();
      if (!response.ok) {
        // Refused before the Meta sign-in was used, so the same choice can be tried again.
        keep = data.keep === true && !discovery.refresh;
        setError(data.message || data.error || 'Connection failed.');
        return;
      }
      // S7c: the new number now waits for its message; "Your WhatsApp number" shows the next steps.
      if (discovery.change && data.change === true) { router.push('/dashboard/whatsapp'); return; }
      // Connect again: the number is set up at Meta; the emailed code connects it.
      if (data.again === true && typeof data.attempt_id === 'string') { setAgain({ attemptId: data.attempt_id, tries: 0 }); return; }
      if (data.connection_status !== 'active') { setError('Meta setup is not active yet. Refresh to check connection status.'); return; }
      if (discovery.refresh) {
        setShowAdvanced(false);
        setNotice('Your number was reconnected.');
        await load();
        // The move's forms are set up in the background: the banner checks again now and for the next 30 minutes.
        refreshFormsMissing();
        return;
      }
      setConnectedNumber(data.phone_number || phone.display_phone_number);
      setStep('success');
    } catch {
      // The answer was lost, so the server's own record decides what is shown.
      if (await load() !== 'existing' || discovery.refresh) setError('Unable to confirm the connection. Refresh to check its status before reconnecting.');
    } finally { if (!keep) setFbDiscovery(null); setFbConnecting(false); }
  }

  /** Connect again: the confirmed code connects the ready attempt. The server decides everything again. */
  async function connectAgain(attemptId: string, stepUpId: string, tries: number) {
    setError(null);
    setAgainBusy(true);
    let code = 'failed';
    try {
      const res = await fetch('/api/whatsapp/own-number-again', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ business_id: business.id, attempt_id: attemptId, step_up_id: stepUpId }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && typeof data?.number === 'string') {
        setAgain(null);
        setConnectedNumber(data.number);
        setStep('success');
        return;
      }
      setError(typeof data?.error === 'string' ? data.error : 'Something went wrong. Please try again.');
      if (typeof data?.code === 'string') code = data.code;
    } catch {
      setError('Something went wrong. Please try again.');
    } finally { setAgainBusy(false); }
    if (code === 'failed') {
      // The answer may have been lost: the server's own record decides what is shown.
      if (await load() === 'existing') { setError(null); return; }
      // Still waiting for its code: the used code step is replaced by a new one.
      setAgain(current => (current ? { attemptId: current.attemptId, tries: current.tries + 1 } : current));
      return;
    }
    // A used or refused code cannot be used again: a new code step, or none when a new code cannot help.
    setAgain(NEW_CODE.has(code) ? { attemptId, tries: tries + 1 } : null);
  }

  const facebookPanel = (
    <div className="rounded-lg border border-blue-200 bg-blue-50/50 dark:border-blue-900 dark:bg-blue-900/20 p-4 text-center">
      <button
        onClick={launchFacebookLogin}
        disabled={fbConnecting || !fbSdkReady || !appId || !configId}
        className="px-6 py-3 bg-[#1877F2] text-white rounded-lg text-sm font-semibold hover:bg-[#166FE5] disabled:opacity-50 inline-flex items-center gap-2"
      >
        {fbConnecting ? 'Connecting...' : (
          <>
            <svg aria-hidden="true" className="w-5 h-5" viewBox="0 0 24 24" fill="currentColor"><path d="M24 12.073c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.99 4.388 10.954 10.125 11.854v-8.385H7.078v-3.47h3.047V9.43c0-3.007 1.792-4.669 4.533-4.669 1.312 0 2.686.235 2.686.235v2.953H15.83c-1.491 0-1.956.925-1.956 1.874v2.25h3.328l-.532 3.47h-2.796v8.385C19.612 23.027 24 18.062 24 12.073z" /></svg>
            Connect with Facebook
          </>
        )}
      </button>
      {/* Approved for a first connect and a change of number, where a chooser follows; Reconnect has no chooser. */}
      {!fbDiscovery && appId && configId && !(step === 'existing' && !changing) && <p className="mt-2 text-xs text-gray-600 dark:text-gray-300">{words.finishHint}</p>}
      {(!appId || !configId) && <p className="mt-2 text-sm text-gray-700 dark:text-gray-300">{words.notConfiguredNote}</p>}
      {fbDiscovery && <EmbeddedSignupSelection open={open} accounts={fbDiscovery.accounts} busy={fbConnecting} onConfirm={(accountId, phoneId) => confirmFacebookNumber(fbDiscovery, accountId, phoneId)} onCancel={() => { setFbDiscovery(null); setError(null); }} />}
      {appId && configId && !fbSdkReady && !fbConnecting && <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">{words.loadingFacebook}</p>}
    </div>
  );
  const errorBox = error && (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-900/20 p-4">
      <p className="text-sm text-red-700 dark:text-red-400">{error}</p>
    </div>
  );
  const backButton = (
    <button onClick={() => router.push('/dashboard')} className="text-sm text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-300">
      Back to Dashboard
    </button>
  );

  // ── Loading ──
  if (step === 'loading') {
    return (
      <div className="max-w-lg mx-auto mt-12 text-center">
        <div className="animate-spin h-8 w-8 border-2 border-brand border-t-transparent rounded-full mx-auto" />
        <p role="status" className="text-sm text-gray-500 dark:text-gray-400 mt-3">Checking WhatsApp connection...</p>
      </div>
    );
  }

  // ── The status could not be read: nothing is said about the shop's number ──
  if (step === 'error') {
    return (
      <div className="max-w-lg mx-auto mt-8 space-y-5">
        <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">WhatsApp Connection</h1>
        {errorBox || (
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-900/20 p-4">
            <p className="text-sm text-red-700 dark:text-red-400">Something went wrong. Please try again.</p>
          </div>
        )}
        <button onClick={() => { setError(null); void load(); }} className="w-full rounded-lg bg-purple-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-purple-700">Try again</button>
        {backButton}
      </div>
    );
  }

  // ── Existing Channel ──
  if (step === 'existing' && existingChannel) {
    const isActive = existingChannel.connection_status === 'active';
    return (
      <div className="max-w-lg mx-auto mt-8 space-y-5">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">WhatsApp Connection</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">{words.existing}</p>
        </div>

        <div className="rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 p-5">
          <div className="flex items-center gap-3 mb-4">
            <div className={`h-3 w-3 rounded-full ${isActive ? 'bg-green-500' : 'bg-amber-500'}`} />
            <span className={`text-xs font-medium ${isActive ? 'text-green-700 dark:text-green-400' : 'text-amber-700 dark:text-amber-400'}`}>
              {isActive ? 'Connected & Active' : existingChannel.connection_status === 'verifying' ? 'Pending Verification' : 'Inactive'}
            </span>
          </div>

          <div className="space-y-2 text-sm">
            <div className="flex flex-wrap justify-between gap-x-3">
              <span className="text-gray-500 dark:text-gray-400">Phone Number</span>
              <span className="font-medium text-gray-900 dark:text-gray-100">{existingChannel.phone_number}</span>
            </div>
            {existingChannel.display_name && (
              <div className="flex flex-wrap justify-between gap-x-3">
                <span className="text-gray-500 dark:text-gray-400">Display Name</span>
                <span className="font-medium text-gray-900 dark:text-gray-100">{existingChannel.display_name}</span>
              </div>
            )}
            <div className="flex flex-wrap justify-between gap-x-3">
              <span className="text-gray-500 dark:text-gray-400">Connection</span>
              <span className={`text-gray-700 dark:text-gray-300 ${open ? '' : 'capitalize'}`}>{words.connection(existingChannel.connection_method)}</span>
            </div>
          </div>

          {!isActive && existingChannel.connection_status === 'verifying' && (
            <div className="mt-4 rounded-lg bg-amber-50 dark:bg-amber-900/20 p-3">
              <p className="text-xs text-amber-700 dark:text-amber-400">{words.verifying}</p>
            </div>
          )}
        </div>

        {/* K3: candidate attempt notice alongside active channel */}
        {candidateAttempt && (candidateAttempt.status === 'pending' || candidateAttempt.status === 'validating') && (
          <div className="rounded-lg border border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/20 p-3">
            <p className="text-xs font-medium text-blue-700 dark:text-blue-400">{words.candidate}</p>
            {candidateAttempt.phone_number_display && (
              <p className="text-xs text-blue-600 dark:text-blue-500 mt-0.5">{candidateAttempt.phone_number_display}</p>
            )}
          </div>
        )}
        {candidateAttempt?.failure_message && (
          <div className="rounded-lg border border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-900/20 p-3">
            <p className="text-xs text-red-700 dark:text-red-400">{candidateAttempt.failure_message}</p>
          </div>
        )}

        {refusal && <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200">{refusal}</p>}
        {notice && <p role="status" className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-800 dark:border-green-800 dark:bg-green-900/20 dark:text-green-300">{notice}</p>}
        {canRefresh && showAdvanced && facebookPanel}
        {errorBox}

        <div className="flex flex-wrap gap-3">
          {canChange && !showAdvanced && <button
            onClick={() => { setNotice(null); setError(null); setChanging(true); setShowAdvanced(true); }}
            className="flex-1 rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
          >
            {CHANGE_WORDS.button}
          </button>}
          {canRefresh && !showAdvanced && <button
            onClick={() => { setNotice(null); setError(null); setChanging(false); setShowAdvanced(true); }}
            className="flex-1 rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
          >
            Reconnect
          </button>}
          <button
            onClick={() => router.push('/dashboard')}
            className="flex-1 rounded-lg bg-black px-4 py-2.5 text-sm font-medium text-white hover:bg-gray-800"
          >
            Back to Dashboard
          </button>
        </div>
      </div>
    );
  }

  // ── An old replacement waiting for an authenticator code: the authenticator is no longer used (D18) ──
  if (step === 'old-replacement') {
    return (
      <div className="max-w-lg mx-auto mt-8 space-y-5">
        <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">WhatsApp Connection</h1>
        <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200">{CONTACT_SUPPORT}</p>
        {backButton}
      </div>
    );
  }

  // ── Success ──
  if (step === 'success') {
    return (
      <div className="max-w-lg mx-auto mt-12 text-center">
        <div className="text-5xl mb-4">✅</div>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100 mb-2">{words.successTitle}</h2>
        <p className="text-gray-500 dark:text-gray-400 mb-1">{words.successNumber} <strong>{connectedNumber}</strong>{open ? '.' : ''}</p>
        <p className="text-sm text-gray-400 mb-2">{words.successLink(buildShortMerchantLink(business.bot_code, business.id).replace(/^https?:\/\//, ''))}</p>

        <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/20 p-4 text-left">
          <h4 className="text-sm font-semibold text-blue-800 dark:text-blue-300 mb-1">{words.nameTitle}</h4>
          <p className="text-xs text-blue-700 dark:text-blue-400">{words.nameText}</p>
        </div>

        <div className="flex gap-3 justify-center mt-6">
          <button onClick={() => router.push('/dashboard')} className="px-4 py-2 bg-black text-white rounded-lg text-sm font-medium hover:bg-gray-800">Go to Dashboard</button>
          <button onClick={() => router.push(words.settingsHref)} className="px-4 py-2 border border-gray-300 rounded-lg text-sm font-medium hover:bg-gray-50 dark:border-gray-600 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300">{words.settingsLabel}</button>
        </div>
      </div>
    );
  }

  // ── Facebook connection in progress (L1) ──
  if (step === 'pending-approval') {
    return (
      <div className="max-w-lg mx-auto mt-8 space-y-5">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">WhatsApp Connection</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Your connection is being processed.</p>
        </div>
        <div className="rounded-xl border border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/20 p-5">
          <div className="flex items-center gap-3 mb-3">
            <div className="h-8 w-8 animate-spin rounded-full border-3 border-blue-500 border-t-transparent" />
            <h3 className="text-sm font-semibold text-blue-800 dark:text-blue-300">Facebook connection in progress</h3>
          </div>
          {candidateAttempt?.phone_number_display && (
            <p className="text-xs text-blue-700 dark:text-blue-400 mb-2">Number: {candidateAttempt.phone_number_display}</p>
          )}
          <p className="text-xs text-blue-600 dark:text-blue-400">
            Your WhatsApp number connection is being completed. This usually takes a few moments.
            If it takes longer, you can safely close this page and check back later.
          </p>
          {candidateAttempt?.retry_at && (
            <p className="mt-2 text-xs text-blue-600 dark:text-blue-400">
              If it doesn’t finish, you can try again after {new Date(candidateAttempt.retry_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.
            </p>
          )}
        </div>
        <button onClick={() => void load()} className="w-full rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700">Check again</button>
        <button
          onClick={() => router.push('/dashboard')}
          className="w-full rounded-lg bg-black px-4 py-2.5 text-sm font-medium text-white hover:bg-gray-800"
        >
          Back to Dashboard
        </button>
      </div>
    );
  }

  // ── Connecting is off for this shop ──
  if (!available) {
    return (
      <div className="max-w-lg mx-auto mt-8 space-y-5">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Your own number</h1>
          <span className="mt-2 inline-block rounded-full bg-gray-200 px-2.5 py-0.5 text-xs font-semibold text-gray-800">Coming soon</span>
        </div>
        <p className="text-sm text-gray-600 dark:text-gray-300">
          You can’t connect one yet, so there’s no need to buy a new SIM. Nothing has changed for your shop.
        </p>
        {emailStep && <NoticeEmailStep onConfirmed={setEmailConfirmed} />}
        {backButton}
      </div>
    );
  }

  // ── This shop cannot connect a number here ──
  if (refusal) {
    return (
      <div className="max-w-lg mx-auto mt-8 space-y-5">
        <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Your own number</h1>
        <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200">{refusal}</p>
        {backButton}
      </div>
    );
  }

  return (
    <div className="max-w-lg mx-auto mt-8 space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">{words.title}</h1>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">{words.subtitle}</p>
      </div>

      {/* How it works */}
      <div className="rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 p-4">
        <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100 mb-3">How it works</h2>
        <div className="space-y-3">
          {words.steps.map((text, index) => ({ num: String(index + 1), text })).map(s => (
            <div key={s.num} className="flex items-start gap-3">
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand/10 text-xs font-bold text-brand">{s.num}</div>
              <p className="text-sm text-gray-600 dark:text-gray-400">{s.text}</p>
            </div>
          ))}
        </div>
      </div>

      {/* What you need */}
      <div className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-800 dark:bg-amber-900/20 p-4">
        <h2 className="text-sm font-semibold text-amber-800 dark:text-amber-300 mb-2">What you need</h2>
        <ul className="list-disc space-y-1.5 pl-4 text-xs text-amber-700 dark:text-amber-400">
          {words.needs.map(line => <li key={line}>{line}</li>)}
        </ul>
        <p className="mt-3 text-xs font-medium text-amber-800 dark:text-amber-300">
          Connect at a quiet time. After you connect, customers you are chatting with now may miss your replies until they message your new number.
        </p>
      </div>

      {/* K3: failed candidate notice before chooser */}
      {step === 'choose' && candidateAttempt?.failure_message && (
        <div className="rounded-lg border border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-900/20 p-3">
          <p className="text-xs text-red-700 dark:text-red-400">
            {candidateAttempt.failure_message}
          </p>
        </div>
      )}

      {step === 'choose' && <NoticeEmailStep onConfirmed={setEmailConfirmed} />}

      {/* ── Connect again: the emailed code ── */}
      {step === 'choose' && again && (
        <div className="space-y-3" aria-busy={againBusy}>
          <p className="text-sm text-gray-700 dark:text-gray-300">{CONNECT_AGAIN_WORDS.code}</p>
          <OwnNumberCodeStep
            key={`${again.attemptId}-${again.tries}`}
            businessId={business.id} action="connect_again" targetId={again.attemptId}
            onConfirmed={stepUpId => { void connectAgain(again.attemptId, stepUpId, again.tries); }}
          />
        </div>
      )}

      {/* ── Choose method ── */}
      {step === 'choose' && !again && emailConfirmed && (
        <div className="space-y-3">
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200" data-testid="own-number-warning">
            {words.newNumber}
          </p>
          <button
            onClick={() => { setShowAdvanced(true); }}
            className="w-full rounded-lg border border-gray-200 dark:border-gray-700 p-4 text-left transition hover:bg-gray-50 dark:hover:bg-gray-700/50"
          >
            <div className="flex items-center gap-3">
              <span className="text-2xl">🔗</span>
              <div>
                <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{words.facebookTitle}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{words.facebookSubtitle}</p>
              </div>
            </div>
          </button>

          {showAdvanced && facebookPanel}
        </div>
      )}

      {errorBox}

      {/* Need help */}
      <div className="rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 p-4 text-center">
        <p className="text-sm text-gray-600 dark:text-gray-400 mb-2">Need help connecting your number?</p>
        <a
          href={connectHelpLink(business.country_code)}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 rounded-lg bg-whatsapp px-4 py-2 text-sm font-medium text-white hover:bg-whatsapp/85 transition"
        >
          <svg aria-hidden="true" className="h-4 w-4" fill="currentColor" viewBox="0 0 24 24"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z M12 2C6.477 2 2 6.477 2 12c0 1.89.525 3.66 1.438 5.168L2 22l4.832-1.438A9.955 9.955 0 0012 22c5.523 0 10-4.477 10-10S17.523 2 12 2z" /></svg>
          Chat with Support on WhatsApp
        </a>
      </div>

      {backButton}
    </div>
  );
}
