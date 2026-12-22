import { useEffect, useRef, useState } from 'react';
import { plainStatus } from '@/lib/plainStatus';
import { supabase, adminDb } from '@/lib/supabase';
import { useAdminSession } from '@/components/AdminLayout';
import { downloadCSV } from '@/lib/csv';
import { Pagination } from '@/components/Pagination';
import { loadCountries, getCountryCurrencyDetailMap } from '@/lib/countries';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { SortableTh } from '@/components/SortableTh';
import { sortTime, useTableSort } from '@/lib/tableSort';
import { adminRefusal, ANSWER_NOT_SAVED, btrimSpaces, DECISION_NOT_SAVED, MONEY_NOT_RELEASED, payoutMarks, SPLIT_BALANCES_UNREAD, w17Reason } from '@/lib/payoutWords';

interface PayoutFlag {
  type: string;
  message: string;
  severity?: string;
}

function isWeekCloseQaPayout(payout: { flags?: PayoutFlag[] } | null): boolean {
  return payout?.flags?.some(flag => flag.type === 'staging_week_close_qa') === true;
}

interface PayoutRecord {
  id: string;
  business_id: string;
  business_name?: string;
  country_code?: string;
  currency?: string | null;
  payout_account_id: string | null;
  period_start: string;
  period_end: string;
  gross_amount: number;
  platform_fee: number;
  gateway_fee: number;
  net_amount: number;
  status: string;
  flags?: PayoutFlag[];
  approved_by: string | null;
  approved_at: string | null;
  rejected_reason: string | null;
  transfer_method: string | null;
  transfer_reference: string | null;
  gateway_transfer_code: string | null;
  paid_at: string | null;
  notes: string | null;
  created_at: string;
  // Refund fix PR 5c: marks (W15) and withheld money (N17).
  hold_reason?: string | null;
  stopped?: boolean;
  replaces_stopped?: boolean;
  withheld_at?: string | null;
  released_at?: string | null;
}

interface AttentionEntry { business_id: string | null; currency: string | null; reason: string }
interface SplitShop { business_id: string; name: string; currency: string | null; owed_now?: number; debt?: number; refused?: string }
interface QuietDebt { business_id: string; name: string; currency: string; debt: number; last_sale_at: string | null }

/** N25 read error (approved words, refund fix PR 6b). */
const QUIET_DEBTS_UNREAD = 'Shops owing money with no sales for 90 days could not be read.';

const statusStyles: Record<string, string> = {
  pending: 'bg-yellow-100 text-yellow-700',
  held: 'bg-orange-100 text-orange-700',
  approved: 'bg-blue-100 text-blue-700',
  processing: 'bg-blue-100 text-blue-700',
  paid: 'bg-green-100 text-green-700',
  failed: 'bg-red-100 text-red-700',
  rejected: 'bg-red-100 text-red-700',
  review_required: 'bg-amber-100 text-amber-700',
};

const FLAG_SEVERITY_STYLES: Record<string, string> = {
  critical: 'bg-red-50 border-red-200 text-red-700',
  warning: 'bg-amber-50 border-amber-200 text-amber-700',
  info: 'bg-blue-50 border-blue-200 text-blue-700',
};

export default function Payouts() {
  const session = useAdminSession();
  const hasAccess = session && ['admin', 'finance'].includes(session.role);
  const isAdmin = session?.role === 'admin';
  const [tab, setTab] = useState<'pending' | 'review' | 'history'>('pending');
  const [payouts, setPayouts] = useState<PayoutRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [generating, setGenerating] = useState(false);
  const perPage = 20;

  // Approve modal state
  const [approveTarget, setApproveTarget] = useState<PayoutRecord | null>(null);
  const [transferMethod, setTransferMethod] = useState('manual_bank');
  const [transferRef, setTransferRef] = useState('');
  const [approveNotes, setApproveNotes] = useState('');
  const [approving, setApproving] = useState(false);

  // Reject modal state
  const [rejectTarget, setRejectTarget] = useState<PayoutRecord | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejecting, setRejecting] = useState(false);
  // N15: "Pay in a later payout once fixed" (false) or "Withhold until an admin releases it (fraud)" (true).
  const [rejectWithhold, setRejectWithhold] = useState<boolean | null>(null);

  // Confirm Settlement modal state (manual_bank two-step)
  const [confirmTarget, setConfirmTarget] = useState<PayoutRecord | null>(null);
  const [confirmRef, setConfirmRef] = useState('');
  const [confirmAcknowledged, setConfirmAcknowledged] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  // W16 (B9): confirm refused because a refund changed what the shop is owed.
  const [changedOwedNow, setChangedOwedNow] = useState<number | null>(null);
  const [answer, setAnswer] = useState<'sent' | 'not_sent' | null>(null);
  const [answerText, setAnswerText] = useState('');
  const [answerAck, setAnswerAck] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // W17 list from Generate and the N18 split list.
  const [attention, setAttention] = useState<AttentionEntry[]>([]);
  const [attentionNames, setAttentionNames] = useState<Record<string, string>>({});
  const [splitShops, setSplitShops] = useState<SplitShop[]>([]);
  const [splitError, setSplitError] = useState('');
  // N25: shops owing money with no Waaiio-held sale for 90 days.
  const [quietDebts, setQuietDebts] = useState<QuietDebt[]>([]);
  const [quietDebtsError, setQuietDebtsError] = useState('');

  // Payout account details for approve modal
  const [approveAccountInfo, setApproveAccountInfo] = useState<{
    bank_name: string | null;
    account_name: string | null;
    account_number_last4: string | null;
    is_active: boolean;
    verified_at: string | null;
  } | null>(null);
  const [loadingAccount, setLoadingAccount] = useState(false);

  const stepUp = useStepUp();
  const stepUpCallbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);

  const loadingRef = useRef(false);

  async function loadData() {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setLoadError(null);

    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData?.session?.access_token;
      if (!accessToken) {
        console.warn('No session — cannot load payouts');
        setPayouts([]);
        return;
      }

      const apiUrl = import.meta.env.VITE_API_URL || '';
      // Load all payouts via authenticated server route (handles safe column selection)
      const allPayouts: PayoutRecord[] = [];
      let currentPage = 1;
      let totalPages = 1;

      do {
        const res = await fetch(`${apiUrl}/api/admin/payouts?page=${currentPage}`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          setLoadError(errBody.error || `Failed to load payouts (HTTP ${res.status})`);
          setPayouts([]);
          return;
        }
        const data = await res.json();
        allPayouts.push(...(data.payouts || []));
        totalPages = data.total_pages || 1;
        currentPage++;
      } while (currentPage <= totalPages);

      setPayouts(allPayouts);

      // N18: split shops with a balance of Waaiio-held money.
      const splitRes = await fetch(`${apiUrl}/api/admin/payouts/split-balances`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      }).catch(() => null);
      const splitData = splitRes ? await splitRes.json().catch(() => ({})) : {};
      if (splitRes && splitRes.ok && Array.isArray(splitData.shops)) {
        setSplitShops(splitData.shops);
        setSplitError('');
      } else {
        // A failed read is said, not shown as "no shops".
        setSplitShops([]);
        setSplitError(SPLIT_BALANCES_UNREAD);
      }

      // N25: shops owing money with no sales for 90 days.
      const quietRes = await fetch(`${apiUrl}/api/admin/payouts/quiet-debts`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      }).catch(() => null);
      const quietData = quietRes ? await quietRes.json().catch(() => ({})) : {};
      if (quietRes && quietRes.ok && Array.isArray(quietData.shops)) {
        setQuietDebts(quietData.shops);
        setQuietDebtsError('');
      } else {
        // A failed read is said, not shown as "no shops".
        setQuietDebts([]);
        setQuietDebtsError(QUIET_DEBTS_UNREAD);
      }
    } catch (error) {
      console.warn('Failed to load payouts:', error);
      setLoadError('Failed to load payouts. Please check your connection and try again.');
    } finally {
      setLoading(false);
      loadingRef.current = false;
    }
  }

  useEffect(() => {
    // Load countries cache first so formatMoney uses DB-driven currency map
    loadCountries().then(() => loadData());
  }, []);

  // Filter payouts by tab, search, and date range
  const heldCount = payouts.filter(p => p.status === 'held').length;
  const displayPayouts = payouts.filter(p => {
    if (tab === 'pending' && !['pending', 'approved'].includes(p.status)) return false;
    if (tab === 'review' && p.status !== 'held') return false;
    if (tab === 'history') {
      if (statusFilter !== 'all' && p.status !== statusFilter) return false;
    }
    if (search) {
      const q = search.toLowerCase();
      if (!(p.business_name || '').toLowerCase().includes(q) && !p.id.toLowerCase().includes(q)) return false;
    }
    if (dateFrom && p.created_at < dateFrom) return false;
    if (dateTo && p.created_at > dateTo + 'T23:59:59') return false;
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(displayPayouts.length / perPage));
  const { sorted, sortProps } = useTableSort(displayPayouts, {
    business: p => p.business_name,
    period: p => sortTime(p.period_start),
    gross: p => p.gross_amount,
    platformFees: p => p.platform_fee,
    gatewayFees: p => p.gateway_fee,
    net: p => p.net_amount,
    status: p => p.status,
  }, { onSortChange: () => setPage(1) });
  const pageItems = sorted.slice((page - 1) * perPage, page * perPage);

  // Load payout account details when approve modal opens
  async function loadApproveAccount(payoutAccountId: string | null, businessId: string) {
    if (!payoutAccountId) {
      setApproveAccountInfo(null);
      return;
    }
    setLoadingAccount(true);
    try {
      const { data } = await adminDb
        .from('payout_accounts')
        .select('bank_name, account_name, account_number_last4, is_active, verified_at')
        .eq('id', payoutAccountId)
        .eq('business_id', businessId)
        .maybeSingle();
      setApproveAccountInfo(data);
    } catch {
      setApproveAccountInfo(null);
    } finally {
      setLoadingAccount(false);
    }
  }

  function openApproveModal(p: PayoutRecord) {
    setApproveTarget(p);
    setApproveAccountInfo(null);
    if (isWeekCloseQaPayout(p)) { setTransferMethod('manual_bank'); setTransferRef(''); }
    loadApproveAccount(p.payout_account_id, p.business_id);
  }

  // Approve payout via API route — gated by step-up MFA
  async function handleApprove() {
    if (!approveTarget) return;
    setApproving(true);

    try {
      const onAuthorized = async (stepUpId: string) => {
        // Runs after the step-up code, outside the handler's try: a failure here must
        // still show, and the payouts are read again since the outcome may be unknown.
        try {
          const { data: sessionData } = await supabase.auth.getSession();
          const accessToken = sessionData?.session?.access_token;
          if (!accessToken) {
            alert('Session expired — please re-login');
            return;
          }

          const apiUrl = import.meta.env.VITE_API_URL || '';
          const res = await fetch(`${apiUrl}/api/admin/payouts/${approveTarget.id}/approve`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({
              transfer_method: transferMethod,
              reference: transferRef || null,
              notes: approveNotes || null,
              stepUpId,
            }),
          });

          const data = await res.json();
          if (!res.ok) {
            alert(data.error || 'Failed to approve payout');
            return;
          }

          setApproveTarget(null);
          setApproveAccountInfo(null);
          setTransferMethod('manual_bank');
          setTransferRef('');
          setApproveNotes('');
          await loadData();
        } catch (error) {
          console.error('Approve error:', error);
          await loadData().catch(() => {});
          alert(DECISION_NOT_SAVED);
        }
      };

      stepUpCallbackRef.current = onAuthorized;
      await stepUp.execute({
        actionType: 'payout_approve',
        targetId: approveTarget.id,
        params: { transfer_method: transferMethod, reference: transferRef || null, notes: approveNotes || null },
        description: `Approve payout for ${approveTarget.business_name} — ${formatMoney(approveTarget.net_amount, approveTarget.country_code, approveTarget.currency)}`,
        onAuthorized,
      });
    } catch (error) {
      console.error('Approve error:', error);
      alert('Failed to approve payout');
      stepUp.reset();
    } finally {
      setApproving(false);
    }
  }

  // Reject payout via API route — gated by step-up MFA
  async function handleReject() {
    if (!rejectTarget || !rejectReason || rejectWithhold === null) return;
    const withhold = rejectWithhold;
    setRejecting(true);

    try {
      const onAuthorized = async (stepUpId: string) => {
        // Runs after the step-up code, outside the handler's try: a failure here must
        // still show, and the payouts are read again since the outcome may be unknown.
        try {
          const { data: sessionData } = await supabase.auth.getSession();
          const accessToken = sessionData?.session?.access_token;
          if (!accessToken) {
            alert('Session expired — please re-login');
            return;
          }

          const apiUrl = import.meta.env.VITE_API_URL || '';
          const res = await fetch(`${apiUrl}/api/admin/payouts/${rejectTarget.id}/reject`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({ reason: rejectReason, withhold, stepUpId }),
          });

          const data = await res.json();
          if (!res.ok) {
            if (data.code === 'step_up_required') {
              alert('Step-up authorization failed — please try again');
              return;
            }
            alert(data.error || 'Failed to reject payout');
            return;
          }

          setRejectTarget(null);
          setRejectReason('');
          setRejectWithhold(null);
          await loadData();
        } catch (error) {
          console.error('Reject error:', error);
          await loadData().catch(() => {});
          alert(DECISION_NOT_SAVED);
        }
      };

      stepUpCallbackRef.current = onAuthorized;
      await stepUp.execute({
        actionType: 'payout_reject',
        targetId: rejectTarget.id,
        // Bound to the choice, so a grant for "pay later" cannot withhold.
        params: { reason: rejectReason, withhold },
        description: `Reject payout for ${rejectTarget.business_name} — ${formatMoney(rejectTarget.net_amount, rejectTarget.country_code, rejectTarget.currency)}`,
        onAuthorized,
      });
    } catch (error) {
      console.error('Reject error:', error);
      alert('Failed to reject payout');
      stepUp.reset();
    } finally {
      setRejecting(false);
    }
  }

  // Confirm Settlement — manual_bank two-step (SEC-005: requires step-up)
  async function handleConfirmSettlement() {
    if (!confirmTarget || !confirmRef.trim() || !confirmAcknowledged) return;
    setConfirming(true);
    setConfirmError(null);

    try {
      const onAuthorized = async (stepUpId: string) => {
        // Runs after the step-up code, outside the handler's try: a failure here must
        // still show, and the payouts are read again since the outcome may be unknown.
        try {
          const { data: sessionData } = await supabase.auth.getSession();
          const accessToken = sessionData?.session?.access_token;
          if (!accessToken) {
            setConfirmError('Session expired — please re-login');
            return;
          }

          const apiUrl = import.meta.env.VITE_API_URL || '';
          const res = await fetch(`${apiUrl}/api/admin/payouts/${confirmTarget.id}/confirm-settlement`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
            body: JSON.stringify({
              transfer_reference: confirmRef.trim(),
              attestation: true,
              stepUpId,
            }),
          });

          const data = await res.json();
          if (!res.ok) {
            if (res.status === 409 && data.code === 'confirm_refused_owed_now') {
              if (isWeekCloseQaPayout(confirmTarget)) {
                setConfirmError('Sandbox test payout scope changed. Stop and review the test evidence.');
                return;
              }
              // W16: a refund changed what the shop is owed; ask whether the transfer was sent.
              const figuresRes = await fetch(`${apiUrl}/api/admin/payouts/figures?businessId=${confirmTarget.business_id}&currency=${confirmTarget.currency}&payoutId=${confirmTarget.id}`, {
                headers: { Authorization: `Bearer ${accessToken}` },
              });
              const figuresData = await figuresRes.json().catch(() => ({}));
              const owed = Number(figuresData?.figures?.owed_now_without_payout);
              if (!figuresRes.ok || !Number.isFinite(owed)) {
                setConfirmError(data.error || 'Failed to confirm settlement');
                return;
              }
              setChangedOwedNow(owed);
              setAnswer(null); setAnswerText(''); setAnswerAck(false);
            } else if (res.status === 409 && !data.code) {
              setConfirmError('This payout has already been confirmed or its status changed. Please refresh.');
            } else {
              setConfirmError(data.error || 'Failed to confirm settlement');
            }
            return;
          }

          setConfirmTarget(null);
          setConfirmRef('');
          setConfirmAcknowledged(false);
          setConfirmError(null);
          await loadData();
        } catch (error) {
          console.error('Confirm settlement error:', error);
          await loadData().catch(() => {});
          setConfirmError('Failed to confirm settlement');
        }
      };

      stepUpCallbackRef.current = onAuthorized;
      await stepUp.execute({
        actionType: 'payout_confirm_settlement',
        targetId: confirmTarget.id,
        params: { transfer_reference: confirmRef.trim(), attestation: true },
        description: `Confirm settlement for ${confirmTarget.business_name} — ${formatMoney(confirmTarget.net_amount, confirmTarget.country_code, confirmTarget.currency)}`,
        onAuthorized,
      });
    } catch (error) {
      console.error('Confirm settlement error:', error);
      setConfirmError('Failed to confirm settlement');
      stepUp.reset();
    } finally {
      setConfirming(false);
    }
  }

  function closeConfirm() {
    setConfirmTarget(null); setConfirmError(null);
    setChangedOwedNow(null); setAnswer(null); setAnswerText(''); setAnswerAck(false);
  }

  // W16 answers (B9): "I already sent it" / "I have not sent it". Each needs a fresh
  // step-up, consumed by the database function, bound to these exact keys.
  async function handleAnswer() {
    if (!confirmTarget || !answer || !answerText.trim() || !answerAck) return;
    const target = confirmTarget;
    const text = btrimSpaces(answerText);
    setConfirming(true);
    setConfirmError(null);
    try {
      const onAuthorized = async (stepUpId: string) => {
        // Runs after the step-up code, outside the handler's try: a failure here must
        // still show, and the payout is read again since its outcome may be unknown.
        try {
          const { data: sessionData } = await supabase.auth.getSession();
          const accessToken = sessionData?.session?.access_token;
          if (!accessToken) { setConfirmError('Session expired — please re-login'); return; }
          const apiUrl = import.meta.env.VITE_API_URL || '';
          const res = await fetch(`${apiUrl}/api/admin/payouts/${target.id}/${answer === 'sent' ? 'record-sent' : 'cancel-unsent'}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
            body: JSON.stringify(answer === 'sent'
              ? { reference: text, attestation: true, stepUpId }
              : { reason: text, attestation: true, stepUpId }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) { setConfirmError(adminRefusal(data, ANSWER_NOT_SAVED)); return; }
          if (answer === 'sent' && Number(data.shortfall) > 0) {
            // N6
            setNotice(`Recorded as paid. ${formatMoney(Number(data.shortfall), target.country_code, target.currency)} will come out of this shop's next payouts.`);
          }
          closeConfirm();
          await loadData();
        } catch (error) {
          console.error('Answer error:', error);
          await loadData().catch(() => {});
          setConfirmError(ANSWER_NOT_SAVED);
        }
      };
      stepUpCallbackRef.current = onAuthorized;
      await stepUp.execute({
        actionType: answer === 'sent' ? 'payout_record_sent' : 'payout_cancel_unsent',
        targetId: target.id,
        params: answer === 'sent' ? { attestation: true, reference: text } : { attestation: true, reason: text },
        description: `${answer === 'sent' ? 'I already sent it' : 'I have not sent it'}: ${target.business_name} — ${formatMoney(target.net_amount, target.country_code, target.currency)}`,
        onAuthorized,
      });
    } catch (error) {
      console.error('Answer error:', error);
      setConfirmError(ANSWER_NOT_SAVED);
      stepUp.reset();
    } finally {
      setConfirming(false);
    }
  }

  // N17: release withheld money (fresh step-up bound to the amount).
  async function handleRelease(p: PayoutRecord) {
    if (!confirm("This money will go into the shop's next payout, held for a check.")) return;
    try {
      const onAuthorized = async (stepUpId: string) => {
        // Runs after the step-up code, outside the handler's try: a failure here must
        // still show, and the payout is read again since its outcome may be unknown.
        try {
          const { data: sessionData } = await supabase.auth.getSession();
          const accessToken = sessionData?.session?.access_token;
          if (!accessToken) { alert('Session expired — please re-login'); return; }
          const apiUrl = import.meta.env.VITE_API_URL || '';
          const res = await fetch(`${apiUrl}/api/admin/payouts/${p.id}/release-withheld`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
            body: JSON.stringify({ stepUpId }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) { alert(adminRefusal(data, MONEY_NOT_RELEASED)); return; }
          await loadData();
        } catch (error) {
          console.error('Release error:', error);
          await loadData().catch(() => {});
          alert(MONEY_NOT_RELEASED);
        }
      };
      stepUpCallbackRef.current = onAuthorized;
      await stepUp.execute({
        actionType: 'payout_release_withheld',
        targetId: p.id,
        params: { amount: Number(p.net_amount).toFixed(2) },
        description: `Release withheld money for ${p.business_name} — ${formatMoney(p.net_amount, p.country_code, p.currency)}`,
        onAuthorized,
      });
    } catch (error) {
      console.error('Release error:', error);
      alert(MONEY_NOT_RELEASED);
      stepUp.reset();
    }
  }

  // W15 marks, plus N7 "no active bank account" on an open payout made without one.
  function rowMarks(p: PayoutRecord): string[] {
    const marks = payoutMarks(p);
    if (!p.payout_account_id && ['pending', 'approved', 'held'].includes(p.status)) marks.push(w17Reason('no_active_bank_account'));
    return marks;
  }

  // Shop names for the W17 list: from the payouts loaded, else read once.
  async function nameShops(entries: AttentionEntry[]) {
    const names: Record<string, string> = {};
    for (const p of payouts) if (p.business_name) names[p.business_id] = p.business_name;
    const missing = [...new Set(entries.map(e => e.business_id).filter((id): id is string => !!id && !names[id]))];
    if (missing.length > 0) {
      const { data } = await adminDb.from('businesses').select('id, name').in('id', missing);
      for (const b of (data || []) as { id: string; name: string }[]) names[b.id] = b.name;
    }
    setAttentionNames(names);
  }

  // Generate weekly payouts via API route (SEC-005: requires step-up)
  async function handleGenerate() {
    if (!confirm('Generate pending payouts for all platform-managed businesses?')) return;
    setGenerating(true);

    try {
      stepUpCallbackRef.current = async (stepUpId: string) => {
        const { data: sessionData } = await supabase.auth.getSession();
        const accessToken = sessionData?.session?.access_token;
        if (!accessToken) {
          alert('Session expired — please re-login');
          return;
        }

        const apiUrl = import.meta.env.VITE_API_URL || '';
        const res = await fetch(`${apiUrl}/api/admin/payouts/generate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify({ stepUpId }),
        });

        const data = await res.json();
        if (!res.ok) {
          alert(data.error || 'Failed to generate payouts');
          return;
        }

        // W17: a payout made without an active bank account is not "not made"; its row shows it.
        const listed: AttentionEntry[] = Array.isArray(data.needs_attention)
          ? data.needs_attention.filter((e: unknown): e is AttentionEntry => !!e && typeof e === 'object'
            && typeof (e as AttentionEntry).reason === 'string' && (e as AttentionEntry).reason !== 'no_active_bank_account')
          : [];

        const msg = [
          data.error || data.message || null,
          `Created: ${data.created} payout(s)`,
          data.held ? `Held: ${data.held} (flagged for review)` : null,
          data.failed ? `Failed: ${data.failed} payout(s)` : null,
          data.skipped ? `Skipped: ${data.skipped}` : null,
          listed.length > 0 ? `Payouts not made this week: ${listed.length}` : null,
          data.period ? `Period: ${data.period.start} to ${data.period.end}` : null,
          // #796: businesses in different local weeks return `periods` instead of `period`
          Array.isArray(data.periods) && data.periods.length > 0
            ? `Periods: ${data.periods.map((p: { start: string; end: string }) => `${p.start} to ${p.end}`).join('; ')}` : null,
        ].filter(Boolean).join('\n');
        alert(msg);

        setAttention(listed);
        await nameShops(listed);
        await loadData();
      };

      await stepUp.execute({
        actionType: 'payout_generate',
        targetId: null,
        params: { action: 'generate' },
        description: 'Generate pending payouts for all businesses',
        onAuthorized: stepUpCallbackRef.current,
      });
    } catch (error) {
      console.error('Generate error:', error);
      if (stepUp.state.phase !== 'awaiting-code') {
        alert('Failed to generate payouts');
      }
    } finally {
      if (stepUp.state.phase !== 'awaiting-code' && stepUp.state.phase !== 'verifying') {
        setGenerating(false);
      }
    }
  }

  if (!hasAccess) {
    return (
      <div className="flex min-h-[50vh] flex-col items-center justify-center text-center">
        <p className="text-lg font-semibold text-gray-900">Access Restricted</p>
        <p className="mt-1 text-sm text-gray-500">Only admin and finance roles can manage payouts.</p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
      </div>
    );
  }

  return (
    <div>
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Payouts</h1>
          <p className="mt-1 text-sm text-gray-500">Manage business payout approvals and history</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => downloadCSV(
              displayPayouts.map(p => ({
                business: p.business_name,
                period_start: p.period_start,
                period_end: p.period_end,
                gross: p.gross_amount,
                platform_fee: p.platform_fee,
                gateway_fee: p.gateway_fee,
                net: p.net_amount,
                status: p.status,
                transfer_method: p.transfer_method || '',
                transfer_ref: p.transfer_reference || '',
                paid_at: p.paid_at || '',
                created_at: p.created_at,
              })),
              `payouts-${new Date().toISOString().slice(0, 10)}.csv`,
            )}
            className="rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50"
          >
            Export CSV
          </button>
          {isAdmin && (
            <button
              onClick={handleGenerate}
              disabled={generating}
              className="rounded-xl bg-brand px-4 py-2.5 text-sm font-bold text-white transition hover:bg-brand-600 disabled:opacity-50"
            >
              {generating ? 'Generating...' : 'Generate Weekly Payouts'}
            </button>
          )}
        </div>
      </div>

      {/* Error banner */}
      {loadError && (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3" data-testid="load-error-banner">
          <p className="text-sm font-medium text-red-800">{loadError}</p>
          <button
            onClick={() => { setLoadError(null); loadData(); }}
            className="mt-1 text-sm text-red-600 underline hover:text-red-800"
          >
            Retry
          </button>
        </div>
      )}

      {notice && (
        <div className="mt-4 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800" data-testid="payout-notice">
          {notice}
          <button onClick={() => setNotice(null)} className="ml-3 text-xs underline">Dismiss</button>
        </div>
      )}

      {/* W17 / N7: shops that got no payout from the last Generate, with the reason */}
      {attention.length > 0 && (
        <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900" data-testid="payouts-not-made">
          <p className="font-semibold">Payouts not made this week:</p>
          <ul className="mt-1 list-disc pl-5">
            {attention.map((e, i) => (
              <li key={i}>{(e.business_id && attentionNames[e.business_id]) || e.business_id || '—'}, {w17Reason(e.reason)}</li>
            ))}
          </ul>
        </div>
      )}

      {/* N18: split shops with a balance of Waaiio-held money; refused shops with N7's reason words */}
      {splitError && (
        <p role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700" data-testid="split-shops-error">{splitError}</p>
      )}
      {splitShops.some(s => s.refused || (s.debt ?? 0) > 0 || (s.owed_now ?? 0) > 0) && (
        <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900" data-testid="split-shops">
          <p className="font-semibold">Shops on split payments with a balance:</p>
          <ul className="mt-1 list-disc pl-5">
            {splitShops.filter(s => s.refused || (s.debt ?? 0) > 0 || (s.owed_now ?? 0) > 0).map((s, i) => (
              <li key={i}>
                {s.name}, {s.refused
                  ? w17Reason(s.refused)
                  : (s.debt ?? 0) > 0
                    ? `owes ${formatMoney(s.debt ?? 0, undefined, s.currency)}`
                    : `is owed ${formatMoney(s.owed_now ?? 0, undefined, s.currency)}`}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* N25: shops owing money with no Waaiio-held sale for 90 days (approved words) */}
      {quietDebtsError && (
        <p role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700" data-testid="quiet-debts-error">{quietDebtsError}</p>
      )}
      {quietDebts.length > 0 && (
        <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900" data-testid="quiet-debts">
          {quietDebts.map((d, i) => (
            <p key={i} data-testid="quiet-debt-row">
              Shops owing money with no sales for 90 days: {d.name}, owes {formatMoney(d.debt, undefined, d.currency)}, last sale {d.last_sale_at ? formatLocalDate(d.last_sale_at) : '—'}.
            </p>
          ))}
        </div>
      )}

      {/* Tabs */}
      <div className="mt-6 flex gap-1 rounded-lg bg-gray-100 p-1 w-fit">
        <button
          onClick={() => { setTab('pending'); setPage(1); }}
          className={`rounded-md px-4 py-2 text-sm font-medium transition ${
            tab === 'pending' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
          }`}
        >
          Pending Approval ({payouts.filter(p => ['pending', 'approved'].includes(p.status)).length})
        </button>
        <button
          onClick={() => { setTab('review'); setPage(1); }}
          className={`relative rounded-md px-4 py-2 text-sm font-medium transition ${
            tab === 'review' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
          }`}
        >
          Needs Review
          {heldCount > 0 && (
            <span className="ml-1.5 inline-flex items-center justify-center rounded-full bg-orange-500 px-1.5 py-0.5 text-xs font-bold text-white" data-testid="held-count-badge">
              {heldCount}
            </span>
          )}
        </button>
        <button
          onClick={() => { setTab('history'); setPage(1); }}
          className={`rounded-md px-4 py-2 text-sm font-medium transition ${
            tab === 'history' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
          }`}
        >
          Payout History
        </button>
      </div>

      {/* Filters */}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <input
          type="text"
          value={search}
          onChange={e => { setSearch(e.target.value); setPage(1); }}
          placeholder="Search business..."
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none sm:w-56"
        />
        {tab === 'history' && (
          <select
            value={statusFilter}
            onChange={e => { setStatusFilter(e.target.value); setPage(1); }}
            className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
          >
            <option value="all">All Statuses</option>
            <option value="paid">Paid</option>
            <option value="processing">Processing</option>
            <option value="failed">Failed</option>
            <option value="rejected">Rejected</option>
          </select>
        )}
        <input type="date" value={dateFrom} onChange={e => { setDateFrom(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none" />
        <span className="text-sm text-gray-400">to</span>
        <input type="date" value={dateTo} onChange={e => { setDateTo(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none" />
        {(search || dateFrom || dateTo || statusFilter !== 'all') && (
          <button
            onClick={() => { setSearch(''); setDateFrom(''); setDateTo(''); setStatusFilter('all'); setPage(1); }}
            className="text-sm text-brand hover:underline"
          >
            Clear filters
          </button>
        )}
      </div>

      {/* Table */}
      <div className="mt-4 overflow-x-auto rounded-xl border border-gray-200 bg-white">
        {pageItems.length === 0 ? (
          <div className="py-16 text-center text-sm text-gray-500">No payouts found</div>
        ) : (
          <table className="w-full text-sm">
            <thead className="border-b border-gray-100 bg-gray-50">
              <tr>
                <SortableTh {...sortProps('business')} className="px-4 py-3 text-left font-medium text-gray-500">Business</SortableTh>
                <SortableTh {...sortProps('period')} className="px-4 py-3 text-left font-medium text-gray-500">Period</SortableTh>
                <SortableTh {...sortProps('gross')} className="px-4 py-3 text-right font-medium text-gray-500">Gross</SortableTh>
                <SortableTh {...sortProps('platformFees')} className="px-4 py-3 text-right font-medium text-gray-500">Platform Fees</SortableTh>
                <SortableTh {...sortProps('gatewayFees')} className="px-4 py-3 text-right font-medium text-gray-500">Gateway Fees</SortableTh>
                <SortableTh {...sortProps('net')} className="px-4 py-3 text-right font-medium text-gray-500">Net</SortableTh>
                <SortableTh {...sortProps('status')} className="px-4 py-3 text-left font-medium text-gray-500">Status</SortableTh>
                {tab === 'review' && <th className="px-4 py-3 text-left font-medium text-gray-500">Flags</th>}
                {(tab === 'pending' || tab === 'review' || (tab === 'history' && isAdmin)) && <th className="px-4 py-3 text-right font-medium text-gray-500">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {pageItems.map(p => (
                <tr key={p.id} className="transition hover:bg-gray-50">
                  <td className="px-4 py-3 font-medium text-gray-900">{p.business_name}</td>
                  <td className="px-4 py-3 text-gray-600">
                    {formatDate(p.period_start)} - {formatDate(p.period_end)}
                  </td>
                  <td className="px-4 py-3 text-right text-gray-900">{formatMoney(p.gross_amount, p.country_code, p.currency)}</td>
                  <td className="px-4 py-3 text-right text-gray-500">{formatMoney(p.platform_fee, p.country_code, p.currency)}</td>
                  <td className="px-4 py-3 text-right text-orange-500">{formatMoney(p.gateway_fee, p.country_code, p.currency)}</td>
                  <td className="px-4 py-3 text-right font-medium text-gray-900">{formatMoney(p.net_amount, p.country_code, p.currency)}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${statusStyles[p.status] || 'bg-gray-100 text-gray-600'}`}>
                      {p.status === 'processing' && (
                        <div className="h-2.5 w-2.5 animate-spin rounded-full border border-blue-500 border-t-transparent" />
                      )}
                      {plainStatus('payout', p.status)}
                    </span>
                    {/* W15 marks, on every tab */}
                    {rowMarks(p).length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1" data-testid="payout-marks">
                        {rowMarks(p).map(m => (
                          <span key={m} className="inline-flex items-center rounded border border-gray-200 bg-gray-50 px-1.5 py-0.5 text-xs text-gray-600">{m}</span>
                        ))}
                      </div>
                    )}
                  </td>
                  {tab === 'review' && (
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1" data-testid="payout-flags">
                        {(p.flags || []).map((f, i) => (
                          <span
                            key={i}
                            className={`inline-flex items-center rounded border px-1.5 py-0.5 text-xs ${FLAG_SEVERITY_STYLES[f.severity || 'info'] || FLAG_SEVERITY_STYLES.info}`}
                            title={f.message}
                          >
                            {f.type}
                          </span>
                        ))}
                        {(!p.flags || p.flags.length === 0) && (
                          <span className="text-xs text-gray-400">—</span>
                        )}
                      </div>
                    </td>
                  )}
                  {(tab === 'pending' || tab === 'review') && isAdmin && (
                    <td className="px-4 py-3 text-right">
                      <div className="flex items-center justify-end gap-2">
                        {p.status === 'approved' && p.transfer_method === 'manual_bank' ? (
                          <button
                            onClick={() => { setConfirmTarget(p); setConfirmRef(p.transfer_reference || ''); setConfirmAcknowledged(false); setConfirmError(null); }}
                            className="rounded-lg bg-purple-100 px-3 py-1.5 text-xs font-medium text-purple-700 transition hover:bg-purple-200"
                          >
                            Confirm Settlement
                          </button>
                        ) : (
                          <button
                            onClick={() => openApproveModal(p)}
                            className="rounded-lg bg-green-100 px-3 py-1.5 text-xs font-medium text-green-700 transition hover:bg-green-200"
                          >
                            Approve
                          </button>
                        )}
                        <button
                          onClick={() => setRejectTarget(p)}
                          className="rounded-lg bg-red-100 px-3 py-1.5 text-xs font-medium text-red-700 transition hover:bg-red-200"
                        >
                          Reject
                        </button>
                      </div>
                    </td>
                  )}
                  {tab === 'history' && isAdmin && (
                    <td className="px-4 py-3 text-right">
                      {p.status === 'rejected' && p.withheld_at && !p.released_at && (
                        <button
                          onClick={() => handleRelease(p)}
                          className="rounded-lg bg-amber-100 px-3 py-1.5 text-xs font-medium text-amber-800 transition hover:bg-amber-200"
                        >
                          Release withheld money
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />

      {/* Approve Modal */}
      {approveTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
            <h3 className="text-lg font-semibold text-gray-900">Approve Payout</h3>
            <p className="mt-1 text-sm text-gray-500">
              {approveTarget.business_name} — {formatMoney(approveTarget.net_amount, approveTarget.country_code, approveTarget.currency)}
            </p>

            {/* Destination Account Info */}
            <div className="mt-3 rounded-lg border border-gray-200 bg-gray-50 p-3">
              <p className="text-xs font-medium text-gray-500 uppercase tracking-wide">Destination Account</p>
              {loadingAccount ? (
                <p className="mt-1 text-sm text-gray-400">Loading account details...</p>
              ) : !approveTarget.payout_account_id ? (
                <p className="mt-1 text-sm font-medium text-red-600">No payout account configured</p>
              ) : !approveAccountInfo ? (
                <p className="mt-1 text-sm font-medium text-red-600">Payout account not found or mismatched</p>
              ) : (
                <div className="mt-1 space-y-0.5 text-sm">
                  {approveAccountInfo.bank_name && (
                    <p className="text-gray-700">Bank: <span className="font-medium">{approveAccountInfo.bank_name}</span></p>
                  )}
                  {approveAccountInfo.account_name && (
                    <p className="text-gray-700">Name: <span className="font-medium">{approveAccountInfo.account_name}</span></p>
                  )}
                  {approveAccountInfo.account_number_last4 && (
                    <p className="text-gray-700">Account: <span className="font-mono font-medium">****{approveAccountInfo.account_number_last4}</span></p>
                  )}
                  {!approveAccountInfo.is_active && (
                    <p className="font-medium text-red-600">Account is inactive</p>
                  )}
                  {!approveAccountInfo.verified_at && (
                    <p className="font-medium text-amber-600">Account is not verified</p>
                  )}
                </div>
              )}
            </div>

            <div className="mt-4 space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700">Transfer Method</label>
                <select
                  value={transferMethod}
                  onChange={e => setTransferMethod(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm text-gray-900 focus:border-brand focus:outline-none"
                >
                  <option value="manual_bank">{isWeekCloseQaPayout(approveTarget) ? 'Manual Sandbox Settlement' : 'Manual Bank Transfer'}</option>
                  {!isWeekCloseQaPayout(approveTarget) && <option value="paystack_transfer">Paystack Transfer (API)</option>}
                  {!isWeekCloseQaPayout(approveTarget) && <option value="stripe_transfer">Stripe Transfer (API)</option>}
                </select>
              </div>
              {isWeekCloseQaPayout(approveTarget) && <p className="text-sm text-gray-500">Simulated week close in staging. Approval reserves the test amount only; it does not initiate a transfer.</p>}

              {transferMethod.startsWith('manual') && !isWeekCloseQaPayout(approveTarget) && (
                <div>
                  <label className="block text-sm font-medium text-gray-700">Transfer Reference</label>
                  <input
                    type="text"
                    value={transferRef}
                    onChange={e => setTransferRef(e.target.value)}
                    placeholder="e.g. bank transfer ref"
                    className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm text-gray-900 focus:border-brand focus:outline-none"
                  />
                </div>
              )}

              <div>
                <label className="block text-sm font-medium text-gray-700">Notes (optional)</label>
                <textarea
                  value={approveNotes}
                  onChange={e => setApproveNotes(e.target.value)}
                  rows={2}
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm text-gray-900 focus:border-brand focus:outline-none"
                />
              </div>
            </div>

            <div className="mt-6 flex gap-3">
              <button
                onClick={handleApprove}
                disabled={approving}
                className="flex-1 rounded-xl bg-green-600 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-green-700 disabled:opacity-50"
              >
                {approving ? 'Processing...' : transferMethod === 'manual_bank' ? 'Approve Payout' : 'Approve & Transfer'}
              </button>
              <button
                onClick={() => { setApproveTarget(null); setApproveAccountInfo(null); }}
                className="rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Reject Modal */}
      {rejectTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
            <h3 className="text-lg font-semibold text-gray-900">Reject Payout</h3>
            <p className="mt-1 text-sm text-gray-500">
              {rejectTarget.business_name} — {formatMoney(rejectTarget.net_amount, rejectTarget.country_code, rejectTarget.currency)}
            </p>

            <div className="mt-4">
              <label className="block text-sm font-medium text-gray-700">Reason for rejection</label>
              <textarea
                value={rejectReason}
                onChange={e => setRejectReason(e.target.value)}
                rows={3}
                placeholder="Explain why this payout is being rejected..."
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm text-gray-900 focus:border-brand focus:outline-none"
              />
            </div>

            {/* N15 */}
            <fieldset className="mt-4 space-y-2" data-testid="reject-choice">
              <label className="flex items-center gap-2 text-sm text-gray-700">
                <input type="radio" name="reject-choice" checked={rejectWithhold === false} onChange={() => setRejectWithhold(false)} />
                Pay in a later payout once fixed
              </label>
              <label className="flex items-center gap-2 text-sm text-gray-700">
                <input type="radio" name="reject-choice" checked={rejectWithhold === true} onChange={() => setRejectWithhold(true)} />
                Withhold until an admin releases it (fraud)
              </label>
            </fieldset>

            <div className="mt-6 flex gap-3">
              <button
                onClick={handleReject}
                disabled={rejecting || !rejectReason || rejectWithhold === null}
                className="flex-1 rounded-xl bg-red-600 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-red-700 disabled:opacity-50"
              >
                {rejecting ? 'Rejecting...' : 'Reject Payout'}
              </button>
              <button
                onClick={() => { setRejectTarget(null); setRejectWithhold(null); setRejectReason(''); }}
                className="rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Settlement Modal (manual_bank two-step) */}
      {confirmTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
            <h3 className="text-lg font-semibold text-gray-900">Confirm Bank Transfer Settlement</h3>
            <p className="mt-1 text-sm text-gray-500">
              {confirmTarget.business_name} — {formatMoney(confirmTarget.net_amount, confirmTarget.country_code, confirmTarget.currency)}
            </p>

            {confirmError && (
              <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                {confirmError}
              </div>
            )}

            {changedOwedNow === null ? (
            <>
            <div className="mt-4 space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700">
                  {isWeekCloseQaPayout(confirmTarget) ? 'Verified Sandbox Transfer Reference' : 'Bank Transfer Reference'} <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={confirmRef}
                  onChange={e => setConfirmRef(e.target.value)}
                  placeholder="e.g. NIP/SESSION-ID/RECEIPT-NUMBER"
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm text-gray-900 focus:border-brand focus:outline-none"
                />
                <p className="mt-1 text-xs text-gray-500">
                  {isWeekCloseQaPayout(confirmTarget) ? 'Enter the independently verified successful test transfer reference.' : 'Enter the bank transfer reference, session ID, or receipt number from your bank.'}
                </p>
              </div>

              <label className="flex items-start gap-3 cursor-pointer rounded-lg border border-gray-200 bg-gray-50 p-3">
                <input
                  type="checkbox"
                  checked={confirmAcknowledged}
                  onChange={e => setConfirmAcknowledged(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-gray-300 text-brand focus:ring-brand"
                />
                <span className="text-sm text-gray-700">
                  {isWeekCloseQaPayout(confirmTarget) ? 'I confirm that the verified sandbox test transfer succeeded. This records a staging simulation only; no real bank funds moved.' : 'I confirm that the bank transfer for this payout has been completed and the funds have left the platform account. This attestation will be recorded in the audit log.'}
                </span>
              </label>
            </div>

            <div className="mt-6 flex gap-3">
              <button
                onClick={handleConfirmSettlement}
                disabled={confirming || !confirmRef.trim() || !confirmAcknowledged}
                className="flex-1 rounded-xl bg-purple-600 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-purple-700 disabled:opacity-50"
              >
                {confirming ? 'Confirming...' : 'Confirm Settlement'}
              </button>
              <button
                onClick={closeConfirm}
                className="rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50"
              >
                Cancel
              </button>
            </div>
            </>
            ) : (
              <div data-testid="w16">
                {/* W16 (approved words) */}
                <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                  A refund changed this payout. Owed now: {formatMoney(changedOwedNow, confirmTarget.country_code, confirmTarget.currency)}. Have you already sent {formatMoney(confirmTarget.net_amount, confirmTarget.country_code, confirmTarget.currency)}?
                </div>
                <div className="mt-3 flex gap-2">
                  <button onClick={() => { setAnswer('sent'); setAnswerText(''); setAnswerAck(false); }}
                    className={`flex-1 rounded-xl border px-3 py-2 text-sm font-medium ${answer === 'sent' ? 'border-purple-600 bg-purple-50 text-purple-800' : 'border-gray-300 text-gray-700'}`}>
                    I already sent it
                  </button>
                  <button onClick={() => { setAnswer('not_sent'); setAnswerText(''); setAnswerAck(false); }}
                    className={`flex-1 rounded-xl border px-3 py-2 text-sm font-medium ${answer === 'not_sent' ? 'border-purple-600 bg-purple-50 text-purple-800' : 'border-gray-300 text-gray-700'}`}>
                    I have not sent it
                  </button>
                </div>
                {answer && (
                  <div className="mt-4 space-y-3">
                    {/* N5 (approved words) */}
                    <div>
                      <label className="block text-sm font-medium text-gray-700">{answer === 'sent' ? 'Transfer reference' : 'Reason'}</label>
                      <input type="text" value={answerText} onChange={e => setAnswerText(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm text-gray-900 focus:border-brand focus:outline-none" />
                    </div>
                    <label className="flex items-start gap-3 rounded-lg border border-gray-200 bg-gray-50 p-3">
                      <input type="checkbox" checked={answerAck} onChange={e => setAnswerAck(e.target.checked)} className="mt-0.5 h-4 w-4 rounded border-gray-300" />
                      <span className="text-sm text-gray-700">
                        {answer === 'sent' ? 'I confirm this bank transfer has been sent.' : 'I confirm this money has not been sent and will not be sent.'}
                      </span>
                    </label>
                  </div>
                )}
                <div className="mt-6 flex gap-3">
                  {answer && (
                    <button onClick={handleAnswer} disabled={confirming || !answerText.trim() || !answerAck}
                      className="flex-1 rounded-xl bg-purple-600 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-purple-700 disabled:opacity-50">
                      {answer === 'not_sent' ? 'I have not sent it' : 'I already sent it'}
                    </button>
                  )}
                  <button onClick={closeConfirm}
                    className="rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50">
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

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
    </div>
  );
}

/**
 * Format a date-only string (YYYY-MM-DD) as "5 Oct 2026" without timezone conversion.
 * Parses the parts directly so "2026-10-05" renders as 5 Oct in every timezone.
 */
function formatDate(d: string): string {
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // Match YYYY-MM-DD at the start (ignore any trailing time component)
  const match = d.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return d;
  const day = parseInt(match[3], 10);
  const month = MONTHS[parseInt(match[2], 10) - 1];
  const year = match[1];
  return `${day} ${month} ${year}`;
}

/** An instant (ISO timestamp) as a date in the admin's own time zone, e.g. "5 Oct 2026". */
function formatLocalDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

// Fallback currency map — overridden by getCountryCurrencyDetailMap() once countries load
const CURRENCY_MAP_FALLBACK: Record<string, { code: string; locale: string }> = {
  NG: { code: 'NGN', locale: 'en-NG' },
  US: { code: 'USD', locale: 'en-US' },
  GB: { code: 'GBP', locale: 'en-GB' },
  CA: { code: 'CAD', locale: 'en-CA' },
  GH: { code: 'GHS', locale: 'en-GH' },
  KE: { code: 'KES', locale: 'en-KE' },
  ZA: { code: 'ZAR', locale: 'en-ZA' },
};

function formatMoney(amount: number, countryCode?: string, currency?: string | null): string {
  if (!currency || !/^[A-Z]{3}$/.test(currency)) {
    return `${new Intl.NumberFormat('en').format(amount)} (currency unknown)`;
  }
  const detailMap = getCountryCurrencyDetailMap();
  const cc = detailMap[countryCode || 'NG'] || CURRENCY_MAP_FALLBACK[countryCode || 'NG'] || CURRENCY_MAP_FALLBACK.NG;
  const fractionDigits = ['NGN', 'GHS', 'KES'].includes(currency) ? 0 : 2;
  return new Intl.NumberFormat(cc.locale, { style: 'currency', currency, currencyDisplay: 'code', minimumFractionDigits: fractionDigits }).format(amount);
}
