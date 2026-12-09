'use client';

import { Suspense, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { PhoneInput } from '@/components/auth/PhoneInput';
import { OtpInput } from '@/components/auth/OtpInput';
import { createClient } from '@/lib/supabase/client';
import { getPostHogClient } from '@/lib/posthog/client';
import { SignInBotCheck, signinSiteKey } from '@/components/auth/SignInBotCheck';
import { useSigninRouteMode } from '@/components/auth/useSigninRouteMode';
import { useBotPasses } from '@/components/auth/BotPasses';
import { NEW_PAUSE_RESET_BUTTON, NEW_PAUSE_WHATSAPP_BUTTON } from '@/lib/auth/two-step-messages';
import { RESET_EMAIL_HANDOFF_KEY } from '@/lib/auth/reset-email-handoff';
import { handoverLanding } from '@/lib/rider-dispatch/landing';

type Step = 'phone' | 'otp';
type AuthMode = 'phone' | 'email';

const INVALID_LOGIN_MESSAGE = 'Invalid email or password. If you signed up recently, check your email for a confirmation link — it may be in your Spam or Junk folder.';

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const rawRedirect = searchParams.get('redirect') || '/dashboard';
  const redirect = rawRedirect.startsWith('/') && !rawRedirect.startsWith('//') ? rawRedirect : '/dashboard';

  const [authMode, setAuthMode] = useState<AuthMode>('email');
  const [step, setStep] = useState<Step>('phone');
  const [phone, setPhone] = useState('');
  const [otp, setOtp] = useState('');
  const [pinId, setPinId] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(searchParams.get('error') || '');
  // W2: the account's password sign-in is paused (#1175 F8); offer the ways back in.
  const [paused, setPaused] = useState(false);
  const { routeMode, forwardCaptcha } = useSigninRouteMode();
  const [checkToken, setCheckToken] = useState('');
  const [forwardToken, setForwardToken] = useState('');
  const [checkReset, setCheckReset] = useState(0);
  const checkReady = routeMode === false || (routeMode === true && !!checkToken && (!forwardCaptcha || !!forwardToken));
  // #1175 F5 (Q1 A): the WhatsApp-code request has its own check.
  const phoneCheck = useBotPasses(1, routeMode === true);

  async function afterSignIn(userId: string | undefined) {
    getPostHogClient()?.capture('login_success', { method: 'email' });

    // Record session for security tracking (non-blocking)
    fetch('/api/auth/session-bind', { method: 'POST' }).catch(() => {});

    // If user has no business yet, send them to onboarding
    if (userId) {
      const supabase = createClient();
      const { count } = await supabase
        .from('businesses')
        .select('id', { count: 'exact', head: true })
        .eq('owner_id', userId);
      if (count === 0) {
        router.push(await handoverLanding('/get-started'));
        router.refresh();
        return;
      }
    }

    router.push(redirect);
    router.refresh();
  }

  async function handleRouteLogin() {
    const sentToken = checkToken;
    const sentForward = forwardToken;
    // A pass works once: drop it and get a fresh one, whatever the answer.
    setCheckToken('');
    setForwardToken('');
    setCheckReset(n => n + 1);
    const res = await fetch('/api/auth/sign-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'merchant', email, password, captchaToken: sentToken, forwardCaptchaToken: sentForward || undefined }),
    });
    const data = await res.json().catch(() => ({})) as { code?: string; message?: string; user?: { id: string } };
    if (!res.ok) {
      const code = data.code || 'unavailable';
      setPaused(code === 'paused');
      setError(code === 'invalid_credentials' ? INVALID_LOGIN_MESSAGE : (data.message || 'Something went wrong. Please try again.'));
      // Keep the wrong-password reason the same as the direct path (B4 measure).
      getPostHogClient()?.capture('login_failed', { reason: code === 'invalid_credentials' ? 'Invalid login credentials' : code });
      return;
    }
    await afterSignIn(data.user?.id);
  }

  async function handleEmailLogin(e: React.FormEvent) {
    e.preventDefault();
    if (!email || !password || !checkReady) return;

    setLoading(true);
    setError('');
    setPaused(false);

    try {
      if (routeMode) {
        await handleRouteLogin();
        return;
      }

      const supabase = createClient();
      const { data: signInData, error: signInError } = await supabase.auth.signInWithPassword({
        email,
        password,
      });

      if (signInError) {
        if (signInError.message.includes('Invalid login credentials')) {
          setError(INVALID_LOGIN_MESSAGE);
        } else if (signInError.message.includes('Email not confirmed')) {
          setError('Please check your email (including Spam/Junk folders) and click the confirmation link before signing in.');
        } else if (signInError.message.includes('rate limit')) {
          setError('Too many login attempts. Please wait a few minutes and try again.');
        } else {
          setError('Something went wrong. Please try again.');
        }
        getPostHogClient()?.capture('login_failed', { reason: signInError.message });
        return;
      }

      await afterSignIn(signInData.user?.id);
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  // The email goes to the reset page in this tab's session storage, never in the URL.
  function resetPassword() {
    try { sessionStorage.setItem(RESET_EMAIL_HANDOFF_KEY, email); } catch { /* storage off: the reset page starts empty */ }
    router.push('/forgot-password');
  }

  function switchToWhatsAppCode() {
    setPaused(false);
    setError('');
    setAuthMode('phone');
    setStep('phone');
  }

  async function handleSendOtp(e: React.FormEvent) {
    e.preventDefault();
    if (!phone || routeMode === null || !phoneCheck.ready) return;

    setLoading(true);
    setError('');

    try {
      const [captchaToken] = phoneCheck.take();
      const res = await fetch('/api/auth/otp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(captchaToken ? { phone, captchaToken } : { phone }),
      });

      const data = await res.json();

      if (!res.ok) {
        setError(data.message || 'Failed to send OTP');
        return;
      }

      setPinId(data.pin_id);
      setStep('otp');
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyOtp(e: React.FormEvent) {
    e.preventDefault();
    if (otp.length !== 6) return;

    setLoading(true);
    setError('');

    try {
      const res = await fetch('/api/auth/otp/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone, otp, pin_id: pinId }),
      });

      const data = await res.json();

      if (!res.ok) {
        setError(data.message || 'Invalid OTP');
        return;
      }

      if (data.is_new_user) {
        router.push('/get-started');
      } else {
        router.push(redirect === '/dashboard' ? await handoverLanding('/dashboard') : redirect);
      }

      router.refresh();
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="rounded-xl bg-white p-6 shadow-sm border border-gray-100">
      <h2 className="text-xl font-semibold text-gray-900">Sign in</h2>
      <p className="mt-2 text-sm text-gray-500">
        {authMode === 'email' ? 'Sign in with your email and password' : 'Sign in with your phone number'}
      </p>

      {/* Auth mode tabs */}
      <div className="mt-4 flex rounded-lg bg-gray-100 p-1">
        <button
          type="button"
          onClick={() => { setAuthMode('email'); setError(''); setPaused(false); }}
          className={`flex-1 rounded-md px-3 py-2 text-sm font-medium transition ${
            authMode === 'email'
              ? 'bg-white text-gray-900 shadow-sm'
              : 'text-gray-500 hover:text-gray-700'
          }`}
        >
          Email
        </button>
        <button
          type="button"
          onClick={() => { setAuthMode('phone'); setStep('phone'); setError(''); setPaused(false); }}
          className={`flex-1 rounded-md px-3 py-2 text-sm font-medium transition ${
            authMode === 'phone'
              ? 'bg-white text-gray-900 shadow-sm'
              : 'text-gray-500 hover:text-gray-700'
          }`}
        >
          Phone
        </button>
      </div>

      {error && (
        <div role="alert" className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">
          {error}
        </div>
      )}
      {paused && authMode === 'email' && (
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <button
            type="button"
            onClick={resetPassword}
            className="flex-1 rounded-lg border border-brand py-2.5 text-sm font-semibold text-brand transition hover:bg-brand-50"
          >
            {NEW_PAUSE_RESET_BUTTON}
          </button>
          <button
            type="button"
            onClick={switchToWhatsAppCode}
            className="flex-1 rounded-lg border border-gray-300 py-2.5 text-sm font-semibold text-gray-700 transition hover:bg-gray-50"
          >
            {NEW_PAUSE_WHATSAPP_BUTTON}
          </button>
        </div>
      )}

      {authMode === 'email' ? (
        <form onSubmit={handleEmailLogin} className="mt-6 space-y-4">
          <div>
            <label className="mb-1 block text-sm font-medium text-gray-700">Email</label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm outline-none focus:border-brand focus:ring-1 focus:ring-brand"
              required
              autoComplete="email"
            />
          </div>
          <div>
            <div className="mb-1 flex items-center justify-between">
              <label className="block text-sm font-medium text-gray-700">Password</label>
              <Link href="/forgot-password" className="text-xs text-brand hover:underline">Forgot password?</Link>
            </div>
            <div className="relative">
            <input
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-lg border border-gray-300 px-3 py-2.5 pr-10 text-sm outline-none focus:border-brand focus:ring-1 focus:ring-brand"
              required
              autoComplete="current-password"
            />
              <button type="button" onClick={() => setShowPassword(!showPassword)} className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600">
                {showPassword ? (
                  <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" /></svg>
                ) : (
                  <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" /></svg>
                )}
              </button>
            </div>
          </div>
          {routeMode && (
            <>
              <SignInBotCheck siteKey={signinSiteKey()} onToken={setCheckToken} resetSignal={checkReset} />
              {forwardCaptcha && (
                <SignInBotCheck siteKey={signinSiteKey()} onToken={setForwardToken} resetSignal={checkReset} />
              )}
            </>
          )}
          <button
            type="submit"
            disabled={!email || !password || loading || !checkReady}
            className="w-full rounded-lg bg-brand py-3 text-sm font-semibold text-white transition hover:bg-brand-600 disabled:opacity-50"
          >
            {loading ? 'Signing in...' : 'Sign In'}
          </button>
        </form>
      ) : (
        <>
          {step === 'phone' ? (
            <form onSubmit={handleSendOtp} className="mt-6 space-y-4">
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">Phone Number</label>
                <PhoneInput
                  value={phone}
                  onChange={setPhone}
                  countryCode="US"
                />
              </div>
              {phoneCheck.checks}
              <button
                type="submit"
                disabled={!phone || loading || routeMode === null || !phoneCheck.ready}
                className="w-full rounded-lg bg-brand py-3 text-sm font-semibold text-white transition hover:bg-brand-600 disabled:opacity-50"
              >
                {loading ? 'Sending OTP...' : 'Send OTP'}
              </button>
            </form>
          ) : (
            <form onSubmit={handleVerifyOtp} className="mt-6 space-y-4">
              <p className="text-sm text-gray-600">
                We sent a 6-digit code to <span className="font-medium">{phone}</span>
              </p>
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">Verification Code</label>
                <OtpInput value={otp} onChange={setOtp} />
              </div>
              <button
                type="submit"
                disabled={otp.length !== 6 || loading}
                className="w-full rounded-lg bg-brand py-3 text-sm font-semibold text-white transition hover:bg-brand-600 disabled:opacity-50"
              >
                {loading ? 'Verifying...' : 'Verify & Sign In'}
              </button>
              <button
                type="button"
                onClick={() => { setStep('phone'); setOtp(''); setError(''); }}
                className="w-full text-sm text-gray-500 hover:text-gray-700"
              >
                Use a different number
              </button>
            </form>
          )}
        </>
      )}

      <p className="mt-6 text-center text-sm text-gray-500">
        Don&apos;t have an account?{' '}
        <Link href="/get-started" className="font-medium text-brand hover:underline">
          Get Started
        </Link>
      </p>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="rounded-xl bg-white p-6 shadow-sm border border-gray-100 animate-pulse">
          <div className="h-6 w-32 bg-gray-200 rounded" />
          <div className="mt-6 h-12 bg-gray-200 rounded" />
          <div className="mt-4 h-12 bg-gray-200 rounded" />
        </div>
      }
    >
      <LoginForm />
    </Suspense>
  );
}
