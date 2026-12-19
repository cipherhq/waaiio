'use client';
import { useEffect, useRef, useState } from 'react';
type Late = { id: string; disposition: 'received'|'returned'; amount_minor: number; currency: string; evidence_reference: string; received_id: string|null; created_at: string; remaining_minor: number|null };
type Cursor = { created_at: string; id: string };
export function ManagedLateFunds({ transferId, businessId, onClose }: { transferId: string; businessId: string; onClose: () => void }) {
  const [records,setRecords] = useState<Late[]>([]), [cursor,setCursor] = useState<Cursor|null>(null);
  const [amount,setAmount] = useState(''), [reference,setReference] = useState(''), [receivedId,setReceived] = useState('');
  const [busy,setBusy] = useState(false), [notice,setNotice] = useState('');
  const pending = useRef<{ key: string; id: string }|null>(null);
  const path = `/api/dashboard/pending-transfers/${transferId}/late-funds?business_id=${encodeURIComponent(businessId)}`;
  async function load(next?: Cursor) {
    setBusy(true);
    try {
      const r = await fetch(path + (next ? `&afterCreated=${encodeURIComponent(next.created_at)}&afterId=${encodeURIComponent(next.id)}` : ''), { cache: 'no-store' });
      const d = await r.json(); if (!r.ok) throw new Error();
      setRecords(old => next ? [...old,...d.records] : d.records); setCursor(d.next_cursor);
    } catch { setNotice('Records are unavailable. Please try again.'); } finally { setBusy(false); }
  }
  useEffect(() => { void load(); /* dialog identity is fixed while mounted */ // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transferId,businessId]);
  async function save() {
    if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(amount) || !reference.trim()) { setNotice('Enter the verified amount and reference.'); return; }
    const [whole, fraction=''] = amount.split('.'); const amountMinor = Number(whole)*100+Number(fraction.padEnd(2,'0'));
    const details = { disposition: receivedId ? 'returned' : 'received', amountMinor, reference: reference.trim(), receivedId: receivedId || null };
    const key = JSON.stringify(details); if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() };
    setBusy(true); setNotice('');
    try {
      const response = await fetch(path, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ ...details, requestId:pending.current.id }) });
      const data = await response.json(); if (!response.ok) throw new Error(data.error);
      setAmount('');setReference('');setReceived('');pending.current = null;await load();
    } catch (e) { setNotice((e as Error).message || 'Please try again.'); } finally { setBusy(false); }
  }
  const fmt = (n: number, currency = 'NGN') => new Intl.NumberFormat('en', { style:'currency',currency }).format(n/100);
  const input='mt-1 block w-full rounded-md border border-gray-300 p-2 dark:border-gray-700 dark:bg-gray-900';
  return <div role="dialog" aria-modal="true" aria-label="Late bank funds" className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
    <section className="max-h-[90vh] w-full max-w-lg space-y-3 overflow-auto rounded-xl bg-white p-5 dark:bg-gray-900">
      <h2 className="text-lg font-semibold">Late bank funds</h2><p className="text-sm">Record funds verified in your own bank account. This will not reopen the order or move money through Waaiio.</p>
      <ul className="space-y-2 text-sm">{records.map(r => <li key={r.id} className="rounded-md border p-2"><strong>{r.disposition === 'received' ? 'Received' : 'Returned'} {fmt(r.amount_minor,r.currency)}</strong><p>{r.evidence_reference}</p>{r.disposition === 'received' && !!r.remaining_minor && <button type="button" className="text-purple-700 underline dark:text-purple-300" onClick={() => {setReceived(r.id);setAmount((r.remaining_minor!/100).toFixed(2));}}>Record a return ({fmt(r.remaining_minor,r.currency)} remaining)</button>}</li>)}</ul>
      {cursor && <button type="button" disabled={busy} className="text-purple-700 underline" onClick={() => load(cursor)}>Load more</button>}
      <p className="font-semibold text-sm">{receivedId ? 'Record funds returned externally' : 'Record late funds received'}</p>
      {receivedId && <button type="button" className="text-sm underline" onClick={() => setReceived('')}>Record received funds instead</button>}
      <label className="block text-sm">Amount (NGN)<input className={input} inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></label>
      <label className="block text-sm">Bank evidence reference<input className={input} maxLength={128} value={reference} onChange={e => setReference(e.target.value)} /></label>
      {notice && <p role="status" className="text-sm">{notice}</p>}
      <div className="flex gap-2"><button type="button" className="rounded-md bg-purple-600 px-4 py-2 text-white" disabled={busy} onClick={save}>Record verified funds</button><button type="button" className="rounded-md border px-4 py-2" onClick={onClose}>Close</button></div>
    </section>
  </div>;
}
