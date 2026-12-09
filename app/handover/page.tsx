'use client';

/**
 * Rider dispatch step 1 (F97, F98, S-W76, S-W79, S-W79b): the hand-over page for owners and team members with the
 * hand-over right. Outside the dashboard layout, so a member sees only shop names, order refs, rider names,
 * item counts and ready times; never customer details, prices or codes. Middleware and the two-step gate
 * protect /handover like /dashboard. While rider dispatch is off it sends the user to /dashboard.
 */
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { RIDER_COPY as C, shopTime } from '@/lib/rider-dispatch/copy';
import { HandoverBox } from '@/components/dashboard/delivery/HandoverBox';

interface Shop { id: string; name: string; role: string }
interface Job {
  jobId: string; ref: string; riderStaffId: string; riderName: string; itemCount: number;
  readyAt: string | null; version: number; pickupLocked: boolean; triesLeft: number;
}

export default function HandoverPage() {
  const router = useRouter();
  const [shops, setShops] = useState<Shop[] | null>(null);
  const [shopId, setShopId] = useState('');
  const [jobs, setJobs] = useState<Job[]>([]);
  const [allowed, setAllowed] = useState(true);
  const [error, setError] = useState('');
  const [wrongEmail, setWrongEmail] = useState<{ shop: string; email: string }[]>([]);
  const [noRight, setNoRight] = useState<{ shop: string }[]>([]);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/handover');
        const d = await res.json().catch(() => ({}));
        if (!res.ok) { setError(C.failed); setShops([]); return; }
        if (!d.enabled) { router.replace('/dashboard'); return; }
        const list: Shop[] = d.shops || [];
        setShops(list);
        setWrongEmail(Array.isArray(d.wrongEmail) ? d.wrongEmail : []);
        setNoRight(Array.isArray(d.noRight) ? d.noRight : []);
        if (list.length === 1) setShopId(list[0].id);
      } catch {
        setError(C.failed);
        setShops([]);
      }
    })();
  }, [router]);

  const loadJobs = useCallback(async () => {
    if (!shopId) return;
    setError('');
    try {
      const res = await fetch(`/api/handover?businessId=${encodeURIComponent(shopId)}`);
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setError(C.failed); return; }
      setAllowed(d.allowed !== false);
      setJobs(d.jobs || []);
    } catch {
      setError(C.failed);
    }
  }, [shopId]);

  useEffect(() => { setJobs([]); loadJobs(); }, [loadJobs]);

  const shop = shops?.find(s => s.id === shopId);

  return (
    <main className="mx-auto max-w-xl space-y-4 p-4">
      <h1 className="text-xl font-semibold text-gray-900">{C.handoverTitle}</h1>
      {shops && shops.length > 1 && (
        <label className="flex flex-col text-sm text-gray-700">
          {C.chooseShop}
          <select value={shopId} onChange={e => setShopId(e.target.value)} className="mt-1 rounded-lg border border-gray-200 px-3 py-2">
            <option value="">—</option>
            {shops.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
      )}
      {wrongEmail.map(w => <p key={w.shop + w.email} className="text-sm text-amber-700">{C.wrongEmail(w.shop, w.email)}</p>)}
      {noRight.map(n => <p key={n.shop} className="text-sm text-gray-700">{C.noRight(n.shop)}</p>)}
      {shops && shops.length === 0 && wrongEmail.length === 0 && noRight.length === 0 && !error && <p className="text-sm text-gray-600">{C.noJobs}</p>}
      {shop && !allowed && <p className="text-sm text-gray-700">{C.noRight(shop.name)}</p>}
      {shop && allowed && jobs.length === 0 && !error && <p className="text-sm text-gray-600">{C.noJobs}</p>}
      {shop && allowed && jobs.map(j => (
        <section key={`${j.jobId}:${j.version}`} className="rounded-xl border border-gray-200 bg-white p-4">
          <p className="text-sm font-medium text-gray-900">
            {j.ref} · {C.items(j.itemCount)}
            {j.readyAt ? ` · ${C.readyAt(shopTime(j.readyAt))}` : ''}
          </p>
          <div className="mt-2">
            <HandoverBox
              businessId={shop.id}
              isOwner={shop.role === 'owner'}
              job={{ jobId: j.jobId, referenceCode: j.ref, riderStaffId: j.riderStaffId, riderName: j.riderName,
                version: j.version, pickupLocked: j.pickupLocked, triesLeft: j.triesLeft }}
              onDone={loadJobs}
            />
          </div>
        </section>
      ))}
      {error && <p role="status" className="text-sm text-red-600">{error}</p>}
    </main>
  );
}
