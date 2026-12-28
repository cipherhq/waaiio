'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useWebCart } from '@/lib/shop/use-web-cart';
import { cartLineKey } from '@/lib/shop/web-shop-types';
import { checkCartStock, stockReasonText } from '@/lib/shop/cart-stock';
import { COUNTRIES, formatCurrency, type CountryCode } from '@/lib/constants';
import AddressAutocomplete from '@/components/ui/AddressAutocomplete';
import { CUSTOMER_FEE_LABELS_EN, customerFeeTotalChangedEn } from '@/lib/payments/customerFeeLabels';

type Step = 'details' | 'verify' | 'submitting';

const pendingOrderKey = (businessId: string) => `waaiio-web-pending-order:${businessId}`;

interface Zone { id: string; name: string; price: number; estimatedTime: string | null; isPickup: boolean }
interface Shop { id: string; name: string; currency: string | null; countryCode: string; orderUrl: string }
interface Quote {
  subtotal: number; addonsTotal: number; shipping: number; discount: number; volumeDiscount: number; tax: number; total: number;
  promoApplied: boolean; promoError: string | null; bankAvailable?: boolean;
  /** Present only when paying by card carries the payment fee (F15); never today. */
  paymentFee?: number; totalToPay?: number;
}

const NOTES_MAX = 500;
const ADDRESS_MAX = 500;
const DIAL_CODES = [...new Set(Object.values(COUNTRIES).map(c => c.dialingCode))];
const inputClass = 'mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2.5 text-[15px] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900';
const primaryButton = 'flex min-h-[48px] w-full items-center justify-center rounded-full bg-purple-600 px-6 py-3 text-base font-medium text-white hover:bg-purple-700 disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-600 focus-visible:ring-offset-2';

export default function CheckoutPage() {
  const params = useParams() as { slug: string };
  const router = useRouter();

  const [shop, setShop] = useState<Shop | null>(null);
  const [zones, setZones] = useState<Zone[]>([]);
  const [hasNegotiable, setHasNegotiable] = useState(false);
  const [allNegotiable, setAllNegotiable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);

  const cart = useWebCart(shop?.id || '');
  const { items: cartItems, updatePrices } = cart;

  const [step, setStep] = useState<Step>('details');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [phone, setPhone] = useState('');
  const [dialCode, setDialCode] = useState('+234');
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  const [notes, setNotes] = useState('');
  const [zoneId, setZoneId] = useState('');
  // Shops without delivery zones: Delivery or Pickup (WS-D2, same choice as WhatsApp).
  const [fulfilment, setFulfilment] = useState<'' | 'delivery' | 'pickup'>('');
  const [promoCode, setPromoCode] = useState('');

  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState('');

  const [tokenId, setTokenId] = useState('');
  const [verifiedFor, setVerifiedFor] = useState('');
  const [code, setCode] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [emailCodeSent, setEmailCodeSent] = useState(false);
  const [sends, setSends] = useState(0);
  const [cooldown, setCooldown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [verifyError, setVerifyError] = useState('');

  const [paymentMethod, setPaymentMethod] = useState<'card' | 'bank_transfer'>('card');
  const [error, setError] = useState('');
  // WS-C5 / WS-O1(a): cart lines that cannot be ordered as they are, named, each with Remove.
  const [problemLines, setProblemLines] = useState<Array<{ key: string; productId: string; variantId?: string; text: string }>>([]);
  const [unpaidOrderUrl, setUnpaidOrderUrl] = useState('');
  const [shopBusy, setShopBusy] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch(`/api/web-shop/zones?slug=${encodeURIComponent(params.slug)}`);
        if (!res.ok) { setUnavailable(true); return; }
        const data = await res.json();
        setShop(data.business);
        setZones(data.zones || []);
        setHasNegotiable(!!data.hasNegotiable);
        setAllNegotiable(!!data.allNegotiable);
        const dial = COUNTRIES[data.business.countryCode as CountryCode]?.dialingCode;
        if (dial) setDialCode(dial);
      } catch {
        setUnavailable(true);
      } finally {
        setLoading(false);
      }
    })();
  }, [params.slug]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setInterval(() => setCooldown(c => c - 1), 1000);
    return () => clearInterval(t);
  }, [cooldown]);

  const cc = (shop?.countryCode || 'NG') as CountryCode;
  const fmt = (n: number) => formatCurrency(n, cc);
  // The payment fee applies to paying by card only; a bank transfer never carries it (F15, F18).
  const cardFeeShown = paymentMethod === 'card';
  const fullPhone = `${dialCode}${phone.replace(/\D/g, '').replace(/^0+/, '')}`;
  const selectedZone = zones.find(z => z.id === zoneId);
  const needsAddress = zones.length > 0 ? (!!selectedZone && !selectedZone.isPickup) : fulfilment === 'delivery';
  const isVerified = !!tokenId && verifiedFor === fullPhone;

  const cartPayload = useCallback(() => cartItems.map(i => ({
    product_id: i.product_id,
    quantity: i.quantity,
    unit_price: i.price,
    variant_id: i.variant_id || null,
    addons: (i.addons || []).map(a => ({ id: a.id, quantity: a.quantity || 1 })),
  })), [cartItems]);

  // The real total (tax, discounts, promo) from the server; refreshed when the order changes.
  const quoteSeq = useRef(0);
  const appliedPromo = promoCode.trim();
  useEffect(() => {
    if (!shop || cartItems.length === 0) return;
    if (zones.length > 0 && !zoneId) { setQuote(null); return; }
    const seq = ++quoteSeq.current;
    const t = setTimeout(async () => {
      try {
        const res = await fetch('/api/web-shop/checkout/quote', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ businessId: shop.id, items: cartPayload(), zoneId: zoneId || null, promoCode: appliedPromo || null }),
        });
        const data = await res.json();
        if (seq !== quoteSeq.current) return;
        if (!res.ok) {
          if (data.code === 'PRICE_CHANGED' && data.staleItems?.length) updatePrices(data.staleItems);
          // WS-C5: name the items the price check refused, each with Remove (Reviewer A R3-1).
          if (Array.isArray(data.productIds) && (data.code === 'ITEM_UNAVAILABLE' || data.code === 'WHATSAPP_ONLY')) {
            setProblemLines(cartItems.filter(i => data.productIds.includes(i.product_id)).map(i => ({
              key: cartLineKey(i), productId: i.product_id, variantId: i.variant_id,
              text: `${i.name}: ${data.code === 'WHATSAPP_ONLY' ? 'Order on WhatsApp' : 'No longer available'}`,
            })));
          }
          setQuote(null);
          setQuoteError(data.error || 'We could not check prices right now. Please try again.');
          return;
        }
        setProblemLines([]);
        setQuote(data);
        setQuoteError('');
      } catch {
        if (seq === quoteSeq.current) setQuoteError('We could not check prices right now. Please try again.');
      }
    }, 400);
    return () => clearTimeout(t);
  }, [shop, cartItems, updatePrices, cartPayload, zoneId, zones.length, appliedPromo]);

  const detailsError = (): string => {
    if (!firstName.trim() || !lastName.trim()) return 'Enter your first and last name.';
    if (phone.replace(/\D/g, '').length < 6) return 'Enter your phone number.';
    if (zones.length > 0 ? !zoneId : !fulfilment) return 'Choose delivery or pickup.';
    if (needsAddress && !address.trim()) return 'Enter your delivery address.';
    if (needsAddress && address.length > ADDRESS_MAX) return `Delivery address can be up to ${ADDRESS_MAX} characters.`;
    if (notes.length > NOTES_MAX) return `Notes can be up to ${NOTES_MAX} characters.`;
    if (quote?.promoError) return quote.promoError;
    if (!quote) return quoteError || 'Checking your total…';
    return '';
  };

  /** Checks stock; lists any line that cannot be ordered. True when the cart is fine (or the check failed). */
  const showStockProblems = useCallback(async (): Promise<boolean> => {
    if (!shop) return true;
    const stock = await checkCartStock(shop.id, cart.items);
    if (stock.available) { setProblemLines([]); return true; }
    setProblemLines(stock.lines.filter(l => !l.ok).map(l => {
      const item = cart.items.find(i => cartLineKey(i) === l.key);
      return { key: l.key, productId: l.productId, variantId: l.variantId, text: `${item?.name || 'An item'}: ${stockReasonText(l)}` };
    }));
    setError('Please update your cart.');
    return false;
  }, [shop, cart.items]);

  // Back from the payment page: an order still waiting for payment is shown, never a bare empty cart.
  useEffect(() => {
    if (!shop) return;
    let raw: string | null = null;
    try { raw = localStorage.getItem(pendingOrderKey(shop.id)); } catch { return; }
    if (!raw) return;
    let saved: { orderId?: string; url?: string } = {};
    try { saved = JSON.parse(raw); } catch { /* ignore */ }
    if (!saved.orderId || !saved.url) { try { localStorage.removeItem(pendingOrderKey(shop.id)); } catch { /* ignore */ } return; }
    fetch(`/api/web-shop/order/${encodeURIComponent(saved.orderId)}`)
      .then(r => (r.ok ? r.json() : null))
      .then(order => {
        if (order && order.status === 'pending' && !order.paidAt) setUnpaidOrderUrl(saved.url!);
        else localStorage.removeItem(pendingOrderKey(shop.id));
      })
      .catch(() => undefined);
  }, [shop]);

  const handleSendCode = useCallback(async () => {
    if (!shop) return;
    setError(''); setVerifyError(''); setUnpaidOrderUrl(''); setShopBusy(false); setProblemLines([]);
    setBusy(true);
    try {
      try {
        if (!(await showStockProblems())) return;
      } catch {
        // The server checks stock again when the order is created.
      }
      const res = await fetch('/api/web-shop/verify/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessId: shop.id, phone: fullPhone, firstName: firstName.trim(), lastName: lastName.trim(),
          email: email.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'We could not send a code. Please try again.');
        if (data.code === 'TOO_MANY_CODES' || data.code === 'SEND_FAILED') setSends(3);
        return;
      }
      setTokenId(data.tokenId);
      setVerifiedFor('');
      setEmailCodeSent(!!data.emailCodeSent);
      setCode(''); setEmailCode('');
      setSends(s => s + 1);
      setCooldown(60);
      setStep('verify');
    } catch {
      setError('Network error. Please check your connection.');
    } finally {
      setBusy(false);
    }
  }, [shop, cart.items, fullPhone, firstName, lastName, email, showStockProblems]);

  const handleCheckout = useCallback(async (token: string) => {
    if (!shop || !quote) return;
    setStep('submitting');
    setError('');
    try {
      const res = await fetch('/api/web-shop/checkout', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tokenId: token, businessId: shop.id, items: cartPayload(),
          zoneId: zoneId || null, fulfilment: zones.length > 0 ? null : fulfilment, address: needsAddress ? address.trim() : '', notes: notes.trim(),
          promoCode: appliedPromo || null, expectedTotal: quote.total,
          // F17: the card total this page showed, payment fee included (none today).
          ...(cardFeeShown && quote.totalToPay != null ? { expectedPayTotal: quote.totalToPay } : {}),
          ...(quote.bankAvailable || paymentMethod === 'bank_transfer' ? { paymentMethod } : {}),
        }),
      });
      const data = await res.json();
      if (res.ok) {
        cart.clearCart();
        // WS-O3 / A4: if the customer comes Back from the payment page, lead them to this order.
        try { localStorage.setItem(pendingOrderKey(shop.id), JSON.stringify({ orderId: data.orderId, url: data.orderPageUrl })); } catch { /* private mode */ }
        // F17: the payment would charge a different total from the one shown. Ask before opening it;
        // the order is saved either way and its page offers "Pay now".
        if (data.paymentUrl && data.totalChanged === true && typeof data.totalToPay === 'number'
          && !window.confirm(customerFeeTotalChangedEn(formatCurrency(data.totalToPay, cc)))) {
          router.push(data.orderPageUrl);
          return;
        }
        if (data.paymentUrl) window.location.href = data.paymentUrl;
        else router.push(data.orderPageUrl);
        return;
      }
      setStep('details');
      switch (data.code) {
        case 'PRICE_CHANGED':
          if (data.staleItems?.length) cart.updatePrices(data.staleItems);
          setError('Some prices have changed. Your cart has been updated — please review the new total.');
          break;
        case 'TOTAL_CHANGED':
          setQuote(q => (q && typeof data.total === 'number' ? { ...q, total: data.total } : q));
          setError(data.error);
          break;
        case 'ITEM_UNAVAILABLE':
        case 'OUT_OF_STOCK':
          // Name the lines and offer Remove; a failed check still shows the server's words.
          setError(data.error);
          await showStockProblems().catch(() => undefined);
          break;
        case 'WHATSAPP_ONLY':
          setError(data.error);
          if (Array.isArray(data.productIds)) {
            setProblemLines(cart.items.filter(i => data.productIds.includes(i.product_id)).map(i => ({
              key: cartLineKey(i), productId: i.product_id, variantId: i.variant_id, text: `${i.name}: Order on WhatsApp`,
            })));
          }
          break;
        case 'UNPAID_ORDER_EXISTS':
          setUnpaidOrderUrl(data.orderPageUrl);
          break;
        case 'SHOP_BUSY':
          setShopBusy(true);
          break;
        case 'PAYMENT_INIT_FAILED':
          // The order is saved; "Place order and pay" retries the payment page for it.
          setError(data.error);
          break;
        case 'NOT_VERIFIED':
        case 'VERIFY_EXPIRED':
          setTokenId(''); setVerifiedFor('');
          setError(data.error);
          break;
        default:
          setError(data.error || 'Something went wrong, please try again');
      }
    } catch {
      setStep('details');
      setError('Network error. Please check your connection.');
    }
  }, [shop, quote, cartPayload, zoneId, fulfilment, zones.length, needsAddress, address, notes, appliedPromo, cart, router, showStockProblems, paymentMethod, cardFeeShown, cc]);

  const handleVerify = useCallback(async () => {
    if (code.length !== 6) { setVerifyError('Enter the 6-digit code.'); return; }
    if (emailCodeSent && emailCode && emailCode.length !== 6) { setVerifyError('Enter the 6-digit email code, or leave it empty.'); return; }
    setVerifyError('');
    setBusy(true);
    try {
      const res = await fetch('/api/web-shop/verify/check', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tokenId, code, phone: fullPhone }),
      });
      const data = await res.json();
      if (!res.ok) {
        setVerifyError(data.code === 'WRONG_CODE' && typeof data.attemptsRemaining === 'number'
          ? `Wrong code. ${data.attemptsRemaining} ${data.attemptsRemaining === 1 ? 'try' : 'tries'} left.`
          : data.error || 'Wrong code');
        return;
      }
      if (emailCodeSent && emailCode) {
        const er = await fetch('/api/web-shop/verify/check', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tokenId, code: emailCode, kind: 'email', email: email.trim() }),
        });
        if (!er.ok) {
          const ed = await er.json();
          setVerifiedFor(fullPhone);
          setVerifyError(`Email: ${ed.error || 'Wrong code'}. Your phone is verified — clear the email code to continue without it.`);
          return;
        }
      }
      setVerifiedFor(fullPhone);
      await handleCheckout(tokenId);
    } catch {
      setVerifyError('Network error. Please check your connection.');
    } finally {
      setBusy(false);
    }
  }, [code, emailCode, emailCodeSent, tokenId, fullPhone, email, handleCheckout]);

  const onContinue = () => {
    const problem = detailsError();
    if (problem) { setError(problem); return; }
    if (isVerified) handleCheckout(tokenId);
    else handleSendCode();
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-white dark:bg-gray-950" role="status" aria-label="Loading">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-purple-600 border-t-transparent" />
      </div>
    );
  }

  if (unavailable || !shop) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-white px-4 text-center dark:bg-gray-950">
        <p className="text-gray-600 dark:text-gray-400">Online ordering is not available for this shop.</p>
        <a href={`/s/${params.slug}`} className="text-purple-600 hover:underline">Back to shop</a>
      </div>
    );
  }

  if (!cart.loaded || cart.items.length === 0) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-white px-4 dark:bg-gray-950">
        {unpaidOrderUrl ? (
          <div role="alert" className="rounded-lg bg-yellow-50 px-4 py-3 text-[15px] text-yellow-900 dark:bg-yellow-900/20 dark:text-yellow-100">
            <p>You have an order waiting for payment.</p>
            <a href={unpaidOrderUrl} className="mt-2 inline-flex min-h-[44px] items-center font-medium underline">Pay now or cancel it</a>
          </div>
        ) : <p className="text-gray-600 dark:text-gray-400">Your cart is empty.</p>}
        <a href={`/s/${params.slug}`} className="text-purple-600 hover:underline">Back to shop</a>
      </div>
    );
  }

  const waLink = <a href={shop.orderUrl} className="font-medium text-[#128C4A] underline dark:text-[#25D366]">Order on WhatsApp</a>;

  return (
    <div className="min-h-screen bg-white font-normal text-gray-900 dark:bg-gray-950 dark:text-gray-100">
      <main className="mx-auto max-w-xl px-4 pt-4 pb-20">
        <a href={`/s/${params.slug}`} className="inline-flex min-h-[44px] items-center text-[15px] font-medium text-gray-700 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white">
          ← Back to shop
        </a>

        <h1 className="mt-4 text-2xl font-medium">Checkout</h1>

        <section aria-labelledby="summary-heading" className="mt-6 rounded-[14px] border border-gray-200 p-4 dark:border-gray-800">
          <h2 id="summary-heading" className="text-base font-medium">Order summary</h2>
          <ul className="mt-3 divide-y divide-gray-100 dark:divide-gray-800">
            {cart.items.map(item => (
              <li key={cartLineKey(item)} className="py-2 text-[15px]">
                <div className="flex items-center justify-between gap-2">
                  <span>{item.name}{item.variant_label ? ` (${item.variant_label})` : ''} × {item.quantity}</span>
                  <span className="font-medium">{fmt(item.price * item.quantity)}</span>
                </div>
                {(item.addons || []).map(a => (
                  <div key={a.id} className="flex items-center justify-between gap-2 pl-3 text-sm text-gray-600 dark:text-gray-400">
                    <span>+ {a.name}{(a.quantity || 1) > 1 ? ` × ${a.quantity}` : ''}</span>
                    <span>{fmt(a.price * (a.quantity || 1))}</span>
                  </div>
                ))}
              </li>
            ))}
          </ul>
          {quote ? (
            <dl className="mt-3 space-y-1 border-t border-gray-200 pt-3 text-[15px] dark:border-gray-800">
              <div className="flex justify-between"><dt>Subtotal</dt><dd>{fmt(quote.subtotal + quote.addonsTotal)}</dd></div>
              {quote.shipping > 0 && <div className="flex justify-between text-gray-600 dark:text-gray-400"><dt>Delivery ({selectedZone?.name})</dt><dd>{fmt(quote.shipping)}</dd></div>}
              {quote.volumeDiscount > 0 && <div className="flex justify-between text-gray-600 dark:text-gray-400"><dt>Volume discount</dt><dd>−{fmt(quote.volumeDiscount)}</dd></div>}
              {quote.discount > 0 && <div className="flex justify-between text-gray-600 dark:text-gray-400"><dt>Promo</dt><dd>−{fmt(quote.discount)}</dd></div>}
              {quote.tax > 0 && <div className="flex justify-between text-gray-600 dark:text-gray-400"><dt>Tax</dt><dd>{fmt(quote.tax)}</dd></div>}
              {/* F15 (Owner option A): with the fees the total reads "Price", then the fees and the one total to pay. */}
              {cardFeeShown && quote.paymentFee != null && quote.totalToPay != null ? (
                <>
                  <div className="flex justify-between pt-1"><dt>{CUSTOMER_FEE_LABELS_EN.price}</dt><dd>{fmt(quote.total)}</dd></div>
                  <div className="flex justify-between text-gray-600 dark:text-gray-400"><dt>{CUSTOMER_FEE_LABELS_EN.fee}</dt><dd>{fmt(quote.paymentFee)}</dd></div>
                  <div className="flex justify-between pt-1 text-lg font-medium"><dt>{CUSTOMER_FEE_LABELS_EN.total}</dt><dd>{fmt(quote.totalToPay)}</dd></div>
                  <p className="pt-1 text-sm text-gray-600 dark:text-gray-400">{CUSTOMER_FEE_LABELS_EN.note}</p>
                </>
              ) : (
                <div className="flex justify-between pt-1 text-lg font-medium"><dt>Total</dt><dd>{fmt(quote.total)}</dd></div>
              )}
            </dl>
          ) : (
            <p className="mt-3 border-t border-gray-200 pt-3 text-sm text-gray-600 dark:border-gray-800 dark:text-gray-400" aria-live="polite">
              {quoteError || (zones.length > 0 && !zoneId ? 'Choose delivery or pickup to see your total.' : 'Checking your total…')}
            </p>
          )}
        </section>

        {unpaidOrderUrl && (
          <div role="alert" className="mt-6 rounded-lg bg-yellow-50 px-4 py-3 text-[15px] text-yellow-900 dark:bg-yellow-900/20 dark:text-yellow-100">
            <p>You have an order waiting for payment.</p>
            <a href={unpaidOrderUrl} className="mt-2 inline-flex min-h-[44px] items-center font-medium underline">Pay now or cancel it</a>
          </div>
        )}

        {shopBusy && (
          <div role="alert" className="mt-6 rounded-lg bg-yellow-50 px-4 py-3 text-[15px] text-yellow-900 dark:bg-yellow-900/20 dark:text-yellow-100">
            This shop is busy right now. {waLink}.
          </div>
        )}

        {step === 'details' && (
          <form onSubmit={(e) => { e.preventDefault(); onContinue(); }} className="mt-8 space-y-5" noValidate>
            <h2 className="text-base font-medium">Your details</h2>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-sm text-gray-600 dark:text-gray-400">First name *</span>
                <input type="text" required autoComplete="given-name" maxLength={100} value={firstName} onChange={e => setFirstName(e.target.value)} className={inputClass} />
              </label>
              <label className="block">
                <span className="text-sm text-gray-600 dark:text-gray-400">Last name *</span>
                <input type="text" required autoComplete="family-name" maxLength={100} value={lastName} onChange={e => setLastName(e.target.value)} className={inputClass} />
              </label>
            </div>

            <div>
              <label htmlFor="phone" className="text-sm text-gray-600 dark:text-gray-400">Phone number *</label>
              <div className="mt-1 flex gap-2">
                <select aria-label="Country code" value={dialCode} onChange={e => setDialCode(e.target.value)} className="w-24 rounded-lg border border-gray-300 px-2 py-2.5 text-[15px] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900">
                  {DIAL_CODES.map(d => <option key={d} value={d}>{d}</option>)}
                </select>
                <input id="phone" type="tel" required autoComplete="tel-national" value={phone} onChange={e => setPhone(e.target.value)} aria-describedby="phone-help" className="block flex-1 rounded-lg border border-gray-300 px-3 py-2.5 text-[15px] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900" />
              </div>
              <p id="phone-help" className="mt-1 text-xs text-gray-500">We&apos;ll send a WhatsApp code to verify your phone.</p>
            </div>

            <label className="block">
              <span className="text-sm text-gray-600 dark:text-gray-400">Email (optional)</span>
              <input type="email" autoComplete="email" maxLength={255} value={email} onChange={e => setEmail(e.target.value)} className={inputClass} />
              <p className="mt-1 text-xs text-gray-500">For your order receipt.</p>
            </label>

            {zones.length > 0 && (
              <label className="block">
                <span className="text-sm text-gray-600 dark:text-gray-400">Delivery or pickup *</span>
                <select required value={zoneId} onChange={e => setZoneId(e.target.value)} className={inputClass}>
                  <option value="">Choose one</option>
                  {zones.map(z => (
                    <option key={z.id} value={z.id}>
                      {z.name}{z.isPickup ? ' (Pickup)' : ''} — {z.price === 0 ? 'Free' : fmt(z.price)}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {shop && zones.length === 0 && !allNegotiable && (
              <fieldset className="block">
                <legend className="text-sm text-gray-600 dark:text-gray-400">Delivery or pickup *</legend>
                <div className="mt-1 flex gap-4">
                  {(['delivery', 'pickup'] as const).map(v => (
                    <label key={v} className="flex items-center gap-2 text-sm">
                      <input type="radio" name="fulfilment" required value={v} checked={fulfilment === v} onChange={() => setFulfilment(v)} />
                      {v === 'delivery' ? 'Delivery' : 'Pickup'}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}

            {(allNegotiable || hasNegotiable) && (
              <p className="rounded-lg bg-yellow-50 px-3 py-2 text-sm text-yellow-800 dark:bg-yellow-900/20 dark:text-yellow-200">
                {allNegotiable ? 'Delivery pricing varies by area.' : 'Not seeing your area?'} <a href={shop.orderUrl} className="underline">Ask on WhatsApp</a> for a delivery quote.
              </p>
            )}

            {needsAddress && (
              <div className="block">
                <label htmlFor="delivery-address" className="text-sm text-gray-600 dark:text-gray-400">Delivery address *</label>
                <AddressAutocomplete
                  id="delivery-address"
                  required
                  maxLength={ADDRESS_MAX}
                  countryCode={shop.countryCode}
                  defaultValue={address}
                  onManualChange={setAddress}
                  onSelect={result => setAddress(result.formattedAddress || result.address)}
                  className={inputClass}
                />
              </div>
            )}

            <label className="block">
              <span className="text-sm text-gray-600 dark:text-gray-400">Order notes (optional)</span>
              <textarea maxLength={NOTES_MAX} value={notes} onChange={e => setNotes(e.target.value)} rows={2} aria-describedby="notes-count" className={inputClass} />
              <span id="notes-count" className="mt-1 block text-right text-xs text-gray-500">{notes.length}/{NOTES_MAX}</span>
            </label>

            <label className="block">
              <span className="text-sm text-gray-600 dark:text-gray-400">Promo code (optional)</span>
              <input type="text" autoCapitalize="characters" value={promoCode} onChange={e => setPromoCode(e.target.value)} aria-describedby="promo-status" className={inputClass} />
              <span id="promo-status" aria-live="polite" className={`mt-1 block text-xs ${quote?.promoError ? 'text-red-600' : 'text-green-700 dark:text-green-400'}`}>
                {appliedPromo && quote ? (quote.promoError || (quote.promoApplied ? 'Promo applied' : '')) : ''}
              </span>
            </label>

            {(quote?.bankAvailable || paymentMethod === 'bank_transfer') && (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Payment method</legend>
                <label className="flex items-center gap-2 text-sm"><input type="radio" name="paymentMethod" checked={paymentMethod === 'card'} onChange={() => setPaymentMethod('card')} />Card</label>
                <label className="flex items-center gap-2 text-sm"><input type="radio" name="paymentMethod" checked={paymentMethod === 'bank_transfer'} disabled={!quote?.bankAvailable} onChange={() => setPaymentMethod('bank_transfer')} />Bank transfer</label>
                {!quote?.bankAvailable && <p className="text-sm">Bank transfer is no longer available for this total. Choose card to continue.</p>}
              </fieldset>
            )}

            {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
            {problemLines.length > 0 && (
              <ul className="space-y-1 text-sm">
                {problemLines.map(l => (
                  <li key={l.key} className="flex items-center justify-between gap-3">
                    <span>{l.text}</span>
                    <button type="button" className="min-h-[44px] px-2 underline" aria-label={`Remove ${l.text.split(':')[0]} from cart`}
                      onClick={() => { cart.removeItem(l.productId, l.variantId); setProblemLines(p => p.filter(x => x.key !== l.key)); }}>
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <button type="submit" disabled={busy || allNegotiable} className={primaryButton}>
              {busy ? 'Sending code…' : isVerified ? 'Place order and pay' : 'Continue'}
            </button>
            {sends >= 3 && <p className="text-center text-sm text-gray-600 dark:text-gray-400">Having trouble? {waLink}</p>}
          </form>
        )}

        {step === 'verify' && (
          <div className="mt-8 space-y-5">
            <h2 className="text-base font-medium">Verify your phone</h2>
            <p className="text-sm text-gray-600 dark:text-gray-400">
              We sent a 6-digit code to <strong>{fullPhone}</strong> on WhatsApp. Enter it below.
            </p>

            <label className="block">
              <span className="text-sm text-gray-600 dark:text-gray-400">WhatsApp code</span>
              <input type="text" inputMode="numeric" maxLength={6} autoComplete="one-time-code" value={code}
                onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2.5 text-center text-2xl font-medium tracking-[0.3em] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900" />
            </label>

            {emailCodeSent && (
              <label className="block">
                <span className="text-sm text-gray-600 dark:text-gray-400">Email code (optional)</span>
                <input type="text" inputMode="numeric" maxLength={6} value={emailCode}
                  onChange={e => setEmailCode(e.target.value.replace(/\D/g, '').slice(0, 6))} aria-describedby="email-code-help"
                  className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2.5 text-center text-xl tracking-[0.3em] focus:border-purple-500 focus:ring-1 focus:ring-purple-500 dark:border-gray-700 dark:bg-gray-900" />
                <span id="email-code-help" className="mt-1 block text-xs text-gray-500">We also sent a code to {email.trim()}. Confirm it to get your receipt by email.</span>
              </label>
            )}

            {(verifyError || error) && <p role="alert" className="text-sm text-red-600">{verifyError || error}</p>}

            <button type="button" onClick={handleVerify} disabled={busy || code.length !== 6} className={primaryButton}>
              {busy ? 'Verifying…' : 'Verify and pay'}
            </button>

            <div className="flex items-center justify-between text-sm">
              <button type="button" onClick={() => { setStep('details'); setVerifyError(''); }} className="min-h-[44px] text-gray-600 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-200">
                ← Change details
              </button>
              {sends >= 3 ? null : cooldown > 0 ? (
                <span className="text-gray-500" aria-live="polite">Resend in {cooldown}s</span>
              ) : (
                <button type="button" onClick={handleSendCode} disabled={busy} className="min-h-[44px] text-purple-600 hover:underline">Resend code</button>
              )}
            </div>

            {(cooldown <= 0 || sends >= 3) && (
              <p className="mt-4 rounded-lg bg-gray-50 px-3 py-2 text-sm text-gray-600 dark:bg-gray-900 dark:text-gray-400">
                Having trouble? {waLink}
              </p>
            )}
          </div>
        )}

        {step === 'submitting' && (
          <div className="mt-16 flex flex-col items-center gap-4" role="status">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-purple-600 border-t-transparent" aria-hidden="true" />
            <p className="text-gray-600 dark:text-gray-400">Placing your order…</p>
          </div>
        )}
      </main>
    </div>
  );
}
