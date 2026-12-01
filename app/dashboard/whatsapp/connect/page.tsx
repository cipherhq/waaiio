'use client';

import { useCallback, useState, useEffect, useRef } from 'react';
import { useBusiness } from '@/components/dashboard/DashboardProvider';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { buildEmbeddedSignupLoginOptions, extractAuthCode, buildDiscoverRequestBody } from '@/lib/whatsapp/embedded-signup-config';
import { NoticeEmailStep } from '@/components/whatsapp/NoticeEmailStep';
import { EmbeddedSignupSelection } from '@/components/whatsapp/EmbeddedSignupSelection';
import type { SignupAccount } from '@/lib/whatsapp/embedded-signup-session';

declare global {
  interface Window {
    FB: any;
    fbAsyncInit: () => void;
  }
}

type Step = 'loading' | 'error' | 'existing' | 'choose' | 'mfa-verify' | 'pending-approval' | 'success';

interface CandidateAttempt {
  id: string; connection_source: string; status: string;
  /** An own-number attempt: open, ended (can start again) or stuck (support). */
  own?: boolean; attempt?: 'open' | 'ended' | 'stuck' | null; retry_at?: string | null;
  phone_number_display: string | null; failure_message: string | null;
}

interface Discovery { connection_id: string; accounts: SignupAccount[]; refresh: boolean }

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
  return <ConnectWhatsApp key={business.id} business={business} />;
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
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connectedNumber, setConnectedNumber] = useState('');
  const [candidateId, setCandidateId] = useState<string | null>(null);
  const [candidateAttempt, setCandidateAttempt] = useState<CandidateAttempt | null>(null);
  // A connected shop may always renew its Meta sign-in for the same number.
  const [canRefresh, setCanRefresh] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // MFA step-up state for number replacement
  const [mfaStepUpId, setMfaStepUpId] = useState<string | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [mfaError, setMfaError] = useState<string | null>(null);

  // FB SDK state
  const [fbSdkReady, setFbSdkReady] = useState(false);
  const fbSdkLoaded = useRef(false);
  const [fbConnecting, setFbConnecting] = useState(false);
  const [fbDiscovery, setFbDiscovery] = useState<Discovery | null>(null);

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
    setRefusal(null);
    setExistingChannel(null);
    setCandidateAttempt(null);
    setCandidateId(null);
    try {
      const res = await fetch(`/api/whatsapp/connection-status?business_id=${business.id}`, { cache: 'no-store' });
      if (!res.ok) return finish('error');
      const data = await res.json();
      if (id !== loadId.current) return 'loading';
      setAvailable(data.available === true);
      setEmailStep(data.email_step === true);
      setCanRefresh(data.refresh === true);
      setRefusal(typeof data.refusal === 'string' ? data.refusal : null);
      const attempt: CandidateAttempt | null = data.candidate ?? null;
      setCandidateAttempt(attempt);
      setCandidateId(attempt?.id ?? null);
      setExistingChannel(data.active_channel ?? null);

      // An old replacement waiting for its code. An own-number attempt is never finished that way.
      if (attempt?.status === 'ready' && !attempt.own) return finish('mfa-verify');
      if (data.active_channel) return finish('existing');
      const open = attempt?.connection_source === 'embedded_signup' && attempt.status !== 'failed'
        && attempt.attempt !== 'ended' && attempt.attempt !== 'stuck';
      return finish(open ? 'pending-approval' : 'choose');
    } catch {
      return finish('error');
    }
  }, [business.id]);

  useEffect(() => { void load(); }, [load]);

  // Load FB SDK (only when the owner asks for the Facebook button)
  const [showAdvanced, setShowAdvanced] = useState(false);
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
    script.onerror = () => setError('Meta could not load. Check your browser connection or continue with the shared number.');
    document.body.appendChild(script);
  }, [available, canRefresh, showAdvanced, appId]);

  // ── MFA step-up for number replacement ──
  const initiateMfaStepUp = async () => {
    if (!candidateId) { setMfaError('Select a ready number first.'); return; }
    setMfaError(null);
    try {
      // Params are derived server-side from the ready candidate — never sent from client
      const res = await fetch('/api/settings/whatsapp-channel/step-up/prepare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: business.id,
          action_type: 'channel_number_change',
          candidate_id: candidateId,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.code === 'NO_TOTP_ENROLLED') {
          setMfaError('Two-factor authentication is required to change your WhatsApp number. Please enable 2FA in Account Settings first.');
          setStep('mfa-verify');
          return;
        }
        setMfaError(data.error || 'Failed to start verification');
        return;
      }
      setMfaStepUpId(data.stepUpId);
      setStep('mfa-verify');
    } catch {
      setMfaError('Failed to start verification');
    }
  };

  const handleMfaSubmit = async () => {
    if (!mfaCode.trim() || mfaCode.length < 6) { setMfaError('Enter the 6-digit code from your authenticator app'); return; }
    if (!mfaStepUpId) { setMfaError('No pending verification'); return; }
    setMfaError(null);
    setLoading(true);
    try {
      // Verify the TOTP code
      const verifyRes = await fetch('/api/settings/whatsapp-channel/step-up/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stepUpId: mfaStepUpId, code: mfaCode.trim() }),
      });
      const verifyData = await verifyRes.json();
      if (!verifyRes.ok) { setMfaError(verifyData.error || 'Verification failed'); setMfaStepUpId(null); setMfaCode(''); setLoading(false); return; }

      // Update session with refreshed tokens
      const supabase = createClient();
      if (verifyData.session?.access_token && verifyData.session?.refresh_token) {
        await supabase.auth.setSession({
          access_token: verifyData.session.access_token,
          refresh_token: verifyData.session.refresh_token,
        });
      }

      // Now finish the promotion with the verified step-up
      const finishRes = await fetch('/api/whatsapp/add-number/finish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ business_id: business.id, candidate_id: candidateId, step_up_id: mfaStepUpId }),
      });
      const finishData = await finishRes.json();
      if (!finishRes.ok) { setMfaError(finishData.error || 'Activation failed'); setMfaStepUpId(null); setMfaCode(''); setLoading(false); return; }

      setConnectedNumber('Connected');
      setStep('success');
    } catch { setMfaError('Something went wrong. Try again.'); }
    setLoading(false);
  };

  // ── Advanced flow: Facebook Embedded Signup ──
  function launchFacebookLogin() {
    if (!appId || !configId) { setError('Meta connection is not configured for this environment. You can still use the shared number.'); return; }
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
            body: JSON.stringify({ ...buildDiscoverRequestBody(code), business_id: business.id }),
          })
            .then(r => r.json().then(d => ({ ok: r.ok, d })))
            .then(({ ok, d }) => {
              if (!ok) { setError(d.message || 'Something went wrong. Please try again.'); setFbConnecting(false); return; }
              const wabas = d.wabas || [];
              if (wabas.length === 0) { setError('No WhatsApp Business Account found.'); setFbConnecting(false); return; }
              if (!d.connection_id) { setError('Meta connection could not be saved. Please retry.'); setFbConnecting(false); return; }
              const discovery: Discovery = { connection_id: d.connection_id, accounts: wabas, refresh: d.refresh === true };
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
        body: JSON.stringify({ business_id: business.id, connection_id: discovery.connection_id, waba_id: accountId, phone_number_id: phoneId }),
      });
      const data = await response.json();
      if (!response.ok) {
        // Refused before the Meta sign-in was used, so the same choice can be tried again.
        keep = data.keep === true && !discovery.refresh;
        setError(data.message || data.error || 'Connection failed.');
        return;
      }
      if (data.connection_status !== 'active') { setError('Meta setup is not active yet. Refresh to check connection status.'); return; }
      if (discovery.refresh) {
        setShowAdvanced(false);
        setNotice('Your number was reconnected.');
        await load();
        return;
      }
      setConnectedNumber(data.phone_number || phone.display_phone_number);
      setStep('success');
    } catch {
      // The answer was lost, so the server's own record decides what is shown.
      if (await load() !== 'existing' || discovery.refresh) setError('Unable to confirm the connection. Refresh to check its status before reconnecting.');
    } finally { if (!keep) setFbDiscovery(null); setFbConnecting(false); }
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
      {(!appId || !configId) && <p className="mt-2 text-sm text-gray-700 dark:text-gray-300">Meta connection is not configured yet. You can continue with the shared number.</p>}
      {fbDiscovery && <EmbeddedSignupSelection accounts={fbDiscovery.accounts} busy={fbConnecting} onConfirm={(accountId, phoneId) => confirmFacebookNumber(fbDiscovery, accountId, phoneId)} onCancel={() => { setFbDiscovery(null); setError(null); }} />}
      {appId && configId && !fbSdkReady && !fbConnecting && <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">Loading Facebook SDK...</p>}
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
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Your business has a dedicated WhatsApp number.</p>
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
              <span className="text-gray-700 dark:text-gray-300 capitalize">{existingChannel.connection_method?.replace(/_/g, ' ') || 'Direct'}</span>
            </div>
          </div>

          {!isActive && existingChannel.connection_status === 'verifying' && (
            <div className="mt-4 rounded-lg bg-amber-50 dark:bg-amber-900/20 p-3">
              <p className="text-xs text-amber-700 dark:text-amber-400">
                Your number is pending verification. Meta is reviewing your display name.
                This typically takes a few minutes to 24 hours.
              </p>
            </div>
          )}
        </div>

        {/* K3: candidate attempt notice alongside active channel */}
        {candidateAttempt && (candidateAttempt.status === 'pending' || candidateAttempt.status === 'validating') && (
          <div className="rounded-lg border border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/20 p-3">
            <p className="text-xs font-medium text-blue-700 dark:text-blue-400">New WhatsApp connection in progress</p>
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
          {canRefresh && !showAdvanced && <button
            onClick={() => { setNotice(null); setError(null); setShowAdvanced(true); }}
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

  // ── MFA Verify (number replacement requires 2FA) ──
  if (step === 'mfa-verify') {
    return (
      <div className="max-w-lg mx-auto mt-8 space-y-5">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Verify Your Identity</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
            Replacing your WhatsApp number requires two-factor authentication. Your existing number stays connected until the change succeeds.
          </p>
        </div>

        <div className="rounded-xl border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 p-5 space-y-4">
          <p className="text-sm">Selected number: {candidateAttempt?.phone_number_display || 'Provider-verified number'}</p>
          {!mfaStepUpId && <button onClick={initiateMfaStepUp} className="rounded-lg bg-purple-600 px-4 py-2 text-white">Start verification</button>}
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Authenticator Code</label>
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={mfaCode}
              onChange={e => { setMfaCode(e.target.value.replace(/\D/g, '')); setMfaError(null); }}
              placeholder="000000"
              className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-center text-lg tracking-widest font-mono focus:ring-2 focus:ring-purple-500 dark:bg-gray-700 dark:text-white"
            />
          </div>

          {mfaError && <p className="text-sm text-red-600 dark:text-red-400">{mfaError}</p>}

          <button
            onClick={handleMfaSubmit}
            disabled={loading || !mfaStepUpId || mfaCode.length < 6}
            className="w-full rounded-lg bg-purple-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50"
          >
            {loading ? 'Verifying...' : 'Verify & Connect'}
          </button>

          <button
            onClick={() => { setStep('choose'); setMfaCode(''); setMfaStepUpId(null); }}
            className="w-full text-sm text-gray-500 hover:text-gray-700 dark:hover:text-gray-300"
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  // ── Success ──
  if (step === 'success') {
    return (
      <div className="max-w-lg mx-auto mt-12 text-center">
        <div className="text-5xl mb-4">✅</div>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-gray-100 mb-2">WhatsApp Connected!</h2>
        <p className="text-gray-500 dark:text-gray-400 mb-1">Your bot is now running on <strong>{connectedNumber}</strong></p>
        <p className="text-sm text-gray-400 mb-2">Customers can message this number to interact with your bot.</p>

        <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-900/20 p-4 text-left">
          <h4 className="text-sm font-semibold text-blue-800 dark:text-blue-300 mb-1">Display Name Review</h4>
          <p className="text-xs text-blue-700 dark:text-blue-400">
            Meta will review your display name. Until approved, your number will show as a phone number in chats.
            This usually takes a few minutes but can take up to 24 hours.
          </p>
        </div>

        <div className="flex gap-3 justify-center mt-6">
          <button onClick={() => router.push('/dashboard')} className="px-4 py-2 bg-black text-white rounded-lg text-sm font-medium hover:bg-gray-800">Go to Dashboard</button>
          <button onClick={() => router.push('/dashboard/settings')} className="px-4 py-2 border border-gray-300 rounded-lg text-sm font-medium hover:bg-gray-50 dark:border-gray-600 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300">WhatsApp Settings</button>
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
        <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Connect Your WhatsApp Number</h1>
        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Get your own dedicated WhatsApp number for your bot.</p>
      </div>

      {/* How it works */}
      <div className="rounded-lg border border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-800 p-4">
        <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100 mb-3">How it works</h2>
        <div className="space-y-3">
          {[
            { num: '1', text: 'Connect your number through Facebook' },
            { num: '2', text: 'Your number gets connected to Waaiio\'s WhatsApp platform' },
            { num: '3', text: 'Customers message your number directly — your bot handles everything' },
          ].map(s => (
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
          <li>A new SIM with a number that has never had WhatsApp. You can’t use the WhatsApp app on this number.</li>
          <li>A Facebook business account.</li>
          <li>A card on your Meta account. Meta bills you for WhatsApp messages. Waaiio charges no WhatsApp message fee.</li>
          <li>A display name that matches your business name. Meta reviews it.</li>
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

      {/* ── Choose method ── */}
      {step === 'choose' && emailConfirmed && (
        <div className="space-y-3">
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200" data-testid="own-number-warning">
            Use a brand-new number that has never had WhatsApp — for example a new SIM. This is the only way we support. A number that already has WhatsApp or WhatsApp Business on it will not connect.
          </p>
          <button
            onClick={() => { setShowAdvanced(true); }}
            className="w-full rounded-lg border border-gray-200 dark:border-gray-700 p-4 text-left transition hover:bg-gray-50 dark:hover:bg-gray-700/50"
          >
            <div className="flex items-center gap-3">
              <span className="text-2xl">🔗</span>
              <div>
                <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">Connect via Facebook</p>
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">Connect your own number using Meta Embedded Signup.</p>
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
          href="https://wa.me/12029226251?text=Hi%2C%20I%20need%20help%20connecting%20my%20WhatsApp%20number%20to%20Waaiio"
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
