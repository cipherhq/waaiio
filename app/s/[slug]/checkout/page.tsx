'use client';

import { useState, useEffect, useCallback } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useWebCart } from '@/lib/shop/use-web-cart';
import { calculateWebCartTotal } from '@/lib/shop/web-shop-types';

type Step = 'details' | 'verify' | 'submitting';

interface Zone {
  id: string;
  name: string;
  price: number;
  estimatedTime: string | null;
  isPickup: boolean;
}

function fmt(amount: number, cc: string): string {
  const sym = cc === 'NG' ? '₦' : cc === 'GH' ? 'GH₵' : cc === 'US' ? '$' : cc === 'GB' ? '£' : cc === 'CA' ? 'C$' : '';
  return `${sym}${amount.toLocaleString()}`;
}

export default function CheckoutPage() {
  const params = useParams() as { slug: string };
  const router = useRouter();

  // Business metadata (loaded from API)
  const [biz, setBiz] = useState<{ id: string; currency: string; countryCode: string; phone: string | null } | null>(null);
  const [zones, setZones] = useState<Zone[]>([]);
  const [allNegotiable, setAllNegotiable] = useState(false);
  const [loading, setLoading] = useState(true);

  // Cart
  const cart = useWebCart(biz?.id || '');

  // Form state
  const [step, setStep] = useState<Step>('details');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [phone, setPhone] = useState('');
  const [countryCode, setCountryCode] = useState('+234');
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  const [notes, setNotes] = useState('');
  const [zoneId, setZoneId] = useState('');
  const [promoCode, setPromoCode] = useState('');

  // Verification state
  const [tokenId, setTokenId] = useState('');
  const [code, setCode] = useState('');
  const [verifyError, setVerifyError] = useState('');
  const [sendingCode, setSendingCode] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [cooldown, setCooldown] = useState(0);

  // Errors
  const [error, setError] = useState('');

  // Load business data
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch(`/api/web-shop/zones?businessId=__DISCOVER__&slug=${params.slug}`);
        if (!res.ok) {
          // Fall back: load business from shop page metadata
          const shopRes = await fetch(`/api/web-shop/business?slug=${params.slug}`);
          if (!shopRes.ok) { setLoading(false); return; }
          const data = await shopRes.json();
          setBiz(data);
          return;
        }
        const data = await res.json();
        setBiz(data.business);
        setZones(data.zones || []);
        setAllNegotiable(data.allNegotiable || false);
      } catch {
        // Silently fail — page shows error state
      } finally {
        setLoading(false);
      }
    })();
  }, [params.slug]);

  // Cooldown timer
  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setInterval(() => setCooldown(c => c - 1), 1000);
    return () => clearInterval(t);
  }, [cooldown]);

  const fullPhone = `${countryCode}${phone.replace(/^0+/, '')}`;

  const selectedZone = zones.find(z => z.id === zoneId);
  const shipping = selectedZone?.price || 0;
  const subtotal = cart.subtotal;
  const total = subtotal + shipping;

  // Send verification code
  const handleSendCode = useCallback(async () => {
    if (!biz || !firstName.trim() || !phone.trim()) {
      setError('Please fill in your name and phone number.');
      return;
    }
    setError('');
    setSendingCode(true);
    try {
      const res = await fetch('/api/web-shop/verify/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessId: biz.id,
          phone: fullPhone,
          firstName: firstName.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Could not send verification code. Try again.');
        return;
      }
      setTokenId(data.tokenId);
      setStep('verify');
      setCooldown(60);
    } catch {
      setError('Network error. Please check your connection.');
    } finally {
      setSendingCode(false);
    }
  }, [biz, firstName, phone, fullPhone]);

  // Verify code
  const handleVerify = useCallback(async () => {
    if (!code.trim() || code.length !== 6) {
      setVerifyError('Enter the 6-digit code.');
      return;
    }
    setVerifyError('');
    setVerifying(true);
    try {
      const res = await fetch('/api/web-shop/verify/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tokenId, code: code.trim(), phone: fullPhone }),
      });
      const data = await res.json();
      if (!res.ok) {
        setVerifyError(data.error || 'Invalid code. Try again.');
        return;
      }
      // Phone verified — now submit order
      await handleCheckout();
    } catch {
      setVerifyError('Network error. Please check your connection.');
    } finally {
      setVerifying(false);
    }
  }, [tokenId, code, fullPhone]);

  // Submit checkout
  const handleCheckout = useCallback(async () => {
    if (!biz) return;
    setStep('submitting');
    setError('');
    try {
      const res = await fetch('/api/web-shop/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tokenId,
          businessId: biz.id,
          firstName: firstName.trim(),
          lastName: lastName.trim() || undefined,
          phone: fullPhone,
          countryCode: biz.countryCode,
          email: email.trim() || undefined,
          address: address.trim() || undefined,
          notes: notes.trim() || undefined,
          zoneId: zoneId || undefined,
          promoCode: promoCode.trim() || undefined,
          items: cart.items.map(i => ({
            product_id: i.product_id,
            name: i.name,
            quantity: i.quantity,
            unit_price: i.price,
            variant_id: i.variant_id,
            variant_label: i.variant_label,
            addons: i.addons,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.code === 'PRICE_CHANGED') {
          if (data.staleItems?.length) {
            cart.updatePrices(data.staleItems);
          }
          setError('Some prices have changed. Your cart has been updated — please review the new totals.');
          setStep('details');
        } else {
          setError(data.error || 'Could not place order. Try again.');
          setStep('verify');
        }
        return;
      }
      // Clear cart and redirect to payment
      cart.clearCart();
      if (data.paymentUrl) {
        window.location.href = data.paymentUrl;
      } else {
        router.push(data.orderPageUrl || `/s/${params.slug}`);
      }
    } catch {
      setError('Network error. Please check your connection.');
      setStep('verify');
    }
  }, [biz, tokenId, firstName, lastName, fullPhone, email, address, notes, zoneId, promoCode, cart, params.slug, router]);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-white dark:bg-gray-950">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-purple-600 border-t-transparent" />
      </div>
    );
  }

  if (!biz || !cart.loaded || cart.items.length === 0) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-white px-4 dark:bg-gray-950">
        <p className="text-gray-600 dark:text-gray-400">Your cart is empty.</p>
        <a href={`/s/${params.slug}`} className="text-purple-600 hover:underline">Back to shop</a>
      </div>
    );
  }

  const cc = biz.countryCode;

  return (
    <div className="min-h-screen bg-white font-normal text-gray-900 dark:bg-gray-950 dark:text-gray-100">
      <div className="mx-auto max-w-xl px-4 pt-4 pb-20">
        <a href={`/s/${params.slug}`} className="inline-flex min-h-[44px] items-center text-[15px] font-medium text-gray-700 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white">
          ← Back to shop
        </a>

        <h1 className="mt-4 text-2xl font-medium">Checkout</h1>

        {/* Order summary */}
        <section className="mt-6 rounded-[14px] border border-gray-200 p-4 dark:border-gray-800">
          <h2 className="text-base font-medium">Order summary</h2>
          <ul className="mt-3 divide-y divide-gray-100 dark:divide-gray-800">
            {cart.items.map(item => (
              <li key={`${item.product_id}:${item.variant_id || ''}`} className="flex items-center justify-between gap-2 py-2 text-[15px]">
                <span>
                  {item.name}{item.variant_label ? ` (${item.variant_label})` : ''} × {item.quantity}
                </span>
                <span className="font-medium">{fmt(item.price * item.quantity, cc)}</span>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex items-center justify-between border-t border-gray-200 pt-3 dark:border-gray-800">
            <span>Subtotal</span>
            <span className="font-medium">{fmt(subtotal, cc)}</span>
          </div>
          {shipping > 0 && (
            <div className="mt-1 flex items-center justify-between text-sm text-gray-600 dark:text-gray-400">
              <span>Delivery ({selectedZone?.name})</span>
              <span>{fmt(shipping, cc)}</span>
            </div>
          )}
          <div className="mt-2 flex items-center justify-between text-lg font-medium">
            <span>Total</span>
            <span>{fmt(total, cc)}</span>
          </div>
        </section>

        {step === 'details' && (
          <form onSubmit={(e) => { e.preventDefault(); handleSendCode(); }} className="mt-8 space-y-5">
            <h2 className="text-base font-medium">Your details</h2>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-sm text-gray-600 dark:text-gray-400">First name *</span>
                <input type="text" required value={firstName} onChange={e => setFirstName(e.target.value)} className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2.5 text-[15px] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900" />
              </label>
              <label className="block">
                <span className="text-sm text-gray-600 dark:text-gray-400">Last name</span>
                <input type="text" value={lastName} onChange={e => setLastName(e.target.value)} className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2.5 text-[15px] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900" />
              </label>
            </div>

            <label className="block">
              <span className="text-sm text-gray-600 dark:text-gray-400">Phone number *</span>
              <div className="mt-1 flex gap-2">
                <select value={countryCode} onChange={e => setCountryCode(e.target.value)} className="w-24 rounded-lg border border-gray-300 px-2 py-2.5 text-[15px] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900">
                  <option value="+234">+234</option>
                  <option value="+1">+1</option>
                  <option value="+44">+44</option>
                </select>
                <input type="tel" required value={phone} onChange={e => setPhone(e.target.value)} placeholder="8012345678" className="block flex-1 rounded-lg border border-gray-300 px-3 py-2.5 text-[15px] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900" />
              </div>
              <p className="mt-1 text-xs text-gray-500">We'll send a WhatsApp code to verify your phone.</p>
            </label>

            <label className="block">
              <span className="text-sm text-gray-600 dark:text-gray-400">Email (optional)</span>
              <input type="email" value={email} onChange={e => setEmail(e.target.value)} className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2.5 text-[15px] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900" />
              <p className="mt-1 text-xs text-gray-500">For your order receipt.</p>
            </label>

            {/* Delivery zone */}
            {zones.length > 0 && (
              <label className="block">
                <span className="text-sm text-gray-600 dark:text-gray-400">Delivery zone *</span>
                <select required value={zoneId} onChange={e => setZoneId(e.target.value)} className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2.5 text-[15px] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900">
                  <option value="">Select a zone</option>
                  {zones.map(z => (
                    <option key={z.id} value={z.id}>
                      {z.name}{z.isPickup ? ' (Pickup)' : ''} — {z.price === 0 ? 'Free' : fmt(z.price, cc)}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {allNegotiable && (
              <p className="rounded-lg bg-yellow-50 px-3 py-2 text-sm text-yellow-800 dark:bg-yellow-900/20 dark:text-yellow-200">
                Delivery pricing varies by area. <a href={`https://waaiio.com/m/${params.slug}`} className="underline">Ask on WhatsApp</a> for a delivery quote.
              </p>
            )}

            {/* Address (shown if a non-pickup zone is selected, or no zones) */}
            {(!zoneId || (selectedZone && !selectedZone.isPickup)) && (
              <label className="block">
                <span className="text-sm text-gray-600 dark:text-gray-400">Delivery address</span>
                <textarea value={address} onChange={e => setAddress(e.target.value)} rows={2} className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2.5 text-[15px] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900" />
              </label>
            )}

            <label className="block">
              <span className="text-sm text-gray-600 dark:text-gray-400">Order notes (optional)</span>
              <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2} className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2.5 text-[15px] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900" />
            </label>

            <label className="block">
              <span className="text-sm text-gray-600 dark:text-gray-400">Promo code (optional)</span>
              <input type="text" value={promoCode} onChange={e => setPromoCode(e.target.value)} className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2.5 text-[15px] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900" />
            </label>

            {error && <p className="text-sm text-red-600">{error}</p>}

            <button
              type="submit"
              disabled={sendingCode}
              className="flex min-h-[48px] w-full items-center justify-center rounded-full bg-purple-600 px-6 py-3 text-base font-medium text-white hover:bg-purple-700 disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-600 focus-visible:ring-offset-2"
            >
              {sendingCode ? 'Sending code...' : 'Continue'}
            </button>
          </form>
        )}

        {step === 'verify' && (
          <div className="mt-8 space-y-5">
            <h2 className="text-base font-medium">Verify your phone</h2>
            <p className="text-sm text-gray-600 dark:text-gray-400">
              We sent a 6-digit code to <strong>{fullPhone}</strong> on WhatsApp. Enter it below.
            </p>

            <label className="block">
              <span className="text-sm text-gray-600 dark:text-gray-400">Verification code</span>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                autoComplete="one-time-code"
                value={code}
                onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2.5 text-center text-2xl font-medium tracking-[0.3em] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900"
                placeholder="000000"
              />
            </label>

            {verifyError && <p className="text-sm text-red-600">{verifyError}</p>}
            {error && <p className="text-sm text-red-600">{error}</p>}

            <button
              type="button"
              onClick={handleVerify}
              disabled={verifying || code.length !== 6}
              className="flex min-h-[48px] w-full items-center justify-center rounded-full bg-purple-600 px-6 py-3 text-base font-medium text-white hover:bg-purple-700 disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-600 focus-visible:ring-offset-2"
            >
              {verifying ? 'Verifying...' : 'Verify and pay'}
            </button>

            <div className="flex items-center justify-between text-sm">
              <button type="button" onClick={() => setStep('details')} className="text-gray-500 hover:text-gray-700 dark:hover:text-gray-300">
                ← Change details
              </button>
              {cooldown > 0 ? (
                <span className="text-gray-400">Resend in {cooldown}s</span>
              ) : (
                <button type="button" onClick={handleSendCode} className="text-purple-600 hover:underline">Resend code</button>
              )}
            </div>

            <p className="mt-4 rounded-lg bg-gray-50 px-3 py-2 text-sm text-gray-600 dark:bg-gray-900 dark:text-gray-400">
              Didn't get the code? <a href={`https://waaiio.com/m/${params.slug}`} className="text-[#25D366] hover:underline">Order on WhatsApp</a> instead.
            </p>
          </div>
        )}

        {step === 'submitting' && (
          <div className="mt-16 flex flex-col items-center gap-4">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-purple-600 border-t-transparent" />
            <p className="text-gray-600 dark:text-gray-400">Placing your order...</p>
          </div>
        )}
      </div>
    </div>
  );
}
