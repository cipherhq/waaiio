'use client';
import { PageHelp } from '@/components/dashboard/PageHelp';
import { type CountryCode } from '@/lib/constants';

import PlacesAutocomplete from '@/components/ui/PlacesAutocomplete';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useDashboard, type Business } from '@/components/dashboard/DashboardProvider';
import { createClient } from '@/lib/supabase/client';
import { CsvExportButton } from '@/components/dashboard/CsvExportButton';
import EmptyState from '@/components/dashboard/EmptyState';
import { ItemTaxFields, type ItemTaxFieldsValue } from '@/components/dashboard/ItemTaxFields';
import { TaxRateInput } from '@/components/dashboard/TaxRateInput';
import { previewInvoiceTax, previewLegacyInvoice } from '@/lib/tax/invoice';
import { parseTaxPercent, validateTaxRule, type MerchantTaxConfig, type TaxSnapshot } from '@/lib/tax/calculation';
import { getCurrencyCode } from '@/lib/constants';
import { loadCountries } from '@/lib/countries';
import { PhoneInput } from '@/components/auth/PhoneInput';
import { SortableTh } from '@/components/dashboard/SortableTh';
import { sortNumber, sortTime, useTableSort } from '@/lib/table-sort';
import { formatCalendarDate } from '@/lib/utils/calendar-date';

interface InvoiceItem extends ItemTaxFieldsValue {
  id: string;
  description: string;
  quantity: number;
  unit_price: number;
  amount: number;
  sort_order: number;
}

interface Invoice {
  id: string;
  reference_code: string;
  customer_name: string;
  customer_phone: string | null;
  customer_email: string | null;
  customer_address: string | null;
  customer_profile_id: string | null;
  status: string;
  subtotal: number;
  tax_rate: number;
  tax_snapshot?: TaxSnapshot;
  tax_terms_locked_at?: string | null;
  metadata?: { tax_config?: MerchantTaxConfig };
  tax_amount: number;
  discount_type: string | null;
  discount_value: number;
  discount_amount: number;
  total_amount: number;
  amount_paid: number;
  currency: string;
  issue_date: string;
  due_date: string | null;
  notes: string | null;
  terms: string | null;
  sent_via: string | null;
  sent_at: string | null;
  paid_at: string | null;
  wa_delivery_status: string | null;
  created_at: string;
  invoice_items: InvoiceItem[];
}

interface FormItem extends ItemTaxFieldsValue {
  description: string;
  quantity: number;
  unit_price: number;
}

type StatusFilter = 'all' | 'draft' | 'sent' | 'viewed' | 'paid' | 'overdue' | 'cancelled';

function formatAmount(amount: number, currency: string): string {
  try {
    const hasCents = amount % 1 !== 0;
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: hasCents ? 2 : 0, maximumFractionDigits: hasCents ? 2 : 0 }).format(amount);
  } catch {
    return `${currency} ${amount.toLocaleString()}`;
  }
}

function getStatusBadge(status: string) {
  const styles: Record<string, string> = {
    draft: 'bg-gray-100 text-gray-600',
    sent: 'bg-blue-100 text-blue-700',
    viewed: 'bg-yellow-100 text-yellow-700',
    paid: 'bg-green-100 text-green-700',
    overdue: 'bg-red-100 text-red-700',
    cancelled: 'bg-gray-100 text-gray-500',
  };
  return (
    <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${styles[status] || styles.draft}`}>
      {status.charAt(0).toUpperCase() + status.slice(1)}
    </span>
  );
}

export default function InvoicesPage() {
  const { business, userId } = useDashboard();
  return <BusinessInvoices key={`${userId}:${business.owner_id}:${business.id}`} business={business} userId={userId} />;
}

const CREATE_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function BusinessInvoices({ business, userId }: { business: Business; userId: string }) {
  const [invoices, setInvoices] = useState<Invoice[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [toastMsg, setToastMsg] = useState('');

  // Form state
  const [invoiceCurrency, setInvoiceCurrency] = useState('');
  const [defaultCurrency, setDefaultCurrency] = useState('');
  useEffect(() => { let active = true; loadCountries().then(() => {
    if (active) { const currency = getCurrencyCode((business.country_code || 'NG') as CountryCode); setDefaultCurrency(currency); setInvoiceCurrency(current => current || currency); }
  }).catch(() => {}); return () => { active = false; }; }, [business.country_code]);
  const [customerName, setCustomerName] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerEmail, setCustomerEmail] = useState('');
  const [customerAddress, setCustomerAddress] = useState('');
  const [items, setItems] = useState<FormItem[]>([{ description: '', quantity: 1, unit_price: 0 }]);
  const [invoiceTax, setInvoiceTax] = useState<ItemTaxFieldsValue>({ tax_treatment: 'inherit' });
  const [taxSettingsBusinessId, setTaxSettingsBusinessId] = useState<string | null>(null);
  const [taxSettingsError, setTaxSettingsError] = useState('');
  const [taxSettingsRetry, setTaxSettingsRetry] = useState(0);
  const [businessTax, setBusinessTax] = useState<MerchantTaxConfig>({ enabled: false, label: 'Tax', rateBps: 0, priceMode: 'exclusive' });
  const [discountType, setDiscountType] = useState<'flat' | 'percent'>('flat');
  const [discountValue, setDiscountValue] = useState(0);
  const [dueDate, setDueDate] = useState('');
  const [isRecurring, setIsRecurring] = useState(false);
  const [recurringFrequency, setRecurringFrequency] = useState('monthly');
  const [recurringEndDate, setRecurringEndDate] = useState('');
  const [notes, setNotes] = useState('');
  const [terms, setTerms] = useState('');
  const [saving, setSaving] = useState(false);
  const saveFlight = useRef(false);
  const mounted = useRef(true);
  const createIntent = useRef<{ key: string; body?: string } | null>(null);
  const [createRecovery, setCreateRecovery] = useState<'checking' | 'unconfirmed' | null>(null);
  const intentStorage = `waaiio:invoice-create:${userId}:${business.id}`;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  function pendingCreateKey(): string | null {
    if (createIntent.current) return createIntent.current.key;
    try {
      const key = sessionStorage.getItem(intentStorage);
      return key && CREATE_KEY.test(key) ? key : null;
    } catch { return null; }
  }

  function rememberCreate(key: string, body?: string) {
    createIntent.current = { key, body };
    try { sessionStorage.setItem(intentStorage, key); } catch { /* current form retains its key */ }
  }

  function clearCreate(key: string) {
    if (createIntent.current?.key === key) createIntent.current = null;
    try { if (sessionStorage.getItem(intentStorage) === key) sessionStorage.removeItem(intentStorage); } catch { /* no persisted key */ }
  }

  function confirmedCreate(payload: unknown, key: string) {
    if (!payload || typeof payload !== 'object') return false;
    const data = payload as Record<string, unknown>;
    return data.creation_request_id === key && data.creation_outcome === 'created'
      && typeof data.id === 'string' && CREATE_KEY.test(data.id) && data.business_id === business.id
      && typeof data.reference_code === 'string' && !!data.reference_code && typeof data.replayed === 'boolean';
  }

  // Send modal state
  const [sendModalInvoice, setSendModalInvoice] = useState<Invoice | null>(null);
  const [sendChannel, setSendChannel] = useState<'whatsapp' | 'email'>('whatsapp');

  // Mark paid modal
  const [markPaidInvoice, setMarkPaidInvoice] = useState<Invoice | null>(null);
  const [markPaidMethod, setMarkPaidMethod] = useState('cash');
  const [markPaidNote, setMarkPaidNote] = useState('');
  const [markingPaid, setMarkingPaid] = useState(false);

  // Cancel confirm
  const [cancelConfirmId, setCancelConfirmId] = useState<string | null>(null);

  // Bulk selection
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const toggleSelect = (id: string) => setSelectedIds(prev => { const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next; });
  const toggleAll = () => setSelectedIds(prev => prev.size === pageItems.length ? new Set() : new Set(pageItems.map(i => i.id)));
  const [bulkSending, setBulkSending] = useState(false);

  // Search, date range, pagination
  const [search, setSearch] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [page, setPage] = useState(1);
  const perPage = 20;

  const filtered = useMemo(() => {
    let r = invoices;
    if (search) {
      const q = search.toLowerCase();
      r = r.filter(inv =>
        inv.customer_name?.toLowerCase().includes(q) ||
        inv.reference_code?.toLowerCase().includes(q) ||
        String(inv.total_amount).includes(q)
      );
    }
    if (dateFrom) r = r.filter(inv => inv.created_at >= dateFrom);
    if (dateTo) r = r.filter(inv => inv.created_at <= dateTo + 'T23:59:59');
    return r;
  }, [invoices, search, dateFrom, dateTo]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
  const { sorted, sortProps } = useTableSort(filtered, {
    invoice: (inv: Invoice) => inv.reference_code,
    customer: inv => inv.customer_name,
    amount: inv => sortNumber(inv.total_amount),
    status: inv => inv.status,
    due: inv => sortTime(inv.due_date),
  }, { onSortChange: () => setPage(1) });
  const pageItems = sorted.slice((page - 1) * perPage, page * perPage);

  // Reset page on filter change
  useEffect(() => { setPage(1); }, [search, dateFrom, dateTo, statusFilter]);

  const supabase = useMemo(() => createClient(), []);

  const loadInvoices = useCallback(async () => {
    setError(false);
    try {
      const res = await fetch(`/api/invoices?business_id=${business.id}&status=${statusFilter}`);
      if (res.ok) {
        const data = await res.json();
        setInvoices(data.invoices || []);
      }
    } catch (err) {
      console.error('[INVOICES] Failed to load data:', err);
      setError(true);
    }
    setLoading(false);
  }, [business.id, statusFilter]);

  useEffect(() => {
    setLoading(true);
    loadInvoices();
  }, [loadInvoices]);

  function resetForm() {
    setInvoiceCurrency(defaultCurrency);
    setCustomerName('');
    setCustomerPhone('');
    setCustomerEmail('');
    setCustomerAddress('');
    setItems([{ description: '', quantity: 1, unit_price: 0 }]);
    setInvoiceTax({ tax_treatment: 'inherit' });
    setDiscountType('flat');
    setDiscountValue(0);
    setDueDate('');
    setNotes('');
    setTerms('');
    setEditingId(null);
  }

  async function openCreate() {
    if (saveFlight.current) return;
    const key = pendingCreateKey();
    if (!createIntent.current?.body) {
      resetForm();
      if (key) rememberCreate(key);
    } else if (editingId) resetForm();
    setShowForm(true);
    setCreateRecovery(key ? 'checking' : null);
    if (!key) return;
    saveFlight.current = true;
    try {
      const res = await fetch(`/api/invoices?business_id=${business.id}&creation_request_id=${key}`, { cache: 'no-store' });
      const data = await res.json();
      if (res.ok && confirmedCreate(data, key)) {
        clearCreate(key);
        if (!mounted.current) return;
        setCreateRecovery(null); setShowForm(false); resetForm();
        toast(`Previous invoice ${data.reference_code} was saved.`);
        await loadInvoices();
        return;
      }
      if (res.ok && data?.creation_request_id === key && data.creation_outcome === 'validation_rejected') {
        clearCreate(key);
        if (mounted.current) { setCreateRecovery(null); toast('Previous invoice was not created. You may correct the details.'); }
        return;
      }
      if (mounted.current) setCreateRecovery('unconfirmed');
    } catch { if (mounted.current) setCreateRecovery('unconfirmed'); }
    finally { saveFlight.current = false; }
  }

  function closeForm() {
    if (saveFlight.current) return;
    setShowForm(false);
    if (!createIntent.current?.body || editingId) resetForm();
  }

  function startSeparateInvoice() {
    if (saveFlight.current || !confirm('The previous invoice may have been saved. Check your invoices before starting a separate invoice. Continue with a separate invoice?')) return;
    const key = pendingCreateKey();
    if (key) clearCreate(key);
    resetForm();
    setCreateRecovery(null);
  }

  function openEdit(inv: Invoice) {
    if (saveFlight.current) return;
    if (inv.tax_terms_locked_at) { toast('Amounts are locked for sending. Create a new invoice to revise them.'); return; }
    setCreateRecovery(null);
    setEditingId(inv.id);
    setInvoiceCurrency(inv.currency);
    setCustomerName(inv.customer_name);
    setCustomerPhone(inv.customer_phone || '');
    setCustomerEmail(inv.customer_email || '');
    setCustomerAddress(inv.customer_address || '');
    setItems(
      inv.invoice_items
        .sort((a, b) => a.sort_order - b.sort_order)
        .map(i => ({ ...i }))
    );
    const cfg = inv.metadata?.tax_config;
    setInvoiceTax(cfg?.enabled || inv.tax_rate > 0 ? { tax_treatment: 'override', tax_label: cfg?.label || 'Tax', tax_rate_bps: cfg?.rateBps ?? parseTaxPercent(String(inv.tax_rate)), tax_price_mode: cfg?.priceMode || 'exclusive' } : { tax_treatment: 'inherit' });
    setDiscountType((inv.discount_type as 'flat' | 'percent') || 'flat');
    setDiscountValue(inv.discount_value);
    setDueDate(inv.due_date || '');
    setNotes(inv.notes || '');
    setTerms(inv.terms || '');
    setShowForm(true);
  }

  useEffect(() => {
    const controller = new AbortController();
    setTaxSettingsBusinessId(null); setTaxSettingsError('');
    fetch(`/api/businesses/${business.id}/tax-settings`, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('Unable to load business tax settings. Retry before using the business default.');
      const { settings } = await response.json();
      if (!settings || typeof settings.enabled !== 'boolean') throw new Error('Invalid business tax settings. Please retry.');
      const config = { enabled: settings.enabled, label: settings.label, rateBps: settings.rate_bps, priceMode: settings.price_mode };
      validateTaxRule(config);
      if (!controller.signal.aborted) { setBusinessTax(config); setTaxSettingsBusinessId(business.id); }
    }).catch(error => { if (!controller.signal.aborted) setTaxSettingsError(error instanceof Error ? error.message : 'Unable to load tax settings'); });
    return () => controller.abort();
  }, [business.id, taxSettingsRetry]);
  const effectiveTax: MerchantTaxConfig = invoiceTax.tax_treatment === 'override'
    ? { enabled: true, label: invoiceTax.tax_label || 'Tax', rateBps: invoiceTax.tax_rate_bps ?? 0, priceMode: invoiceTax.tax_price_mode || 'exclusive' }
    : invoiceTax.tax_treatment === 'exempt' ? { ...businessTax, enabled: false } : businessTax;
  const legacyCurrency = !!invoiceCurrency && !['NGN','USD','GBP','CAD'].includes(invoiceCurrency);
  const taxSettingsReady = taxSettingsBusinessId === business.id;
  const inheritedTaxUnresolved = !legacyCurrency && (invoiceTax.tax_treatment ?? 'inherit') === 'inherit' && !taxSettingsReady;
  let legacyPreview: ReturnType<typeof previewLegacyInvoice> | undefined;
  let preview: TaxSnapshot | undefined;
  try { if (legacyCurrency) legacyPreview = previewLegacyInvoice(items, (invoiceTax.tax_rate_bps ?? 0) / 100, discountType, discountValue); else if (!inheritedTaxUnresolved) preview = previewInvoiceTax(effectiveTax, invoiceCurrency, items, discountType, discountValue); } catch { /* incomplete form */ }
  const subtotal = preview ? preview.netAmount / 100 : legacyPreview?.subtotal ?? 0;
  const taxAmount = preview ? preview.taxAmount / 100 : legacyPreview?.taxAmount ?? 0;
  const discountAmount = preview ? preview.discountAmount / 100 : legacyPreview?.discountAmount ?? 0;
  const totalAmount = preview ? preview.grossAmount / 100 : legacyPreview?.totalAmount ?? 0;

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (saveFlight.current) return;
    const originalBody = !editingId ? createIntent.current?.body : undefined;
    if (!originalBody && (!customerName || items.length === 0 || !items[0].description || inheritedTaxUnresolved)) return;
    if (!originalBody && legacyCurrency && !Number.isFinite(invoiceTax.tax_rate_bps ?? 0)) { toast('Enter a valid tax rate with at most four decimal places.'); return; }

    saveFlight.current = true;
    setSaving(true);
    let key: string | null = null;
    try {
      const body = {
        business_id: business.id,
        currency: invoiceCurrency || undefined,
        customer_name: customerName,
        customer_phone: customerPhone || undefined,
        customer_email: customerEmail || undefined,
        customer_address: customerAddress || undefined,
        items: items.filter(i => i.description),
        ...(legacyCurrency ? { tax_rate: (invoiceTax.tax_rate_bps ?? 0) / 100 } : { tax_version: 1,
          ...(invoiceTax.tax_treatment !== 'inherit' ? { tax_config: effectiveTax } : {}) }),
        discount_type: discountValue > 0 ? discountType : null,
        discount_value: discountValue,
        due_date: dueDate || undefined,
        is_recurring: isRecurring,
        recurring_frequency: isRecurring ? recurringFrequency : undefined,
        recurring_next_date: isRecurring && dueDate ? dueDate : undefined,
        recurring_end_date: isRecurring && recurringEndDate ? recurringEndDate : undefined,
        notes: notes || undefined,
        terms: terms || undefined,
      };

      const serialized = originalBody ?? JSON.stringify(body);
      if (!editingId) {
        key = pendingCreateKey() ?? crypto.randomUUID();
        rememberCreate(key, serialized);
      }
      const res = editingId
        ? await fetch(`/api/invoices/${editingId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          })
        : await fetch('/api/invoices', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key! },
            body: serialized,
          });

      if (key) {
        const result = await res.json();
        if (res.ok && confirmedCreate(result, key)) {
          clearCreate(key);
          if (!mounted.current) return;
          setCreateRecovery(null); setShowForm(false); resetForm();
          toast(result.replayed ? 'Invoice already saved' : 'Invoice created');
          await loadInvoices();
        } else if (res.status === 400 && result?.creation_request_id === key && result.creation_outcome === 'validation_rejected') {
          clearCreate(key);
          if (mounted.current) { setCreateRecovery(null); toast(result.error || 'Correct the invoice details before creating a new invoice.'); }
        } else if (mounted.current) {
          setCreateRecovery('unconfirmed');
          if (res.status === 429 && typeof result?.error === 'string') toast(result.error);
        }
      } else if (mounted.current) {
        if (res.ok) { setShowForm(false); resetForm(); await loadInvoices(); toast('Invoice updated'); }
        else { const result = await res.json(); toast(result.error || 'Unable to save invoice'); }
      }
    } catch {
      if (!key) console.error('Invoice save failed');
      if (mounted.current) {
        if (key) setCreateRecovery('unconfirmed');
        else toast('Unable to save invoice');
      }
    } finally {
      saveFlight.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  async function handleSend() {
    if (!sendModalInvoice) return;
    setSending(true);
    try {
      const res = await fetch('/api/invoices/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoice_id: sendModalInvoice.id, channel: sendChannel, expected_tax_snapshot: sendModalInvoice.tax_snapshot ?? null }),
      });
      const data = await res.json();
      if (data?.wa_delivery_uncertain === true) {
        toast('Invoice delivery is uncertain. Check with the recipient before resending.');
      } else if (res.status >= 500 || res.ok && typeof data?.success !== 'boolean') {
        toast('Invoice delivery could not be confirmed. Check with the recipient before resending.');
      } else if (res.ok && data?.success === true) {
        setSendModalInvoice(null);
        await loadInvoices();
        toast(data.persistence_warning
          ? 'Invoice was accepted for delivery, but some status details could not be saved. Check it before resending.'
          : 'Invoice sent');
      } else {
        toast(data?.error || 'Failed to send invoice');
      }
    } catch {
      toast('Invoice delivery could not be confirmed. Check with the recipient before resending.');
    } finally {
      setSending(false);
    }
  }

  async function handleMarkPaid() {
    if (!markPaidInvoice) return;
    setMarkingPaid(true);
    try {
      const res = await fetch(`/api/invoices/${markPaidInvoice.id}/mark-paid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payment_method: markPaidMethod, note: markPaidNote || undefined }),
      });
      if (res.ok) {
        setMarkPaidInvoice(null);
        setMarkPaidMethod('cash');
        setMarkPaidNote('');
        await loadInvoices();
        toast('Marked as paid');
      }
    } catch (err) {
      console.error('Mark paid failed:', err);
    } finally {
      setMarkingPaid(false);
    }
  }

  async function handleCancel(id: string) {
    try {
      await fetch(`/api/invoices/${id}`, { method: 'DELETE' });
      setCancelConfirmId(null);
      await loadInvoices();
      toast('Invoice cancelled');
    } catch (err) {
      console.error('Cancel failed:', err);
    }
  }

  function toast(msg: string) {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(''), 3000);
  }

  const statusTabs: { key: StatusFilter; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'draft', label: 'Draft' },
    { key: 'sent', label: 'Sent' },
    { key: 'paid', label: 'Paid' },
    { key: 'overdue', label: 'Overdue' },
  ];

  const submittedCreate = !editingId ? createIntent.current?.body : undefined;
  const priorDetails = submittedCreate ? JSON.parse(submittedCreate) as { customer_name: string; currency?: string; items: FormItem[] } : null;

  return (
    <div className="mx-auto max-w-5xl px-4 py-8">
      {error && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          Something went wrong loading data. <button onClick={() => { setError(false); loadInvoices(); }} className="font-medium underline">Try again</button>
        </div>
      )}
      {/* Header */}
      <div className="mb-6 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Invoices</h1>
          <p className="mt-1 text-sm text-gray-500">Create and send invoices to customers</p>
        </div>
        <button
          onClick={openCreate}
          className="rounded-lg bg-brand px-4 py-2.5 text-sm font-medium text-white transition hover:opacity-90"
        >
          New Invoice
        </button>
      </div>

      <PageHelp
        pageKey="invoices"
        title="Invoices"
        description="Create an invoice and send it to a customer on WhatsApp or by email; they get a link to pay. Invoices can repeat weekly, monthly or yearly. Click New Invoice to start."
      />

      {/* Status filter tabs */}
      <div className="mb-6 flex gap-1 rounded-lg border border-gray-200 bg-gray-50 p-1">
        {statusTabs.map(tab => (
          <button
            key={tab.key}
            onClick={() => setStatusFilter(tab.key)}
            className={`flex-1 rounded-md px-3 py-1.5 text-xs font-medium transition ${
              statusFilter === tab.key
                ? 'bg-white text-gray-900 shadow-sm'
                : 'text-gray-500 hover:text-gray-700'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Search, Date Range & CSV */}
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <svg aria-hidden="true" className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" /></svg>
          <input
            type="text"
            placeholder="Search by name, reference, amount..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full rounded-lg border border-gray-200 py-2 pl-10 pr-3 text-sm outline-none focus:border-brand"
          />
        </div>
        <div className="flex items-center gap-2">
          <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand" />
          <span className="text-xs text-gray-400">to</span>
          <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand" />
        </div>
        <CsvExportButton
          data={filtered.map(inv => ({
            Reference: inv.reference_code,
            Customer: inv.customer_name,
            Amount: inv.total_amount,
            Status: inv.status,
            'Issue Date': inv.issue_date,
            'Due Date': inv.due_date || '',
          }))}
          filename={`invoices-${new Date().toISOString().slice(0, 10)}`}
        />
      </div>

      {/* Stats */}
      {!loading && invoices.length > 0 && (() => {
        // Stats are based on ALL invoices (not filtered)
        const stats = [
          { label: 'Total', value: invoices.length, color: 'bg-blue-50 text-blue-700' },
          { label: 'Draft', value: invoices.filter(i => i.status === 'draft').length, color: 'bg-gray-50 text-gray-600' },
          { label: 'Sent', value: invoices.filter(i => ['sent', 'viewed'].includes(i.status)).length, color: 'bg-blue-50 text-blue-700' },
          { label: 'Paid', value: invoices.filter(i => i.status === 'paid').length, color: 'bg-green-50 text-green-700' },
        ];
        return statusFilter === 'all' ? (
          <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {stats.map(s => (
              <div key={s.label} className={`rounded-xl border border-gray-200 p-4 ${s.color}`}>
                <p className="text-2xl font-bold">{s.value}</p>
                <p className="text-xs font-medium opacity-70">{s.label}</p>
              </div>
            ))}
          </div>
        ) : null;
      })()}

      {/* Invoice list */}
      {loading ? (
        <div className="py-20 text-center text-gray-400">Loading invoices...</div>
      ) : invoices.length === 0 ? (
        <EmptyState
          icon="🧾"
          title="No invoices yet"
          description="Create and send professional invoices via WhatsApp. Customers can pay with one click."
          actionLabel="Create your first invoice"
          onAction={openCreate}
        />
      ) : filtered.length === 0 ? (
        <div className="rounded-xl border border-dashed border-gray-200 py-12 text-center">
          <p className="text-gray-500">No invoices match your filters</p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-gray-200 bg-white">
          <table className="min-w-full divide-y divide-gray-200">
            <thead className="bg-gray-50">
              <tr>
                <th scope="col" className="px-4 py-3"><input type="checkbox" checked={selectedIds.size === pageItems.length && pageItems.length > 0} onChange={toggleAll} className="h-4 w-4 rounded border-gray-300" /></th>
                <SortableTh {...sortProps('invoice')} scope="col" className="px-4 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-500">Invoice</SortableTh>
                <SortableTh {...sortProps('customer')} scope="col" className="px-4 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-500">Customer</SortableTh>
                <SortableTh {...sortProps('amount')} scope="col" className="px-4 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-500">Amount</SortableTh>
                <SortableTh {...sortProps('status')} scope="col" className="px-4 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-500">Status</SortableTh>
                <SortableTh {...sortProps('due')} scope="col" className="px-4 py-3 text-left text-xs font-medium uppercase tracking-wider text-gray-500">Due</SortableTh>
                <th scope="col" className="px-4 py-3 text-right text-xs font-medium uppercase tracking-wider text-gray-500">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200">
              {pageItems.map(inv => (
                <tr key={inv.id} className={`hover:bg-gray-50 ${selectedIds.has(inv.id) ? 'bg-brand-50/30' : ''}`}>
                  <td className="whitespace-nowrap px-4 py-3"><input type="checkbox" checked={selectedIds.has(inv.id)} onChange={() => toggleSelect(inv.id)} className="h-4 w-4 rounded border-gray-300" /></td>
                  <td className="whitespace-nowrap px-4 py-3">
                    <p className="text-sm font-medium text-gray-900">{inv.reference_code}</p>
                    <p className="text-xs text-gray-400">{new Date(inv.created_at).toLocaleDateString()}</p>
                  </td>
                  <td className="whitespace-nowrap px-4 py-3">
                    <p className="text-sm text-gray-700">{inv.customer_name}</p>
                    <p className="text-xs text-gray-400">{inv.customer_phone || inv.customer_email || ''}</p>
                  </td>
                  <td className="whitespace-nowrap px-4 py-3">
                    <p className="text-sm font-medium text-gray-900">{formatAmount(inv.total_amount, inv.currency)}</p>
                  </td>
                  <td className="whitespace-nowrap px-4 py-3">
                    {getStatusBadge(inv.status)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-sm text-gray-500">
                    {inv.due_date ? formatCalendarDate(inv.due_date) : '—'}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-right">
                    <div className="flex items-center justify-end gap-2">
                      {inv.status === 'draft' && !inv.tax_terms_locked_at && (
                        <button
                          onClick={() => openEdit(inv)}
                          className="text-sm font-medium text-gray-600 hover:underline"
                        >
                          Edit
                        </button>
                      )}
                      {inv.status === 'draft' && (
                        <button
                          onClick={() => setSendModalInvoice(inv)}
                          className="text-sm font-medium text-brand hover:underline"
                        >
                          Send
                        </button>
                      )}
                      {['sent', 'viewed', 'overdue'].includes(inv.status) && (
                        <>
                          <button
                            onClick={() => setSendModalInvoice(inv)}
                            className="text-sm font-medium text-brand hover:underline"
                          >
                            Resend
                          </button>
                          <button
                            onClick={() => setMarkPaidInvoice(inv)}
                            className="text-sm font-medium text-green-600 hover:underline"
                          >
                            Mark Paid
                          </button>
                        </>
                      )}
                      <a
                        href={`/api/invoices/pdf/${inv.id}`}
                        className="text-sm font-medium text-gray-500 hover:underline"
                      >
                        PDF
                      </a>
                      {inv.status !== 'paid' && inv.status !== 'cancelled' && (
                        <button
                          onClick={() => setCancelConfirmId(inv.id)}
                          className="text-sm font-medium text-red-500 hover:underline"
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Bulk Action Bar */}
      {selectedIds.size > 0 && (
        <div className="mt-4 flex items-center gap-3 rounded-xl border border-brand/20 bg-brand-50 p-3">
          <span className="text-sm font-medium text-gray-700">{selectedIds.size} selected</span>
          <button
            disabled={bulkSending}
            onClick={async () => {
              setBulkSending(true);
              const drafts = invoices.filter(inv => selectedIds.has(inv.id) && inv.status === 'draft');
              let accepted = 0;
              let uncertain = 0;
              try {
                for (const inv of drafts) {
                  try {
                    const response = await fetch('/api/invoices/send', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ invoice_id: inv.id, business_id: business.id, channel: 'whatsapp', expected_tax_snapshot: inv.tax_snapshot ?? null }),
                    });
                    const data = await response.json();
                    if (data?.wa_delivery_uncertain === true) uncertain++;
                    else if (response.ok && data?.success === true) accepted++;
                    else if (response.status >= 500 || response.ok && typeof data?.success !== 'boolean') uncertain++;
                  } catch {
                    // A failed response read does not prove the merchant's message was never accepted.
                    uncertain++;
                  }
                }
                await loadInvoices();
                toast(`Sent ${accepted} of ${drafts.length} invoices.${uncertain ? ` ${uncertain} unconfirmed. Check with recipients before resending.` : ''}${accepted + uncertain < drafts.length ? ' Review remaining drafts.' : ''}`);
              } finally {
                setBulkSending(false);
                setSelectedIds(new Set());
              }
            }}
            className="rounded-lg bg-brand px-3 py-1.5 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {bulkSending ? 'Sending...' : 'Send All'}
          </button>
          <button
            onClick={() => {
              for (const id of selectedIds) {
                window.open(`/api/invoices/pdf/${id}`, '_blank');
              }
            }}
            className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
          >
            Download PDFs
          </button>
          <button
            onClick={() => setSelectedIds(new Set())}
            className="text-xs text-gray-500 hover:text-gray-700"
          >
            Clear
          </button>
        </div>
      )}

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-between text-sm">
          <button
            onClick={() => setPage(p => Math.max(1, p - 1))}
            disabled={page === 1}
            className="rounded-lg border border-gray-300 px-3 py-1.5 text-gray-600 transition hover:bg-gray-50 disabled:opacity-50"
          >
            Previous
          </button>
          <span className="text-gray-500">Page {page} of {totalPages}</span>
          <button
            onClick={() => setPage(p => Math.min(totalPages, p + 1))}
            disabled={page === totalPages}
            className="rounded-lg border border-gray-300 px-3 py-1.5 text-gray-600 transition hover:bg-gray-50 disabled:opacity-50"
          >
            Next
          </button>
        </div>
      )}

      {/* Create/Edit Form Modal */}
      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="mx-4 max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl bg-white p-6 shadow-xl">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg font-bold text-gray-900">
                {editingId ? 'Edit Invoice' : 'New Invoice'}
              </h2>
              <button type="button" aria-label="Close invoice form" disabled={saving || createRecovery === 'checking'} onClick={closeForm} className="text-gray-400 hover:text-gray-600 disabled:opacity-50">
                <svg aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <form onSubmit={handleSave} className="space-y-4">
              {!editingId && createRecovery && <div role="status" className="rounded border border-amber-200 bg-amber-50 p-3 text-sm">
                {createRecovery === 'checking' ? 'Checking your previous invoice…' : <>
                  The previous invoice creation is unconfirmed. {createIntent.current?.body ? 'Retry the original submitted details' : 'Re-enter the same submitted details and retry'} or check your invoices.
                  <button type="button" disabled={saving} onClick={startSeparateInvoice} className="mt-2 block font-medium text-brand">Start a separate invoice</button>
                </>}
              </div>}
              {/* ph-no-capture: analytics must never record a customer's name or address. */}
              {priorDetails ? <div className="ph-no-capture rounded border border-gray-200 p-3 text-sm">
                <p className="font-semibold">Previous submission</p>
                <p>{priorDetails.customer_name}</p>
                <ul className="mt-1 list-inside list-disc">{priorDetails.items.map((item, index) => <li key={index}>{item.quantity} × {item.description}</li>)}</ul>
                {priorDetails.currency && <p>{priorDetails.currency}</p>}
                <p className="mt-1 text-gray-500">Retry uses the original submitted details, including prices, tax, discounts and terms.</p>
              </div> : <fieldset disabled={saving || createRecovery === 'checking'} className="space-y-4">
              {/* Customer */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-sm font-medium text-gray-700">Customer Name *</label>
                  <input
                    type="text"
                    value={customerName}
                    onChange={e => setCustomerName(e.target.value)}
                    required
                    placeholder="e.g. John Doe"
                    className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Phone</label>
                  <PhoneInput
                    value={customerPhone}
                    onChange={setCustomerPhone}
                    countryCode={(business.country_code || 'US') as CountryCode}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700">Email</label>
                  <input
                    type="email"
                    value={customerEmail}
                    onChange={e => setCustomerEmail(e.target.value)}
                    placeholder="john@example.com"
                    className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                  />
                </div>
                <div className="col-span-2">
                  <label className="block text-sm font-medium text-gray-700">Address</label>
                  <PlacesAutocomplete
                    value={customerAddress}
                    onChange={value => setCustomerAddress(value)}
                    placeholder="Customer address"
                    className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                  />
                </div>
              </div>

              {/* Line items */}
              <div>
                <label className="mb-2 block text-sm font-medium text-gray-700">Line Items</label>
                <div className="space-y-2">
                  {items.map((item, i) => (
                    <div key={i} className="space-y-2"><div className="flex items-start gap-2">
                      <input
                        type="text"
                        value={item.description}
                        onChange={e => setItems(prev => prev.map((x, j) => j === i ? { ...x, description: e.target.value } : x))}
                        placeholder="Description"
                        required
                        className="flex-1 rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                      />
                      <input
                        type="number"
                        min="0.001" step="any"
                        value={item.quantity}
                        onFocus={e => e.target.select()}
                        onChange={e => setItems(prev => prev.map((x, j) => j === i ? { ...x, quantity: parseFloat(e.target.value) || 1 } : x))}
                        className="w-16 rounded-lg border border-gray-300 px-2 py-2 text-center text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                        placeholder="Qty"
                      />
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={item.unit_price || ''}
                        onChange={e => setItems(prev => prev.map((x, j) => j === i ? { ...x, unit_price: parseFloat(e.target.value) || 0 } : x))}
                        className="w-28 rounded-lg border border-gray-300 px-2 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                        placeholder="Price"
                      />
                      <span className="flex items-center py-2 text-sm font-medium text-gray-500 min-w-[60px] text-right">
                        {((item.quantity || 1) * (item.unit_price || 0)).toLocaleString()}
                      </span>
                      {items.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setItems(prev => prev.filter((_, j) => j !== i))}
                          className="py-2 text-red-400 hover:text-red-600"
                        >
                          <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                          </svg>
                        </button>
                      )}
                    </div>{!legacyCurrency && <ItemTaxFields value={item} onChange={tax => setItems(rows => rows.map((row, j) => j === i ? { ...row, ...tax } : row))} />}</div>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setItems(prev => [...prev, { description: '', quantity: 1, unit_price: 0 }])}
                  className="mt-2 text-sm font-medium text-brand hover:underline"
                >
                  + Add Item
                </button>
              </div>

              {/* Tax & Discount */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>{legacyCurrency ? <label className="text-sm">Tax rate (%)<TaxRateInput aria-label="Invoice tax rate (%)" className="mt-1 w-full rounded border p-2" rateBps={invoiceTax.tax_rate_bps ?? 0} onRateChange={rate => setInvoiceTax({ tax_treatment: 'override', tax_rate_bps: rate })} /></label> : <ItemTaxFields value={invoiceTax} onChange={setInvoiceTax} />}
                  <p className="mt-1 text-xs text-gray-500" hidden={legacyCurrency || !taxSettingsReady}>Business default: {businessTax.enabled ? `${businessTax.label} ${businessTax.rateBps / 100}% (${businessTax.priceMode})` : 'Tax off'}</p>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700">Discount Type</label>
                  <select
                    value={discountType}
                    onChange={e => setDiscountType(e.target.value as 'flat' | 'percent')}
                    className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                  >
                    <option value="flat">Flat</option>
                    <option value="percent">Percent</option>
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700">
                    Discount {discountType === 'percent' ? '(%)' : 'Amount'}
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={discountValue || ''}
                    onChange={e => setDiscountValue(parseFloat(e.target.value) || 0)}
                    className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                  />
                </div>
              </div>

              {/* Due date */}
              <div>
                <label className="block text-sm font-medium text-gray-700">Due Date</label>
                <input
                  type="date"
                  value={dueDate}
                  onChange={e => setDueDate(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                />
              </div>

              {/* Recurring */}
              <div className="rounded-lg border border-gray-200 p-4">
                <label className="flex items-center gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isRecurring}
                    onChange={e => setIsRecurring(e.target.checked)}
                    className="h-4 w-4 rounded border-gray-300 text-brand focus:ring-brand"
                  />
                  <div>
                    <span className="text-sm font-medium text-gray-900">Recurring Invoice</span>
                    <p className="text-xs text-gray-500">Automatically re-send this invoice on a schedule</p>
                  </div>
                </label>
                {isRecurring && (
                  <div className="mt-4 grid gap-4 sm:grid-cols-2">
                    <div>
                      <label className="block text-sm font-medium text-gray-700">Frequency</label>
                      <select
                        value={recurringFrequency}
                        onChange={e => setRecurringFrequency(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none"
                      >
                        <option value="weekly">Weekly</option>
                        <option value="biweekly">Every 2 Weeks</option>
                        <option value="monthly">Monthly</option>
                        <option value="quarterly">Quarterly</option>
                        <option value="yearly">Yearly</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700">End Date (optional)</label>
                      <input
                        type="date"
                        value={recurringEndDate}
                        onChange={e => setRecurringEndDate(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none"
                      />
                      <p className="mt-1 text-xs text-gray-400">Leave empty to repeat indefinitely</p>
                    </div>
                  </div>
                )}
              </div>

              {/* Notes & Terms */}
              <div>
                <label className="block text-sm font-medium text-gray-700">Notes</label>
                <textarea
                  value={notes}
                  onChange={e => setNotes(e.target.value)}
                  rows={2}
                  placeholder="Additional notes..."
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700">Terms</label>
                <textarea
                  value={terms}
                  onChange={e => setTerms(e.target.value)}
                  rows={2}
                  placeholder="Payment terms..."
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                />
              </div>

              {inheritedTaxUnresolved && <div className="rounded border p-3 text-sm">
                {taxSettingsError ? <><p role="alert">{taxSettingsError}</p><button type="button" onClick={() => setTaxSettingsRetry(value => value + 1)}>Retry tax settings</button></>
                  : <p role="status">Loading business tax settings…</p>}
              </div>}
              {/* Draft preview; save confirms the authoritative totals before dispatch. */}
              {!inheritedTaxUnresolved && <div className="rounded-lg border border-gray-200 bg-gray-50 p-4">
                <p className="mb-2 text-xs text-gray-500">Preview. Save the draft to review confirmed totals before sending.</p>
                <div className="flex justify-between text-sm">
                  <span className="text-gray-500">{legacyCurrency ? 'Subtotal' : 'Before tax (after discounts)'}</span>
                  <span className="text-gray-700">{subtotal.toLocaleString()}</span>
                </div>
                {(preview || legacyPreview) && (
                  <div className="mt-1 flex justify-between text-sm">
                    <span className="text-gray-500">Tax</span>
                    <span className="text-gray-700">{taxAmount.toLocaleString()}</span>
                  </div>
                )}
                {discountAmount > 0 && (
                  <div className="mt-1 flex justify-between text-sm">
                    <span className="text-gray-500">Discount</span>
                    <span className="text-red-500">{legacyCurrency ? `-${discountAmount.toLocaleString()}` : `${discountAmount.toLocaleString()} already applied`}</span>
                  </div>
                )}
                <div className="mt-2 flex justify-between border-t border-gray-200 pt-2 text-sm font-bold">
                  <span className="text-gray-700">Total</span>
                  <span className="text-gray-900">{totalAmount.toLocaleString()}</span>
                </div>
              </div>}

              </fieldset>}
              {/* Actions */}
              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  onClick={closeForm}
                  disabled={saving || createRecovery === 'checking'}
                  className="flex-1 rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving || createRecovery === 'checking' || (!submittedCreate && (inheritedTaxUnresolved || !customerName || !items[0]?.description))}
                  className="flex-1 rounded-lg bg-brand px-4 py-2.5 text-sm font-medium text-white transition hover:opacity-90 disabled:opacity-50"
                >
                  {saving ? 'Saving...' : editingId ? 'Update Invoice' : createRecovery === 'unconfirmed' ? 'Retry invoice creation' : 'Create Invoice'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Send Modal */}
      {sendModalInvoice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="mx-4 w-full max-w-sm rounded-xl bg-white p-6 shadow-xl">
            <h2 className="text-lg font-bold text-gray-900">Send Invoice</h2>
            <p className="mt-1 text-sm text-gray-500">
              Send {sendModalInvoice.reference_code} to {sendModalInvoice.customer_name}
            </p>

            {sendModalInvoice.tax_terms_locked_at && <p className="mt-2 text-xs text-gray-500">Amounts are locked for sending. You can retry delivery; create a new invoice to revise the amounts.</p>}
            <div className="mt-3 rounded border p-3 text-sm">
              {sendModalInvoice.tax_snapshot && <p>Tax: {formatAmount(sendModalInvoice.tax_snapshot.taxAmount / 100, sendModalInvoice.currency)}</p>}
              <p className="font-semibold">Customer total: {formatAmount(sendModalInvoice.total_amount, sendModalInvoice.currency)}</p>
            </div>
            <div className="mt-3 rounded-lg bg-amber-50 border border-amber-200 p-2.5">
              <p className="text-xs text-amber-700">WhatsApp delivery requires the customer to have messaged your bot first. Use email for new contacts.</p>
            </div>

            {!(business as any).logo_url && (
              <div className="mt-2 rounded-lg bg-blue-50 border border-blue-200 p-2.5">
                <p className="text-xs text-blue-700">
                  Add your logo to invoices! <a href="/dashboard/settings" className="font-semibold underline">Go to Settings</a> to upload your business logo.
                </p>
              </div>
            )}

            <div className="mt-4 space-y-2">
              <p className="text-sm font-medium text-gray-700">Send via:</p>
              {(['whatsapp', 'email'] as const).map(ch => (
                <label key={ch} className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="radio"
                    name="channel"
                    checked={sendChannel === ch}
                    onChange={() => setSendChannel(ch)}
                    className="h-4 w-4 border-gray-300 text-brand focus:ring-brand"
                  />
                  <span className="text-sm text-gray-700 capitalize">
                    {ch}
                    {ch === 'whatsapp' && !sendModalInvoice.customer_phone && ' (no phone)'}
                    {ch === 'email' && !sendModalInvoice.customer_email && ' (no email)'}
                  </span>
                </label>
              ))}
            </div>

            <div className="mt-5 flex gap-3">
              <button
                onClick={() => setSendModalInvoice(null)}
                className="flex-1 rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50"
              >
                Cancel
              </button>
              <button
                onClick={handleSend}
                disabled={sending}
                className="flex-1 rounded-lg bg-brand px-4 py-2.5 text-sm font-medium text-white transition hover:opacity-90 disabled:opacity-50"
              >
                {sending ? 'Sending...' : 'Send'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mark Paid Modal */}
      {markPaidInvoice && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="mx-4 w-full max-w-sm rounded-xl bg-white p-6 shadow-xl">
            <h2 className="text-lg font-bold text-gray-900">Mark as Paid</h2>
            <p className="mt-1 text-sm text-gray-500">
              {markPaidInvoice.reference_code} &middot; {formatAmount(markPaidInvoice.total_amount, markPaidInvoice.currency)}
            </p>

            <div className="mt-4 space-y-3">
              <div>
                <label className="block text-sm font-medium text-gray-700">Payment Method</label>
                <select
                  value={markPaidMethod}
                  onChange={e => setMarkPaidMethod(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                >
                  <option value="cash">Cash</option>
                  <option value="bank_transfer">Bank Transfer</option>
                  <option value="card">Card</option>
                  <option value="cheque">Cheque</option>
                  <option value="other">Other</option>
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700">Note (optional)</label>
                <input
                  type="text"
                  value={markPaidNote}
                  onChange={e => setMarkPaidNote(e.target.value)}
                  placeholder="e.g. Ref #12345"
                  className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
                />
              </div>
            </div>

            <div className="mt-5 flex gap-3">
              <button
                onClick={() => setMarkPaidInvoice(null)}
                className="flex-1 rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50"
              >
                Cancel
              </button>
              <button
                onClick={handleMarkPaid}
                disabled={markingPaid}
                className="flex-1 rounded-lg bg-green-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-green-700 disabled:opacity-50"
              >
                {markingPaid ? 'Saving...' : 'Confirm Payment'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Cancel Confirmation */}
      {cancelConfirmId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="mx-4 w-full max-w-sm rounded-xl bg-white p-6 shadow-xl">
            <h2 className="text-lg font-bold text-gray-900">Cancel Invoice?</h2>
            <p className="mt-2 text-sm text-gray-600">
              This will cancel the invoice. This action cannot be undone.
            </p>
            <div className="mt-5 flex gap-3">
              <button
                onClick={() => setCancelConfirmId(null)}
                className="flex-1 rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50"
              >
                Keep
              </button>
              <button
                onClick={() => handleCancel(cancelConfirmId)}
                className="flex-1 rounded-lg bg-red-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-red-700"
              >
                Cancel Invoice
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast */}
      {toastMsg && (
        <div className="fixed bottom-6 left-1/2 z-[100] -translate-x-1/2 rounded-lg bg-gray-900 px-5 py-3 text-sm text-white shadow-lg">
          {toastMsg}
        </div>
      )}
    </div>
  );
}
