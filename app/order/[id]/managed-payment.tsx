'use client';

import { useRef, useState } from 'react';
import type { ManagedReceipt, ManagedStatus } from '@/lib/shop/web-bank-service';

const input = 'mt-1 block w-full rounded-lg border border-gray-300 p-2.5 text-sm dark:border-gray-700 dark:bg-gray-900';
const button = 'rounded-lg bg-purple-600 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50';
const secondary = 'rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium disabled:opacity-50 dark:border-gray-700';

async function post(path: string, value: object) {
  const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'Please try again.');
  return result;
}

/** Recovery form is equally available for any unavailable bare order URL. */
export function ReceiptRecovery({ id, onVerified }: { id: string; onVerified: () => void }) {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [tokenId, setTokenId] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  async function send() {
    setBusy(true); setNotice('');
    try {
      const result = await post(`/api/web-shop/order/${id}/recovery`, { action: 'send', phone });
      setTokenId(result.tokenId);
      setNotice('If the number matches the original order, a WhatsApp code will arrive shortly.');
    } catch { setNotice('Please try again.'); } finally { setBusy(false); }
  }
  async function verify() {
    setBusy(true); setNotice('');
    try {
      await post(`/api/web-shop/order/${id}/recovery`, { action: 'check', tokenId, phone, code });
      onVerified();
    } catch (error) { setNotice((error as Error).message); } finally { setBusy(false); }
  }
  return <section className="mt-6 w-full max-w-sm space-y-3 rounded-xl border border-gray-200 p-4 dark:border-gray-800">
    <h2 className="font-semibold">Recover your order</h2>
    <p className="text-sm text-gray-600 dark:text-gray-300">Enter the WhatsApp number used when ordering.</p>
    <label className="block text-sm">WhatsApp number<input className={input} type="tel" autoComplete="tel" value={phone} onChange={e => { setPhone(e.target.value); setTokenId(''); }} /></label>
    <button type="button" className={button} disabled={busy || !phone.trim()} onClick={send}>{tokenId ? 'Send another code' : 'Send verification code'}</button>
    {tokenId && <><label className="block text-sm">Verification code<input className={input} inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} /></label>
      <button type="button" className={button} disabled={busy || code.length !== 6} onClick={verify}>Open order</button></>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
  </section>;
}

export function ManagedPayment({ id, status, receipt, onChange }: { id: string; status: ManagedStatus; receipt?: ManagedReceipt; onChange: () => void }) {
  const [noFunds, setNoFunds] = useState(false);
  const [reference, setReference] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  // IDs are request identities, never receipt credentials. Keep them across a network retry.
  const proof = useRef<{ key: string; request: string; uploadRequest: string; lease: string; uploadId?: string; uploaded?: boolean } | null>(null);
  const payRequest = useRef<string | null>(null);
  const base = `/api/web-shop/order/${id}`;
  const open = status.state === 'open' && status.order_status === 'pending';
  const banking = status.method === 'bank_transfer';
  const protectedProof = !!status.accepted_proof_id;
  const hasWindow = Date.parse((banking ? status.bank_deadline : status.card_deadline) || '') > Date.now();

  async function act(action: 'switch_to_card' | 'switch_to_bank' | 'cancel' | 'pay_card') {
    setBusy(true); setNotice('');
    try {
      if (action === 'pay_card' && !payRequest.current) payRequest.current = crypto.randomUUID();
      const result = await post(`${base}/${action === 'cancel' ? 'cancel' : 'tender'}`, {
        action, revision: status.revision, noFundsSent: noFunds, ...(action === 'pay_card' ? { requestId: payRequest.current } : {}),
      });
      if (action === 'cancel' && !result.cancelled) throw new Error('This order could not be cancelled. Check its current status.');
      if (result.paymentUrl) { window.location.assign(result.paymentUrl); return; }
      setNoFunds(false); onChange();
    } catch (error) { setNotice((error as Error).message); onChange(); } finally { setBusy(false); }
  }
  async function submit() {
    if (!receipt || (!file && !reference.trim()) || (file && reference.trim())) return;
    setBusy(true); setNotice('');
    try {
      const key = file ? `file:${file.name}:${file.size}:${file.lastModified}` : `reference:${reference.trim()}`;
      if (!proof.current || proof.current.key !== key) proof.current = { key, request: crypto.randomUUID(), uploadRequest: crypto.randomUUID(), lease: crypto.randomUUID() };
      const current = proof.current;
      const scope = { revision: status.revision, offerId: receipt.offer_id };
      if (file && current.uploadId && !current.uploaded) {
        // After an ambiguous upload/accept response, try the exact existing proof
        // first; a committed acceptance must never require another upload intent.
        try {
          await post(`${base}/proof`, { ...scope, action: 'accept', requestId: current.request, uploadId: current.uploadId, leaseId: current.lease });
          setReference(''); setFile(null); proof.current = null; onChange(); return;
        } catch { /* Retry the same admitted path if it was never delivered. */ }
      }
      if (file && !current.uploaded) {
        if (file.size > 10 * 1024 * 1024) throw new Error('Choose an image up to 10 MiB.');
        const admit = await post(`${base}/proof`, { ...scope, action: 'upload', requestId: current.uploadRequest, mime: file.type, bytes: file.size });
        const { createClient } = await import('@/lib/supabase/client');
        const bucket = createClient().storage.from('web-bank-proof');
        // An ambiguous upload may have committed. Finalization checks the real object; it cannot accept a missing one.
        const uploaded = await bucket.uploadToSignedUrl(admit.path, admit.token, file, { contentType: file.type, upsert: false }).catch(() => null);
        current.uploadId = admit.uploadId;
        current.uploaded = !!uploaded && !uploaded.error;
      }
      await post(`${base}/proof`, { ...scope, action: 'accept', requestId: current.request,
        ...(file ? { uploadId: current.uploadId, leaseId: current.lease } : { reference: reference.trim() }) });
      setReference(''); setFile(null); proof.current = null; onChange();
    } catch (error) {
      // Retry the same intent and lease. Never generate a new proof request on an ambiguous response.
      setNotice((error as Error).message);
    } finally { setBusy(false); }
  }
  return <section aria-label="Payment" className="space-y-4 rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900">
    <h2 className="font-semibold">{banking ? 'Bank transfer' : 'Card payment'}</h2>
    {protectedProof && open && <p role="status" className="text-sm">Proof received. The business will check the funds and update your order.</p>}
    {open && !protectedProof && !hasWindow && <p role="status" className="text-sm">Your payment window has ended. Check back for the current order status.</p>}
    {open && !protectedProof && banking && receipt && hasWindow && <>
      <p className="text-sm">Transfer the exact amount using this reference before {new Date(receipt.expires_at).toLocaleString()}.</p>
      <dl className="space-y-2 text-sm">
        {([['Amount', new Intl.NumberFormat('en', { style: 'currency', currency: receipt.currency }).format(receipt.amount_minor / 100)], ['Bank', receipt.bank_name], ['Account name', receipt.account_name], ['Account number', receipt.account_number], ['Reference', receipt.reference]]).map(([label, value]) => <div key={label} className="flex justify-between gap-3"><dt>{label}</dt><dd className="break-all text-right font-semibold">{value}</dd></div>)}
      </dl>
      <div className="space-y-2 border-t pt-3">
        <h3 className="text-sm font-semibold">Submit payment proof</h3>
        <label className="block text-sm">Transfer reference<input className={input} value={reference} maxLength={128} disabled={!!file} onChange={e => setReference(e.target.value)} /></label>
        <label className="block text-sm">Or upload a screenshot (up to 10 MiB)<input className={input} type="file" accept="image/jpeg,image/png,image/webp,image/heic" disabled={!!reference.trim()} onChange={e => { setFile(e.target.files?.[0] ?? null); proof.current = null; }} /></label>
        <button type="button" className={button} disabled={busy || (!file && !reference.trim())} onClick={submit}>Submit proof</button>
      </div>
      <label className="flex gap-2 text-sm"><input type="checkbox" checked={noFunds} onChange={e => setNoFunds(e.target.checked)} />I confirm I have not sent any funds for this order.</label>
      <div className="flex flex-wrap gap-2"><button type="button" className={secondary} disabled={busy || !noFunds} onClick={() => act('switch_to_card')}>Switch to card</button>
        <button type="button" className={secondary} disabled={busy || !noFunds} onClick={() => act('cancel')}>Cancel order</button></div>
    </>}
    {open && !banking && hasWindow && <div className="flex flex-wrap gap-2">
      {status.checkout_url ? <a className={button} href={status.checkout_url}>Pay now</a> : <button type="button" className={button} disabled={busy} onClick={() => act('pay_card')}>Pay now</button>}
      <button type="button" className={secondary} disabled={busy} onClick={() => act('switch_to_bank')}>Bank transfer</button>
      <button type="button" className={secondary} disabled={busy} onClick={() => act('cancel')}>Cancel order</button>
    </div>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
  </section>;
}
