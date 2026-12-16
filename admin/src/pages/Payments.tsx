import { loadTaxRefundLines, refundLineSelection, zeroValueReturnSelection, type RefundLineChoice } from '../../../lib/tax/refund-ui';
import { useSearchOpen, useSeeAllText } from '@/hooks/useSearchOpen';
import { ListSearchInput, matchesText } from '@/components/ListSearchInput';
import { SearchMissNotice } from '@/components/SearchMissNotice';
import { API_ROW_CAP, ofLoadedRows } from '@/lib/loadedRows';
import { useEffect, useRef, useState } from 'react';
import { supabase, adminDb } from '@/lib/supabase';
import { logAudit } from '@/lib/auditLog';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { useAdminSession } from '@/components/AdminLayout';
import { isFullAdmin } from '@/lib/adminAuth';
import { downloadCSV } from '@/lib/csv';
import { Pagination } from '@/components/Pagination';
import { SortableTh } from '@/components/SortableTh';
import { sortTime, useTableSort } from '@/lib/tableSort';
import { StatusBadge } from '@/components/StatusBadge';
import { DetailRow } from '@/components/DetailModal';
import { SidePanel } from '@/components/SidePanel';
import { plainStatus } from '@/lib/plainStatus';
import { fmtDate, fmtDateTime, fmtCurrency } from '@/lib/formatters';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { RefundApprovalQueue, RefundApprovalNote } from '@/components/RefundApprovalQueue';
import { PaymentPanelDetails, type PaymentPanel } from '@/components/PaymentPanelDetails';
import { refundOutcome } from '@/lib/payoutWords';

// Categories handled by the Giving page — excluded here
const GIVING_CATEGORIES = ['church', 'mosque', 'ngo', 'crowdfunding_org'];
/** Money compared in whole pence or cents: 20.15 - 5.10 is 15.049999999999999 in floats, not 15.05. */
const cents = (n: number) => Math.round(n * 100);
/** What the shop may still refund: the payment less its Waaiio Delivery part (Waaiio refunds that, M609) and what is
 *  already refunded, in whole cents. */
const refundableLeft = (p: { amount: number; refund_amount: number; waaiio_delivery_amount?: number | null }) =>
  (cents(Number(p.amount)) - cents(Number(p.waaiio_delivery_amount || 0)) - cents(Number(p.refund_amount || 0))) / 100;

interface PaymentRecord {
  id: string;
  business_id: string;
  business_name?: string;
  amount: number;
  refund_amount: number;
  /** M609: the Waaiio Delivery part (null for any other payment). */
  waaiio_delivery_amount?: number | null;
  currency: string | null;
  gateway: string | null;
  gateway_ref: string | null;
  gateway_reference?: string | null;
  status: string;
  payment_method: string | null;
  booking_id: string | null;
  order_id: string | null;
  customer_id: string | null;
  customer_email?: string | null;
  customer_name?: string | null;
  metadata: Record<string, unknown> | null;
  tax_allocation?: unknown;
  failure_reason: string | null;
  refunded_at: string | null;
  created_at: string;
  updated_at: string | null;
}

// A customer's refund request still open: waiting for a decision, or held by an admin's refund.
const isOpenRequest = (r: { status: string }) => r.status === 'pending' || r.status === 'processing';

export default function Payments() {
  const adminSession = useAdminSession();
  const canMutate = isFullAdmin(adminSession);
  // F28: support, finance and operations read Payments through the read-only
  // /api/admin/payments route (the browser's table reads are admin-only). The
  // refund queues are for admins and finance only (finance views).
  const staffView = !canMutate;
  const seesQueues = canMutate || adminSession?.role === 'finance';
  // Owner 2026-12-06 ("Yes, hide only donations"): for support and operations
  // the server already leaves donations out, so a church's (mosque's, NGO's)
  // normal payments show. Admin and finance pages are unchanged.
  const showsGivingShops = adminSession?.role === 'support' || adminSession?.role === 'operations';
  const [customer, setCustomer] = useState<{ id: string; status: 'loading' | 'ready' | 'error'; name?: string | null; email?: string | null; phone?: string | null; panel?: PaymentPanel | null } | null>(null);
  const [payments, setPayments] = useState<PaymentRecord[]>([]);
  const [refundRequests, setRefundRequests] = useState<Array<{ id: string; payment_id: string; business_id: string; customer_name: string; customer_phone: string; amount: number; currency?: string; reason: string; status: string; created_at: string }>>([]);
  const [loading, setLoading] = useState(true);
  // After the first load, a refresh hides the page instead of unmounting it, so the
  // refund approval queue keeps its step-up, decline reason and notes (refund fix PR 5c).
  const [loadedOnce, setLoadedOnce] = useState(false);
  // F11: the payments read reached the API's row cap, so the cards cover loaded rows only.
  const [rowsCapped, setRowsCapped] = useState(false);
  // Bumped after each successful read: the approval queue re-reads with the page.
  const [queueRefresh, setQueueRefresh] = useState(0);
  const [readError, setReadError] = useState('');
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  useSeeAllText('payments', text => { setSearch(text); setPage(1); });
  const [statusFilter, setStatusFilter] = useState('all');
  const [gatewayFilter, setGatewayFilter] = useState('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [selected, setSelected] = useState<PaymentRecord | null>(null);
  const [searchMiss, setSearchMiss] = useState(false);
  const [refundAmount, setRefundAmount] = useState('');
  const [requestToApprove,setRequestToApprove]=useState<{id:string;amount:number}|null>(null);
  // Reject needs a reason (Owner 2026-12-06): kept in admin_notes and the audit, never sent to the customer.
  const [rejectReasons, setRejectReasons] = useState<Record<string, string>>({});
  const [refundReason, setRefundReason] = useState('');
  const [refundLoading, setRefundLoading] = useState(false);
  const [refundError, setRefundError] = useState('');
  const [refundSuccess, setRefundSuccess] = useState('');
  const [refundStateNote, setRefundStateNote] = useState('');
  const [actionError, setActionError] = useState('');
  const perPage = 20;

  const [taxLines,setTaxLines]=useState<RefundLineChoice[]|null>(null);
  const [taxLoading,setTaxLoading]=useState(false);
  const [taxReadError,setTaxReadError]=useState('');
  const [partialTax,setPartialTax]=useState(false);
  const [zeroReturn,setZeroReturn]=useState(false);
  const [lineAmounts,setLineAmounts]=useState<Record<string,string>>({});
  const taxRequestRef=useRef<{key:string;id:string}|null>(null);
  useEffect(()=>{
    let active=true;setTaxLines(null);setTaxReadError('');setPartialTax(false);setZeroReturn(false);setLineAmounts({});taxRequestRef.current=null;
    if(!canMutate||!selected?.tax_allocation){setTaxLoading(false);return;}
    setTaxLoading(true);
    loadTaxRefundLines(adminDb as unknown as Parameters<typeof loadTaxRefundLines>[0],selected.id,selected.business_id).then(lines=>{if(active)setTaxLines(lines);})
      .catch(()=>{if(active)setTaxReadError('Refund item details unavailable. Close and retry.');})
      .finally(()=>{if(active)setTaxLoading(false);});
    return()=>{active=false;};
  },[selected?.id,selected?.refund_amount,selected?.tax_allocation]);

  // The open payment's customer, from the read-only route for every role (replaces the
  // old Customer ID/Email/Name rows, which read columns payments does not have).
  useEffect(() => {
    if (!selected) { setCustomer(null); return; }
    const id = selected.id;
    let active = true;
    setCustomer({ id, status: 'loading' });
    void (async () => {
      try {
        const res = await adminApiGet(`/api/admin/payments?id=${encodeURIComponent(id)}`);
        const body = await res.json().catch(() => null);
        if (!res.ok || !body?.data) throw new Error('customer');
        // 5b: the same reply carries the payment panel ("what was paid to who").
        if (active) setCustomer({ id, status: 'ready', ...(body.data.customer || {}), panel: body.data.panel ?? null });
      } catch { if (active) setCustomer({ id, status: 'error' }); }
    })();
    return () => { active = false; };
    // Reloaded when the open payment changes after a refund (refund amount or status), so the
    // panel's refund and fee lines never show the figures from before.
  }, [selected?.id, selected?.refund_amount, selected?.status]);

  const stepUp = useStepUp();
  const stepUpCallbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);

  const loadingRef = useRef(false);
  const readableRef = useRef(false);
  const authorizationEpochRef = useRef(0);
  const paymentSnapshotRef = useRef<PaymentRecord[]>([]);
  const requestSnapshotRef = useRef<typeof refundRequests>([]);
  const pendingActionRef = useRef<{ paymentId: string; requestId?: string; signature: string } | null>(null);

  function contextSignature(paymentId: string, requestId: string | undefined, paymentRows = paymentSnapshotRef.current, requestRows = requestSnapshotRef.current) {
    const payment = paymentRows.find(row => row.id === paymentId);
    const request = requestId ? requestRows.find(row => row.id === requestId) : undefined;
    return JSON.stringify([
      payment ? [payment.id, payment.business_id, payment.currency || 'UNKNOWN', payment.status, Number(payment.amount), Number(payment.refund_amount || 0)] : null,
      requestId ? (request ? [request.id, request.payment_id, request.business_id, request.status, Number(request.amount), request.reason] : null) : null,
    ]);
  }

  function captureAuthorization(paymentId: string, requestId?: string) {
    const epoch = ++authorizationEpochRef.current;
    pendingActionRef.current = { paymentId, requestId, signature: contextSignature(paymentId, requestId) };
    setActionError('');
    return epoch;
  }

  function assertAuthorization(epoch: number) {
    if (!readableRef.current || loadingRef.current) throw new Error('Payment data is refreshing or unavailable. Retry the refund after reads complete.');
    if (epoch !== authorizationEpochRef.current) throw new Error('Refund details changed or a read failed. Restart the refund authorization.');
  }

  async function loadData() {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    readableRef.current = false;

    if (staffView) {
      try {
        const res = await adminApiGet('/api/admin/payments');
        const body = await res.json().catch(() => null);
        if (!res.ok || !Array.isArray(body?.data)) throw new Error('Payments read unavailable');
        const rows = (body.data as Array<PaymentRecord & { ref?: string; business_category?: string | null }>)
          .filter(p => showsGivingShops || !GIVING_CATEGORIES.includes(p.business_category || ''))
          .map(p => ({ ...p, gateway_ref: p.ref || p.gateway_ref || null, metadata: null }));
        setRowsCapped(body.truncated === true);
        setPayments(rows);
        setRefundRequests(Array.isArray(body.refundRequests) ? body.refundRequests : []);
        setSelected(previous => previous ? rows.find(payment => payment.id === previous.id) || null : null);
        setReadError('');
        setQueueRefresh(n => n + 1);
      } catch {
        setPayments([]); setRefundRequests([]); setSelected(null);
        setReadError('Payment data unavailable. Please retry.');
      } finally {
        setLoading(false); setLoadedOnce(true); loadingRef.current = false;
      }
      return;
    }

    try {
      const { data: paymentData, error: paymentsError } = await adminDb
        .from('payments')
        .select('*')
        .order('created_at', { ascending: false });

      if (paymentsError || !Array.isArray(paymentData)) throw new Error('Payments read unavailable');
      setRowsCapped(paymentData.length >= API_ROW_CAP);

      // Resolve business IDs: directly from payment, via booking, or via order
      const bookingIds = [...new Set((paymentData || []).map(p => p.booking_id).filter(Boolean))];
      const { data: bookings, error: bookingsError } = bookingIds.length > 0
        ? await adminDb.from('bookings').select('id, business_id, reference_code').in('id', bookingIds)
        : { data: [], error: null };
      if (bookingsError || !Array.isArray(bookings)) throw new Error('Bookings read unavailable');
      const bookingMap = new Map((bookings || []).map(b => [b.id, b]));

      const orderIds = [...new Set((paymentData || []).map(p => p.order_id).filter(Boolean))];
      const { data: orders, error: ordersError } = orderIds.length > 0
        ? await adminDb.from('orders').select('id, business_id, reference_code').in('id', orderIds)
        : { data: [], error: null };
      if (ordersError || !Array.isArray(orders)) throw new Error('Orders read unavailable');
      const orderMap = new Map((orders || []).map(o => [o.id, o]));

      // Collect all business IDs (from payments + bookings + orders)
      const allBizIds = new Set<string>();
      for (const p of paymentData || []) {
        if (p.business_id) allBizIds.add(p.business_id);
        else if (p.booking_id) {
          const bk = bookingMap.get(p.booking_id);
          if (bk?.business_id) allBizIds.add(bk.business_id);
        } else if (p.order_id) {
          const ord = orderMap.get(p.order_id);
          if (ord?.business_id) allBizIds.add(ord.business_id);
        }
      }

      const { data: businesses, error: businessesError } = allBizIds.size > 0
        ? await adminDb.from('businesses').select('id, name, category').in('id', [...allBizIds])
        : { data: [], error: null };

      if (businessesError || !Array.isArray(businesses)) throw new Error('Businesses read unavailable');
      const givingBizIds = new Set(
        (businesses || []).filter(b => GIVING_CATEGORIES.includes(b.category)).map(b => b.id)
      );
      const bizMap = new Map((businesses || []).map(b => [b.id, b.name]));

      // Enrich payments with business name + booking reference
      const resolvedPayments: PaymentRecord[] = (paymentData || [])
        .map(p => {
          const booking = p.booking_id ? bookingMap.get(p.booking_id) : null;
          const order = p.order_id ? orderMap.get(p.order_id) : null;
          const resolvedBizId = p.business_id || booking?.business_id || order?.business_id || null;
          return {
            ...p,
            business_id: resolvedBizId,
            business_name: resolvedBizId ? bizMap.get(resolvedBizId) || 'Unknown' : 'Unknown',
            gateway_ref: booking?.reference_code || order?.reference_code || p.gateway_reference?.slice(-12) || p.id.slice(0, 8),
          };
        });
      const enriched = resolvedPayments.filter(p => !givingBizIds.has(p.business_id));

      // Load refund requests and resolve currency from payments
      const { data: reqData, error: requestsError } = await adminDb.from('refund_requests').select('*').order('created_at', { ascending: false });
      if (requestsError || !Array.isArray(reqData)) throw new Error('Refund requests read unavailable');
      // Canonical payment currency must survive Giving-category display filtering.
      const paymentCurrencyMap = new Map(paymentData.map(p => [p.id, p.currency || 'UNKNOWN']));
      const enrichedRequests = (reqData || []).map(r => ({
        ...r,
        currency: paymentCurrencyMap.get(r.payment_id) || 'UNKNOWN',
      }));
      const pending = pendingActionRef.current;
      if (pending && pending.signature !== contextSignature(pending.paymentId, pending.requestId, resolvedPayments, enrichedRequests)) {
        authorizationEpochRef.current += 1;
        pendingActionRef.current = null;
        setActionError('Refund details changed. Restart the refund authorization.');
      }
      paymentSnapshotRef.current = resolvedPayments;
      requestSnapshotRef.current = enrichedRequests;
      setPayments(enriched);
      setRefundRequests(enrichedRequests);
      setSelected(previous => previous ? enriched.find(payment => payment.id === previous.id) || null : null);
      setReadError('');
      readableRef.current = true;
      setQueueRefresh(n => n + 1);
    } catch {
      authorizationEpochRef.current += 1;
      pendingActionRef.current = null;
      paymentSnapshotRef.current = [];
      requestSnapshotRef.current = [];
      setPayments([]);
      setRefundRequests([]);
      setSelected(null);
      stepUpCallbackRef.current = null;
      stepUp.reset();
      setReadError('Payment data unavailable. Previous results are stale; refund actions are disabled until a successful retry.');
    } finally {
      setLoading(false);
      setLoadedOnce(true);
      loadingRef.current = false;
    }
  }

  useEffect(() => {
    loadData();
    const interval = setInterval(loadData, 30_000);
    return () => clearInterval(interval);
  }, []);

  // Apply filters
  const filtered = payments.filter(p => {
    if (!matchesText(search, [p.gateway_ref, p.gateway_reference, p.business_name])) return false;
    if (statusFilter !== 'all' && p.status !== statusFilter) return false;
    if (gatewayFilter !== 'all' && p.gateway !== gatewayFilter) return false;
    if (dateFrom && p.created_at < dateFrom) return false;
    if (dateTo) {
      // Include the entire "dateTo" day by comparing against start of next day
      const nextDay = new Date(dateTo + 'T00:00:00Z');
      nextDay.setUTCDate(nextDay.getUTCDate() + 1);
      const nextDayISO = nextDay.toISOString();
      if (p.created_at >= nextDayISO) return false;
    }
    return true;
  });

  const { sorted, sortProps } = useTableSort(filtered, {
    ref: p => p.gateway_ref || p.id.slice(0, 8),
    business: p => p.business_name,
    amount: p => p.amount,
    gateway: p => p.gateway,
    status: p => p.status,
    method: p => p.payment_method,
    date: p => sortTime(p.created_at),
  }, { onSortChange: () => setPage(1) });
  const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
  const pageItems = sorted.slice((page - 1) * perPage, page * perPage);

  // Summary stats — per currency. The headline counts successful payments only;
  // failed and pending attempts never collected money (#1108).
  const totalByCurrency: Record<string, number> = {};
  const refundByCurrency: Record<string, number> = {};
  for (const p of filtered) {
    const cur = p.currency || 'UNKNOWN';
    if (p.status === 'success') totalByCurrency[cur] = (totalByCurrency[cur] || 0) + Number(p.amount || 0);
    if (Number(p.refund_amount || 0) > 0) {
      refundByCurrency[cur] = (refundByCurrency[cur] || 0) + Number(p.refund_amount || 0);
    }
  }
  const totalDisplay = Object.entries(totalByCurrency).filter(([, a]) => a > 0).map(([c, a]) => fmtCurrency(a, c)).join(' · ') || '—';
  const refundDisplay = Object.entries(refundByCurrency).filter(([, a]) => a > 0).map(([c, a]) => fmtCurrency(a, c)).join(' · ') || '—';
  const successCount = filtered.filter(p => p.status === 'success').length;
  const failedCount = filtered.filter(p => p.status === 'failed').length;
  const refundedCount = filtered.filter(p => Number(p.refund_amount || 0) > 0).length;

  async function handleAdminRefund() {
    if (!selected || !readableRef.current || loadingRef.current) return;
    if(taxLoading||taxReadError)return;
    let amt = parseFloat(refundAmount);
    let taxSelection:ReturnType<typeof refundLineSelection>['taxSelection']|undefined; let taxRequestId:string|undefined;
    if(selected.tax_allocation){
      if(!taxLines){setRefundError('Refund item details unavailable');return;}
      if(partialTax||zeroReturn){
        try {const choice=zeroReturn?zeroValueReturnSelection(taxLines,lineAmounts):refundLineSelection(taxLines,lineAmounts);amt=choice.amount;taxSelection=choice.taxSelection;}
        catch(error){setRefundError(error instanceof Error?error.message:'Select refund items');return;}
        const key=JSON.stringify([selected.id,taxSelection,amt,refundReason.trim()]);
        if(taxRequestRef.current?.key!==key)taxRequestRef.current={key,id:crypto.randomUUID()};
        taxRequestId=taxRequestRef.current.id;
      }else amt=refundableLeft(selected);
    }
    const remaining = refundableLeft(selected);
    if (isNaN(amt) || amt < 0 || (amt === 0 && !zeroReturn)) { setRefundError('Enter a valid amount'); return; }
    if (cents(amt) > cents(remaining)) { setRefundError(`Maximum refundable: ${fmtCurrency(remaining, selected.currency || 'UNKNOWN')}`); return; }

    if(requestToApprove&&cents(amt)!==cents(Number(requestToApprove.amount))){setRefundError('Choose item amounts that match the refund request before approving it.');return;}
    setRefundLoading(true);
    setRefundError('');
    setRefundSuccess('');
    setRefundStateNote('');

    try {
      const paymentId = selected.id;
      const businessId = selected.business_id;
      const reason = refundReason.trim();

      const authorizationEpoch = captureAuthorization(paymentId,requestToApprove?.id);
      // The customer's request this refund approves, fixed when the step-up is prepared.
      const approvingRequestId = requestToApprove?.id;
      const onAuthorized = async (stepUpId: string) => {
        assertAuthorization(authorizationEpoch);
        const apiUrl = import.meta.env.VITE_API_URL || '';
        const { data: sessionData } = await supabase.auth.getSession();
        const token = sessionData?.session?.access_token;
        if (!token) { setRefundError('Not authenticated'); return; }

        assertAuthorization(authorizationEpoch);
        pendingActionRef.current = null; // This epoch is dispatching; its own committed changes are no longer pending MFA.
        const res = await fetch(`${apiUrl}/api/admin/payments/refund`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            paymentId,
            businessId,
            amount: amt,
            reason: reason || undefined,
            stepUpId,
            ...(taxSelection?{taxSelection,requestId:taxRequestId}:{}),
            ...(approvingRequestId?{refundRequestId:approvingRequestId}:{}),
          }),
        });

        const data = await res.json();

        // Only a finished refund is a success. Waiting for approval (N22) or not
        // finished at the provider (W4, W5, N1) is a note and no audit entry is
        // written: a request held for approval goes back to pending; one the provider
        // has not finished stays "Refund in progress" until the refund settles (M591).
        const outcome = refundOutcome(res.ok, data);
        if (outcome.kind === 'note') {
          setRefundStateNote(outcome.text);
          loadData();
          return;
        }
        if (outcome.kind === 'error') {
          setRefundError(outcome.text);
          return;
        }

        // The server marks the customer's request approved after the refund succeeds (and audits it).
        if(approvingRequestId){
          setRequestToApprove(null);
          if(data.refundRequest!=='approved')setActionError('Refund processed; the refund request was not marked approved. Reload to check it.');
        }

        await logAudit({
          action: 'refund_payment',
          entity_type: 'payment',
          entity_id: paymentId,
          details: { amount: amt, reason, refundId: data.refundId, isDirectSplit: data.isDirectSplit },
        });

        setRefundSuccess(data.zeroValueReturn ? 'Item return recorded — no money refunded' : data.isDirectSplit
          ? 'Refund recorded (direct split — please return funds manually)'
          : 'Refund processed successfully');
        setRefundAmount('');
        setRefundReason('');
        loadData();
      };

      stepUpCallbackRef.current = onAuthorized;
      await stepUp.execute({
        actionType: 'refund',
        targetId: paymentId,
        params: { businessId, amount: amt, reason: reason || null, ...(taxSelection?{taxSelection,requestId:taxRequestId}:{}), ...(approvingRequestId?{refundRequestId:approvingRequestId}:{}) },
        description: `Refund ${fmtCurrency(amt, selected.currency || 'UNKNOWN')} for payment ${paymentId.slice(0, 8)}...`,
        onAuthorized,
      });
    } catch {
      setRefundError('Network error — please try again');
      stepUp.reset();
    } finally {
      setRefundLoading(false);
    }
  }

  // Quick search (F10): open the picked payment once the list is loaded.
  useSearchOpen('payments', loadedOnce, open => {
    const found = payments.find(p => p.id === open.id);
    setSearchMiss(!found);
    if (found) { setRequestToApprove(null); setSelected(found); }
  });

  if (loading && !loadedOnce) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
        {stepUp.state.phase === 'error' && <p role="alert" className="ml-3 text-red-800">{stepUp.state.error}</p>}
      </div>
    );
  }

  if (readError) {
    return (
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Payments</h1>
        <p role="alert" className="mt-4 rounded-lg bg-red-50 p-4 text-red-800">{readError}</p>
        <button type="button" onClick={loadData} className="mt-3 rounded-lg border px-3 py-2">Retry payment data</button>
        <button type="button" disabled className="ml-2 rounded-lg border px-3 py-2 opacity-50">Export CSV</button>
      </div>
    );
  }

  return (
    <>
    {loading && (
      <div className="flex min-h-[50vh] items-center justify-center" data-testid="payments-refreshing">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
        {stepUp.state.phase === 'error' && <p role="alert" className="ml-3 text-red-800">{stepUp.state.error}</p>}
      </div>
    )}
    <div hidden={loading}>
      {searchMiss && <SearchMissNotice what="payment" onClose={() => setSearchMiss(false)} />}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Payments <span className="ml-2 text-xs text-gray-400">Auto-refreshing</span></h1>
          <p className="mt-1 text-sm text-gray-500">View and inspect all payment transactions</p>
        </div>
        <button
          onClick={() => downloadCSV(
            filtered.map(p => ({
              ref: p.gateway_ref || p.id.slice(0, 8),
              business: p.business_name,
              amount: p.amount,
              currency: p.currency || 'UNKNOWN',
              gateway: p.gateway || '',
              status: p.status,
              method: p.payment_method || '',
              refund_amount: p.refund_amount || 0,
              date: p.created_at,
            })),
            `payments-${new Date().toISOString().slice(0, 10)}.csv`,
          )}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 transition hover:bg-gray-50"
        >
          Export CSV
        </button>
      </div>

      {(actionError || stepUp.state.phase === 'error') && (
        <p role="alert" className="mt-4 rounded-lg bg-red-50 p-4 text-red-800">{stepUp.state.phase === 'error' ? stepUp.state.error : actionError}</p>
      )}

      {/* N29 / N13: shop refunds waiting for Waaiio's approval (not customer requests) */}
      {seesQueues && <RefundApprovalQueue canDecide={canMutate} refreshSignal={queueRefresh} fromRoute={staffView} />}

      {/* Pending Refund Requests */}
      {seesQueues && refundRequests.filter(isOpenRequest).length > 0 && (
        <div className="mt-4 rounded-xl border border-orange-200 bg-orange-50 p-4">
          <h3 className="text-sm font-semibold text-orange-800">
            Pending Refund Requests ({refundRequests.filter(isOpenRequest).length})
          </h3>
          <div className="mt-3 space-y-2">
            {/* Pending requests (the ones that need a decision) come first, so those in progress never push them out of the five shown. */}
            {[...refundRequests.filter(r => r.status === 'pending'), ...refundRequests.filter(r => r.status === 'processing')].slice(0, 5).map(req => (
              <div key={req.id} className="flex items-center justify-between rounded-lg bg-white px-3 py-2 text-sm">
                <div>
                  {/* Finance never receives the customer's phone (B5, Owner Q1). */}
                  <span className="font-medium text-gray-900">{req.customer_name || req.customer_phone || 'Customer'}</span>
                  <span className="ml-2 text-gray-500">{fmtCurrency(req.amount, req.currency || 'UNKNOWN')}</span>
                  {req.reason && <span className="ml-2 text-xs text-gray-400">— {req.reason}</span>}
                </div>
                {/* An admin's refund holds this request (Owner 2026-12-07, D2): no actions until it finishes. */}
                {req.status === 'processing' && <span className="text-xs font-medium text-orange-700">Refund in progress</span>}
                {canMutate && req.status === 'pending' && <div className="flex gap-2">
                  <button
                    onClick={async () => {
                      if (!canMutate || !readableRef.current || loadingRef.current || !confirm(`Approve and process refund of ${fmtCurrency(req.amount, req.currency || 'UNKNOWN')} to ${req.customer_name || req.customer_phone}?`)) return;
                      try {
                        const originalPayment=paymentSnapshotRef.current.find(payment=>payment.id===req.payment_id);
                        if(originalPayment?.tax_allocation && cents(Number(req.amount))!==cents(Number(originalPayment.amount)-Number(originalPayment.refund_amount||0))){
                          setRequestToApprove({id:req.id,amount:Number(req.amount)});setSelected(originalPayment);setRefundReason(req.reason||'Approved refund request');
                          setActionError('This request needs item selection. Open the payment refund form and choose the item amounts before authorizing.');
                          return;
                        }
                        const reqId = req.id;
                        const paymentId = req.payment_id;
                        const businessId = req.business_id;
                        const amount = req.amount;
                        const reason = req.reason || 'Approved refund request';

                        const authorizationEpoch = captureAuthorization(paymentId, reqId);
                        const onAuthorized = async (stepUpId: string) => {
                          assertAuthorization(authorizationEpoch);
                          const apiUrl = import.meta.env.VITE_API_URL || '';
                          const { data: session } = await supabase.auth.getSession();
                          const token = session?.session?.access_token;
                          assertAuthorization(authorizationEpoch);
                          pendingActionRef.current = null; // Retire only the context matched by the assertion, without yielding.
                          const res = await fetch(`${apiUrl}/api/admin/payments/refund`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                            body: JSON.stringify({ paymentId, businessId, amount, reason, stepUpId, refundRequestId: reqId }),
                          });
                          const data = await res.json();
                          // Only a finished refund approves the request now. N22 returns it to pending; W4, W5 and
                          // N1 keep it "Refund in progress" until the refund settles (M591); no audit either way.
                          const outcome = refundOutcome(res.ok, data);
                          // Another approval holds the request (409 refund_request_processing): reload so it shows as "Refund in progress".
                          if (outcome.kind !== 'success') { alert(outcome.text); if (outcome.kind === 'note' || data?.code === 'refund_request_processing') await loadData(); return; }
                          // The server marked the request approved after the refund and audited it.
                          if (data.refundRequest !== 'approved') alert('Refund processed; the refund request was not marked approved. Reload to check it.');
                          await loadData();
                        };

                        stepUpCallbackRef.current = onAuthorized;
                        await stepUp.execute({
                          actionType: 'refund',
                          targetId: paymentId,
                          params: { businessId, amount, reason, refundRequestId: reqId },
                          description: `Approve refund request of ${fmtCurrency(amount, req.currency || 'UNKNOWN')} for ${req.customer_name || req.customer_phone}`,
                          onAuthorized,
                        });
                      } catch { alert('Failed to process refund'); }
                    }}
                    className="rounded px-2 py-1 text-xs font-medium text-green-700 bg-green-100 hover:bg-green-200"
                  >
                    Approve & Refund
                  </button>
                  <textarea
                    value={rejectReasons[req.id] ?? ''}
                    onChange={e => setRejectReasons(current => ({ ...current, [req.id]: e.target.value }))}
                    rows={1}
                    maxLength={500}
                    placeholder="Reason for rejection (required)"
                    aria-label="Reason for rejection (required)"
                    className="w-48 rounded border border-gray-300 px-2 py-1 text-xs outline-none focus:border-brand"
                  />
                  <button
                    disabled={!(rejectReasons[req.id] ?? '').trim()}
                    onClick={async () => {
                      const reason = (rejectReasons[req.id] ?? '').trim();
                      if (!reason || !canMutate || !readableRef.current || loadingRef.current || !confirm('Reject this refund request?')) return;
                      // Rejected on the server with a step-up bound to this request and reason, and audited (M588).
                      const reqId = req.id;
                      const onAuthorized = async (stepUpId: string) => {
                        const res = await adminApiFetch(`/api/admin/refund-requests/${encodeURIComponent(reqId)}/decide`, { decision: 'reject', reason, stepUpId });
                        const data = await res.json().catch(() => null);
                        if (!res.ok) alert(data?.error || 'The decision was not saved. Please try again.');
                        await loadData();
                      };
                      try {
                        stepUpCallbackRef.current = onAuthorized;
                        await stepUp.execute({
                          actionType: 'refund_request_decide',
                          targetId: reqId,
                          params: { decision: 'reject', reason },
                          description: `Reject refund request of ${fmtCurrency(req.amount, req.currency || 'UNKNOWN')} for ${req.customer_name || req.customer_phone}`,
                          onAuthorized,
                        });
                      } catch { alert('The decision was not saved. Please try again.'); }
                    }}
                    className="rounded px-2 py-1 text-xs font-medium text-red-700 bg-red-100 hover:bg-red-200 disabled:opacity-50"
                  >
                    Reject
                  </button>
                </div>}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Summary cards */}
      <div className="mt-6 grid gap-4 sm:grid-cols-4">
        <div className="rounded-xl border border-blue-100 bg-blue-50 p-4">
          <p className="text-xs font-medium text-gray-500">{ofLoadedRows('Collected: successful payments only', rowsCapped)}</p>
          <p className="mt-1 text-xl font-bold text-gray-900">{totalDisplay}</p>
        </div>
        <div className="rounded-xl border border-green-100 bg-green-50 p-4">
          <p className="text-xs font-medium text-gray-500">{ofLoadedRows(`Successful (of ${filtered.length})`, rowsCapped)}</p>
          <p className="mt-1 text-xl font-bold text-gray-900">{successCount}</p>
        </div>
        <div className="rounded-xl border border-red-100 bg-red-50 p-4">
          <p className="text-xs font-medium text-gray-500">{ofLoadedRows('Failed', rowsCapped)}</p>
          <p className="mt-1 text-xl font-bold text-gray-900">{failedCount}</p>
        </div>
        <div className="rounded-xl border border-orange-100 bg-orange-50 p-4">
          <p className="text-xs font-medium text-gray-500">{ofLoadedRows(`Refunded (${refundedCount})`, rowsCapped)}</p>
          <p className="mt-1 text-xl font-bold text-gray-900">{refundDisplay}</p>
        </div>
      </div>

      {/* Filters */}
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <ListSearchInput value={search} onChange={text => { setSearch(text); setPage(1); }} placeholder="Search by reference or shop..." />
        <select
          value={statusFilter}
          onChange={e => { setStatusFilter(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
        >
          <option value="all">All Statuses</option>
          <option value="success">Success</option>
          <option value="pending">Pending</option>
          <option value="failed">Failed</option>
          <option value="refunded">Refunded</option>
        </select>

        <select
          value={gatewayFilter}
          onChange={e => { setGatewayFilter(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
        >
          <option value="all">All Gateways</option>
          <option value="paystack">Paystack</option>
          <option value="stripe">Stripe</option>
          <option value="flutterwave">Flutterwave</option>
          <option value="direct">Direct Transfer</option>
          <option value="square">Square</option>
          <option value="paypal">PayPal</option>
        </select>

        <input
          type="date"
          value={dateFrom}
          onChange={e => { setDateFrom(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
        />
        <span className="text-sm text-gray-400">to</span>
        <input
          type="date"
          value={dateTo}
          onChange={e => { setDateTo(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
        />

        {(statusFilter !== 'all' || gatewayFilter !== 'all' || dateFrom || dateTo) && (
          <button
            onClick={() => {
              setStatusFilter('all');
              setGatewayFilter('all');
              setDateFrom('');
              setDateTo('');
              setPage(1);
            }}
            className="text-sm text-brand hover:underline"
          >
            Clear filters
          </button>
        )}
      </div>

      {/* Table */}
      <div className="mt-4 overflow-x-auto rounded-xl border border-gray-200 bg-white">
        {pageItems.length === 0 ? (
          <div className="py-16 text-center text-sm text-gray-500">No payments found</div>
        ) : (
          <table className="w-full text-sm">
            <thead className="border-b border-gray-100 bg-gray-50">
              <tr>
                <SortableTh {...sortProps('ref')} className="px-4 py-3 text-left font-medium text-gray-500">Ref</SortableTh>
                <SortableTh {...sortProps('business')} className="px-4 py-3 text-left font-medium text-gray-500">Business</SortableTh>
                <SortableTh {...sortProps('amount')} className="px-4 py-3 text-right font-medium text-gray-500">Amount</SortableTh>
                <SortableTh {...sortProps('gateway')} className="px-4 py-3 text-left font-medium text-gray-500">Gateway</SortableTh>
                <SortableTh {...sortProps('status')} className="px-4 py-3 text-left font-medium text-gray-500">Status</SortableTh>
                <SortableTh {...sortProps('method')} className="px-4 py-3 text-left font-medium text-gray-500">Method</SortableTh>
                <SortableTh {...sortProps('date')} className="px-4 py-3 text-left font-medium text-gray-500">Date</SortableTh>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {pageItems.map(p => (
                <tr
                  key={p.id}
                  onClick={() => {setRequestToApprove(null);setSelected(p);}}
                  // F13/S8: rows open from the keyboard too; focus comes back here on close.
                  tabIndex={0}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); {setRequestToApprove(null);setSelected(p);} } }}
                  className="cursor-pointer transition hover:bg-gray-50 focus:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                >
                  <td className="px-4 py-3 font-mono text-xs text-gray-600">
                    {p.gateway_ref || p.id.slice(0, 8)}
                  </td>
                  <td className="px-4 py-3 font-medium text-gray-900">{p.business_name}</td>
                  <td className="px-4 py-3 text-right font-medium text-gray-900">
                    {fmtCurrency(p.amount, p.currency || 'UNKNOWN')}
                  </td>
                  <td className="px-4 py-3 text-gray-600 capitalize">{p.gateway || '—'}</td>
                  <td className="px-4 py-3">
                    <StatusBadge status={p.status} label={plainStatus('payment', p.status)} />
                  </td>
                  <td className="px-4 py-3 text-gray-600 capitalize">{p.payment_method || '—'}</td>
                  <td className="px-4 py-3 text-gray-500 whitespace-nowrap">{fmtDate(p.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />

      <StepUpDialog
        open={stepUp.state.phase === 'awaiting-code' || stepUp.state.phase === 'verifying'}
        description={stepUp.state.description} method={stepUp.state.method}
        error={stepUp.state.error}
        loading={stepUp.state.phase === 'verifying'}
        onSubmit={(code) => {
          if (stepUpCallbackRef.current) {
            stepUp.submitCode(code, stepUpCallbackRef.current);
          }
        }}
        onCancel={() => { stepUp.reset(); stepUpCallbackRef.current = null; }}
      />

      {/* Detail Modal */}
      <SidePanel
        open={!!selected}
        onClose={() => { setRequestToApprove(null);setSelected(null); setRefundAmount(''); setRefundReason(''); setRefundError(''); setRefundSuccess(''); setRefundStateNote(''); }}
        title="Payment Details"
      >
        {selected && (
          <div className="space-y-3 text-sm">
            <DetailRow label="Payment ID" value={selected.id} />
            <DetailRow label="Business" value={selected.business_name || 'Unknown'} />
            <DetailRow label="Amount" value={fmtCurrency(selected.amount, selected.currency || 'UNKNOWN')} />
            <DetailRow label="Currency" value={selected.currency?.toUpperCase() || 'UNKNOWN'} />
            <DetailRow label="Gateway" value={selected.gateway} />
            <DetailRow label="Gateway Ref" value={selected.gateway_ref} />
            <DetailRow label="Status" value={selected.status} />
            <DetailRow label="Payment Method" value={selected.payment_method} />

            {selected.gateway === 'direct' && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                Warning: Direct bank transfer — refunds must be processed manually via bank transfer.
              </div>
            )}

            <div className="my-3 border-t border-gray-100" />

            <DetailRow
              label="Booking / Order"
              value={selected.booking_id ? selected.booking_id.slice(0, 8) + '...' : selected.order_id ? selected.order_id.slice(0, 8) + '...' : null}
            />
            {/* The customer from the linked profile, booking or stay (finance: no phone). */}
            {customer?.id === selected.id && customer.status === 'loading' && <p className="text-xs text-gray-400">Loading customer…</p>}
            {customer?.id === selected.id && customer.status === 'error' && <p role="alert" className="text-xs text-red-600">Customer details couldn't load.</p>}
            {customer?.id === selected.id && customer.status === 'ready' && <>
              <DetailRow label="Customer Name" value={customer.name || '—'} />
              <DetailRow label="Customer Email" value={customer.email || '—'} />
              {adminSession?.role !== 'finance' && <DetailRow label="Customer Phone" value={customer.phone || '—'} />}
            </>}

            {customer?.id === selected.id && customer.status === 'ready' && customer.panel && <>
              <div className="my-3 border-t border-gray-100" />
              <PaymentPanelDetails paymentId={selected.id} panel={customer.panel} currency={selected.currency} />
            </>}

            <div className="my-3 border-t border-gray-100" />

            <DetailRow label="Created" value={fmtDateTime(selected.created_at)} />
            <DetailRow label="Refunded At" value={selected.refunded_at ? fmtDateTime(selected.refunded_at) : null} />
            {canMutate && <RefundApprovalNote paymentId={selected.id} />}

            {/* F28: the raw Metadata block is for full admins only. */}
            {canMutate && selected.metadata && Object.keys(selected.metadata).length > 0 && (
              <>
                <div className="my-3 border-t border-gray-100" />
                <div className="rounded-lg bg-gray-50 p-3">
                  <p className="text-xs font-semibold uppercase text-gray-500 mb-2">Metadata</p>
                  <pre className="text-xs text-gray-600 whitespace-pre-wrap break-words">
                    {JSON.stringify(selected.metadata, null, 2)}
                  </pre>
                </div>
              </>
            )}

            {/* Refund Section */}
            {/* Issue Refund: full admins only (hidden for other roles, not only refused by the server). */}
            {canMutate && (selected.status === 'success' || (selected.status === 'refunded' && refundableLeft(selected) > 0)) && (
              <>
                <div className="my-3 border-t border-gray-100" />
                <div className="rounded-lg border border-red-100 bg-red-50 p-4">
                  <p className="text-sm font-semibold text-red-800">Issue Refund</p>
                  {Number(selected.refund_amount || 0) > 0 && (
                    <p className="mt-1 text-xs text-red-600">
                      Already refunded: {fmtCurrency(Number(selected.refund_amount), selected.currency || 'UNKNOWN')} of {fmtCurrency(selected.amount, selected.currency || 'UNKNOWN')}
                    </p>
                  )}
                  <div className="mt-3 space-y-2">
                    {taxLoading&&<p className="text-sm">Loading refundable items…</p>}
                    {taxReadError&&<p role="alert" className="text-sm text-red-700">{taxReadError}</p>}
                    {taxLines&&<fieldset className="space-y-2">
                      <legend className="text-sm font-medium">Refund selection</legend>
                      <label className="block text-sm"><input type="radio" checked={!partialTax&&!zeroReturn} onChange={()=>{authorizationEpochRef.current++;setPartialTax(false);setZeroReturn(false);}}/> Full remaining payment</label>
                      <label className="block text-sm"><input type="radio" checked={partialTax} onChange={()=>{authorizationEpochRef.current++;setPartialTax(true);setZeroReturn(false);}}/> Choose item amounts</label>
                      {taxLines.some(line=>line.zeroValue)&&<label className="block text-sm"><input type="radio" checked={zeroReturn} onChange={()=>{authorizationEpochRef.current++;setPartialTax(false);setZeroReturn(true);}}/> Record a no-value item return</label>}
            {zeroReturn&&taxLines.filter(line=>line.zeroValue).map(line=><label key={line.id} className="block text-sm">{line.label} — no money refunded
              <input aria-label={`Return quantity for ${line.label}`} type="number" min="0" step="1" max={line.quantity}
                value={lineAmounts[line.id]||''} onChange={e=>{authorizationEpochRef.current++;setLineAmounts({...lineAmounts,[line.id]:e.target.value});}}
                className="mt-1 w-full rounded border px-3 py-2"/>
            </label>)}
            {partialTax&&taxLines.map(line=><label key={line.id} className="block text-sm">{line.label} — available {fmtCurrency(line.remainingMinor/100,selected.currency||'UNKNOWN')}
                        <input aria-label={`Refund for ${line.label}`} type="number" min="0" step="0.01" max={line.remainingMinor/100}
                          value={lineAmounts[line.id]||''} onChange={e=>{authorizationEpochRef.current++;setLineAmounts({...lineAmounts,[line.id]:e.target.value});}}
                          className="mt-1 w-full rounded border px-3 py-2"/>
                      </label>)}
                      <p className="text-xs text-gray-600">Amounts include the original tax for each item.</p>
                    </fieldset>}
                    {!selected.tax_allocation&&<>

                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      max={refundableLeft(selected)}
                      value={refundAmount}
                      onChange={e => setRefundAmount(e.target.value)}
                      placeholder={`Amount (max ${fmtCurrency(refundableLeft(selected), selected.currency || 'UNKNOWN')})`}
                      className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm outline-none focus:border-brand"
                    />
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setRefundAmount(String(refundableLeft(selected)))}
                        className="rounded-md bg-white border border-gray-300 px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50"
                      >
                        Full
                      </button>
                      <button
                        type="button"
                        onClick={() => setRefundAmount(String(Math.round(refundableLeft(selected) / 2 * 100) / 100))}
                        className="rounded-md bg-white border border-gray-300 px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50"
                      >
                        Half
                      </button>
                    </div>
                    </>}
                    <textarea
                      value={refundReason}
                      onChange={e => setRefundReason(e.target.value)}
                      rows={2}
                      placeholder="Reason (optional)"
                      className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm outline-none focus:border-brand"
                    />
                    {refundError && <p className="text-xs text-red-600">{refundError}</p>}
                    {refundStateNote && <p className="text-xs text-amber-700" data-testid="refund-state-note">{refundStateNote}</p>}
                    {refundSuccess && <p className="text-xs text-green-600">{refundSuccess}</p>}
                    <button
                      onClick={handleAdminRefund}
                      disabled={refundLoading||taxLoading||!!taxReadError}
                      className="w-full rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                    >
                      {refundLoading ? 'Processing...' : 'Confirm Refund'}
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </SidePanel>
    </div>
    </>
  );
}
