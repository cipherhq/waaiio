'use client';

import { useEffect, useState, useCallback } from 'react';
import { useParams } from 'next/navigation';
import { PAYMENT_LINK_PRIVACY } from '@/lib/payments/payment-link-privacy';
import { CUSTOMER_FEE_LABELS_EN, customerFeeTotalChangedEn } from '@/lib/payments/customerFeeLabels';

interface PayLinkInfo {
  id: string;
  title: string;
  amount: number | null;
  currency: string | null;
  description: string | null;
  business_name: string;
  logo_url: string | null;
  country_code: string;
  requires_phone: boolean;
  /** White-label shops never show "Powered by Waaiio" (Owner 2027-01-01). */
  whitelabel?: boolean;
}

type PageState = 'loading' | 'ready' | 'submitting' | 'error';

/** The payment fee for one amount, as the server worked it out (F15). Absent for every link today. */
interface FeeQuote {
  amount: number;
  payment_fee: number;
  total_to_pay: number;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  NGN: '\u20A6',
  GHS: 'GH\u20B5',
  GBP: '\u00A3',
  CAD: 'CA$',
  USD: '$',
};

const CURRENCY_MAP: Record<string, string> = {
  NG: 'NGN',
  GH: 'GHS',
  GB: 'GBP',
  CA: 'CAD',
  US: 'USD',
};

function formatAmount(amount: number, currency: string): string {
  const symbol = CURRENCY_SYMBOLS[currency] || currency;
  return `${symbol}${amount.toLocaleString()}`;
}

export default function ScanToPayPage() {
  const params = useParams();
  const token = params.token as string;

  const [linkInfo, setLinkInfo] = useState<PayLinkInfo | null>(null);
  const [state, setState] = useState<PageState>('loading');
  const [errorMsg, setErrorMsg] = useState('');

  // Form fields
  const [customAmount, setCustomAmount] = useState('');
  const [customerName, setCustomerName] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');

  // Fetch payment link details
  useEffect(() => {
    async function fetchLink() {
      try {
        const res = await fetch(`/api/pay-link/${token}`);
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          setErrorMsg(data.error || 'Payment link not found');
          setState('error');
          return;
        }
        const data = await res.json();
        setLinkInfo(data);
        setState('ready');
      } catch {
        setErrorMsg('Unable to load payment link. Please check your link.');
        setState('error');
      }
    }
    if (token) fetchLink();
  }, [token]);

  const currency = linkInfo?.currency || CURRENCY_MAP[linkInfo?.country_code || 'US'] || 'USD';
  const isFixedAmount = linkInfo?.amount != null && linkInfo.amount > 0;
  const displayAmount = isFixedAmount ? linkInfo!.amount! : Number(customAmount) || 0;
  const phoneRequired = linkInfo?.requires_phone ?? false;

  // F15/F28: the payment fee and total to pay, asked of the server for the amount on screen; on an
  // open-amount link it is asked again as the customer types. Shown only when it answers for the
  // very amount on screen, so a stale answer is never displayed.
  const [feeQuote, setFeeQuote] = useState<FeeQuote | null>(null);
  useEffect(() => {
    if (!linkInfo || !(displayAmount > 0)) { setFeeQuote(null); return; }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/pay-link/${token}/fee?amount=${encodeURIComponent(String(displayAmount))}`);
        const data = res.ok ? await res.json() : {};
        if (cancelled) return;
        setFeeQuote(typeof data.payment_fee === 'number' && typeof data.total_to_pay === 'number' && typeof data.amount === 'number'
          ? { amount: data.amount, payment_fee: data.payment_fee, total_to_pay: data.total_to_pay }
          : null);
      } catch {
        if (!cancelled) setFeeQuote(null);
      }
    }, isFixedAmount ? 0 : 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [linkInfo, token, displayAmount, isFixedAmount]);
  const feeShown = feeQuote && feeQuote.amount === displayAmount ? feeQuote : null;
  const payTotal = feeShown ? feeShown.total_to_pay : displayAmount;

  // Basic E.164 check: starts with + followed by 8-15 digits
  const phoneValue = customerPhone.trim().replace(/[\s\-()]/g, '');
  const phoneWithPlus = phoneValue.startsWith('+') ? phoneValue : (phoneValue ? `+${phoneValue}` : '');
  const phoneValid = !phoneRequired || /^\+[1-9]\d{7,14}$/.test(phoneWithPlus);

  const formValid =
    customerName.trim().length > 0 &&
    displayAmount > 0 &&
    phoneValid &&
    (!phoneRequired || customerPhone.trim().length > 0);

  const canSubmit = formValid && state === 'ready';

  const handlePay = useCallback(async () => {
    if (!canSubmit || !linkInfo) return;

    setState('submitting');
    try {
      const res = await fetch('/api/pay-link/pay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          amount: displayAmount,
          // F17: the total this page showed, payment fee included (none today).
          ...(feeShown ? { expected_total: feeShown.total_to_pay } : {}),
          customer_name: customerName.trim(),
          customer_email: customerEmail.trim() || undefined,
          customer_phone: phoneWithPlus || undefined,
        }),
      });

      const data = await res.json();

      if (res.status === 409 && data.code === 'TOTAL_CHANGED' && typeof data.total_to_pay === 'number') {
        // F17: show the new total; tapping Pay again is the customer's yes.
        setFeeQuote(typeof data.payment_fee === 'number'
          ? { amount: displayAmount, payment_fee: data.payment_fee, total_to_pay: data.total_to_pay }
          : null);
        setErrorMsg(customerFeeTotalChangedEn(formatAmount(data.total_to_pay, currency)));
        setState('ready');
        return;
      }

      if (!res.ok) {
        const msg = data.code === 'PHONE_REQUIRED'
          ? 'Please enter a valid phone number to continue.'
          : (data.error || 'Payment failed. Please try again.');
        setErrorMsg(msg);
        setState('ready');
        return;
      }

      if (data.url) {
        window.location.href = data.url;
      } else {
        setErrorMsg('Failed to initialize payment. Please try again.');
        setState('ready');
      }
    } catch {
      setErrorMsg('Network error. Please try again.');
      setState('ready');
    }
  }, [canSubmit, linkInfo, token, displayAmount, feeShown, currency, customerName, customerEmail, phoneWithPlus]);

  // ── Loading ──
  if (state === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50">
        <div className="text-center">
          <div className="mx-auto h-10 w-10 animate-spin rounded-full border-4 border-gray-200 border-t-blue-600" />
          <p className="mt-4 text-gray-500">Loading payment...</p>
        </div>
      </div>
    );
  }

  // ── Error ──
  if (state === 'error' && !linkInfo) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50 p-6">
        <div className="max-w-sm text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-red-100">
            <svg className="h-8 w-8 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </div>
          <h1 className="text-xl font-bold text-gray-900">Payment Unavailable</h1>
          <p className="mt-2 text-gray-600">{errorMsg}</p>
          {/* No link, so no shop to check: the line stays. */}
          <p className="mt-6 text-xs text-gray-400">Powered by Waaiio</p>
        </div>
      </div>
    );
  }

  // ── Ready / Submitting ──
  return (
    <div className="flex min-h-screen flex-col bg-gray-50">
      {/* Header */}
      <header className="border-b bg-white px-4 py-4 shadow-sm">
        <div className="mx-auto max-w-lg">
          <div className="flex items-center gap-3">
            {linkInfo?.logo_url && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={linkInfo.logo_url}
                alt={linkInfo.business_name}
                className="h-10 w-10 rounded-lg object-contain"
              />
            )}
            <p className="text-xs font-medium uppercase tracking-wider text-gray-400">
              {linkInfo?.business_name}
            </p>
          </div>
        </div>
      </header>

      {/* Main content */}
      <main className="flex flex-1 flex-col items-center px-4 py-6">
        <div className="w-full max-w-lg space-y-6 pb-24 md:pb-6">
          {/* Title & description */}
          <div className="text-center">
            <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-blue-50">
              <svg className="h-7 w-7 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M2.25 8.25h19.5M2.25 9h19.5m-16.5 5.25h6m-6 2.25h3m-3.75 3h15a2.25 2.25 0 002.25-2.25V6.75A2.25 2.25 0 0019.5 4.5h-15a2.25 2.25 0 00-2.25 2.25v10.5A2.25 2.25 0 004.5 19.5z" />
              </svg>
            </div>
            <h1 className="text-xl font-bold text-gray-900">{linkInfo?.title}</h1>
            {linkInfo?.description && (
              <p className="mt-2 text-sm text-gray-500">{linkInfo.description}</p>
            )}
          </div>

          {/* Amount */}
          <div className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
            {isFixedAmount ? (
              <div className="text-center">
                {/* F15 (Owner option A): with the fees, this amount is the price; the total to pay is below. */}
                <p className="text-sm font-medium text-gray-500">{feeShown ? CUSTOMER_FEE_LABELS_EN.price : 'Amount'}</p>
                <p className="mt-1 text-3xl font-bold text-gray-900">
                  {formatAmount(linkInfo!.amount!, currency)}
                </p>
              </div>
            ) : (
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">
                  Enter Amount <span className="text-red-500">*</span>
                </label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm font-medium">
                    {CURRENCY_SYMBOLS[currency] || currency}
                  </span>
                  <input
                    type="number"
                    inputMode="decimal"
                    value={customAmount}
                    onChange={(e) => setCustomAmount(e.target.value)}
                    placeholder="0.00"
                    min="1"
                    step="any"
                    className="w-full rounded-lg border border-gray-300 py-3 pl-10 pr-4 text-lg font-medium focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </div>
              </div>
            )}
            {/* Always rendered, so a screen reader announces the fee and total as an open amount is typed. */}
            <div aria-live="polite" data-testid="customer-fee-live">
            {feeShown && (
              <dl className="mt-4 space-y-1 border-t border-gray-200 pt-3 text-sm">
                <div className="flex justify-between text-gray-600"><dt>{CUSTOMER_FEE_LABELS_EN.fee}</dt><dd>{formatAmount(feeShown.payment_fee, currency)}</dd></div>
                <div className="flex justify-between text-base font-semibold text-gray-900"><dt>{CUSTOMER_FEE_LABELS_EN.total}</dt><dd>{formatAmount(feeShown.total_to_pay, currency)}</dd></div>
              </dl>
            )}
            </div>
          </div>

          {/* Customer info */}
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Your Name <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                value={customerName}
                onChange={(e) => setCustomerName(e.target.value)}
                placeholder="Full name"
                maxLength={100}
                className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Email <span className="text-xs text-gray-400">(optional)</span>
              </label>
              <input
                type="email"
                value={customerEmail}
                onChange={(e) => setCustomerEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <p className="mt-1 text-xs text-gray-400">For your payment receipt</p>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Phone {phoneRequired
                  ? <span className="text-red-500">*</span>
                  : <span className="text-xs text-gray-400">(optional)</span>}
              </label>
              <input
                type="tel"
                value={customerPhone}
                onChange={(e) => setCustomerPhone(e.target.value)}
                placeholder={phoneRequired ? '+234 800 000 0000' : '+1 (555) 000-0000'}
                required={phoneRequired}
                className={`w-full rounded-lg border px-3 py-2.5 text-sm focus:outline-none focus:ring-1 ${
                  customerPhone.trim() && !phoneValid
                    ? 'border-red-300 focus:border-red-500 focus:ring-red-500'
                    : 'border-gray-300 focus:border-blue-500 focus:ring-blue-500'
                }`}
              />
              {phoneRequired && (
                <p className="mt-1 text-xs text-gray-500">
                  Enter your phone in international format (e.g. +234XXXXXXXXXX)
                </p>
              )}
              {customerPhone.trim() && !phoneValid && (
                <p className="mt-1 text-xs text-red-500">
                  Please enter a valid phone number in international format
                </p>
              )}
            </div>
          </div>

          {/* Error message */}
          {errorMsg && state === 'ready' && (
            <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {errorMsg}
            </div>
          )}

          {/* Gateway-neutral privacy reassurance: shown before redirecting to hosted checkout. */}
          <section aria-label="Payment privacy" className="rounded-lg border border-blue-100 bg-blue-50/70 p-4">
            <p className="text-sm font-semibold text-gray-800">{PAYMENT_LINK_PRIVACY.heading}</p>
            <p className="mt-1 text-xs leading-relaxed text-gray-700">{PAYMENT_LINK_PRIVACY.description}</p>
            <p className="mt-2 text-xs leading-relaxed text-gray-500">
              By proceeding, you agree to our{' '}
              <a href="/terms" className="font-medium text-blue-700 hover:underline">Terms of Service</a>{' '}
              and{' '}
              <a href="/privacy" className="font-medium text-blue-700 hover:underline">Privacy Policy</a>.
            </p>
          </section>
        </div>
      </main>

      {/* Sticky footer button */}
      <div className="fixed bottom-0 left-0 right-0 z-10 border-t border-gray-200 bg-white p-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:relative md:border-0 md:px-4 md:py-6">
        <div className="mx-auto max-w-lg">
          <button
            onClick={handlePay}
            disabled={!formValid || state === 'submitting'}
            className="w-full rounded-lg bg-blue-600 px-4 py-3.5 text-sm font-semibold text-white transition hover:bg-blue-700 disabled:opacity-50"
          >
            {state === 'submitting'
              ? 'Processing...'
              : displayAmount > 0
                ? `Pay ${formatAmount(payTotal, currency)}`
                : 'Pay'}
          </button>
        </div>
      </div>

      {!linkInfo?.whitelabel && <p className="pb-20 md:pb-4 text-center text-xs text-gray-400">Powered by Waaiio</p>}
    </div>
  );
}
