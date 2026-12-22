import { useRef, useState } from 'react';
import { useAdminSession } from '@/components/AdminLayout';
import { adminApiGet, getAdminApiBase } from '@/lib/adminApi';
import { ADMIN_BUILD_IDENTITY } from '@/lib/buildIdentity';

function stagingAdminBuild(): boolean {
  try {
    return ADMIN_BUILD_IDENTITY.verified && ADMIN_BUILD_IDENTITY.logicalEnvironment === 'staging'
      && ADMIN_BUILD_IDENTITY.apiOrigin === 'https://staging.waaiio.com'
      && getAdminApiBase().replace(/\/$/, '') === 'https://staging.waaiio.com';
  } catch { return false; }
}
type Result = { status?: string; reference?: string; testMode?: boolean; amountMinor?: number; currency?: string; providerStatus?: string; gatewayFeeMinor?: number; merchantMinor?: number; waaiioMinor?: number; subaccountMatches?: boolean };
export function ByoProviderQaPanel() {
  const session=useAdminSession();
  const running=useRef(false);
  const [pending,setPending]=useState(false);
  const [result,setResult]=useState<Result|null>(null);
  if (!stagingAdminBuild() || session?.role!=='admin') return null;
  async function check() {
    if (running.current) return;
    running.current=true; setPending(true); setResult(null);
    try {
      const response=await adminApiGet('/api/admin/qa-byo-provider');
      const value=await response.json();
      if (!response.ok) { setResult({status:'unavailable'}); return; }
      setResult({status:value?.status, reference:typeof value?.reference==='string'?value.reference:undefined,testMode:value?.testMode===true,
        amountMinor:value?.amountMinor,currency:value?.currency,providerStatus:value?.providerStatus,gatewayFeeMinor:value?.gatewayFeeMinor,merchantMinor:value?.merchantMinor,waaiioMinor:value?.waaiioMinor,subaccountMatches:value?.subaccountMatches});
    } catch { setResult({status:'unavailable'}); }
    finally { running.current=false; setPending(false); }
  }
  const fmt=(value: unknown)=>typeof value==='number' && Number.isSafeInteger(value) && value>=0?`₦${(value/100).toFixed(2)}`:'Unavailable';
  return <section className="mb-6 rounded-xl border border-gray-200 bg-white p-4">
    <h2 className="text-lg font-semibold text-gray-900">Connected payment sandbox check</h2>
    <p className="text-sm text-gray-600">Read-only provider verification for the approved staging invoice. No real funds move.</p>
    <button type="button" disabled={pending} onClick={check} className="mt-3 rounded-lg bg-purple-700 px-4 py-2 text-white disabled:opacity-50">{pending?'Checking…':'Check provider allocation'}</button>
    {result&&<div role="status" className="mt-3 space-y-1 text-sm">
      <p className="font-semibold">{result.status==='confirmed'?'Sandbox allocation confirmed':result.status==='mismatch'?'Provider evidence does not match':'Provider split evidence unavailable'}</p>
      {result.testMode&&<><p>Reference: {result.reference || 'Unavailable'}</p><p>Provider status: {result.providerStatus==='success'?'Success':'Unavailable'}</p><p>Gross: {result.currency==='NGN'?fmt(result.amountMinor):'Unavailable'}</p><p>Provider fee: {fmt(result.gatewayFeeMinor)}</p><p>Merchant allocation: {fmt(result.merchantMinor)}</p><p>Waaiio allocation: {fmt(result.waaiioMinor)}</p><p>Destination match: {result.subaccountMatches===true?'Yes':result.subaccountMatches===false?'No':'Unavailable'}</p></>}
    </div>}
  </section>;
}
