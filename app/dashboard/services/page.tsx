'use client';

import { useEffect, useState, useRef } from 'react';
import Image from 'next/image';
import { useBusiness } from '@/components/dashboard/DashboardProvider';
import { createClient } from '@/lib/supabase/client';
import { Tooltip } from '@/components/dashboard/Tooltip';
import { FIELD_TOOLTIPS } from '@/lib/tooltips';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { useCategoryConfig } from '@/hooks/useCategoryConfig';
import { captureProductEvent } from '@/lib/observability/product-events';
import EmptyState from '@/components/dashboard/EmptyState';
import { PageHelp } from '@/components/dashboard/PageHelp';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { buildServicePayload, SERVICE_CATEGORY_MAX_LENGTH } from '@/lib/services/payload-builders';
import CategoryField, { findMatchingCategory } from '@/app/dashboard/products/components/CategoryField';
import { getDepositConfigurationError } from '@/lib/payments/deposit-amount-authority';
import { getLimitTier } from '@/lib/capabilities/policy';
import { ServiceIntakeSettings } from '@/components/dashboard/ServiceIntakeSettings';
import { ItemTaxFields, type ItemTaxFieldsValue } from '@/components/dashboard/ItemTaxFields';
import { parseItemTax } from '@/lib/tax/settings';
import { WhatsAppTitleHint } from '@/components/dashboard/WhatsAppTitleHint';

interface Service extends ItemTaxFieldsValue {
  id: string;
  onboarding_catalog_import_id?: string | null;
  name: string;
  description: string | null;
  category: string | null;
  price: number;
  price_is_variable: boolean;
  duration_minutes: number | null;
  buffer_minutes: number;
  deposit_amount: number;
  is_active: boolean;
  sort_order: number;
  status: 'active' | 'inactive' | 'archived';
  billing_type: 'one_time' | 'recurring';
  recurring_interval: 'weekly' | 'monthly' | 'yearly' | null;
  is_featured: boolean;
  image_url: string | null;
  cancellation_policy: string | null;
  // Scheduling availability
  available_days: string[];
  available_from: string | null;
  available_to: string | null;
  requires_staff: boolean;
  staff_ids: string[];
  allow_staff_selection: boolean;
  // Packages
  is_package: boolean;
  included_service_ids: string[];
  // Gallery
  gallery_urls: string[];
  // Feature flags (stored in metadata)
  quote_enabled: boolean;
  metadata: Record<string, unknown>;
  // Class booking
  is_class: boolean;
  class_schedule: Array<{ day: string; time: string }>;
  // Client intake form (M526, #963)
  intake_form_id: string | null;
  intake_timing: 'before_booking' | 'after_booking' | null;
  intake_frequency: 'first_booking' | 'every_booking' | null;
}

interface ServiceAddon {
  id: string;
  service_id: string | null;
  name: string;
  description: string | null;
  price: number;
  price_type: 'fixed' | 'per_unit' | 'per_hour';
  is_required: boolean;
  is_active: boolean;
  sort_order: number;
}

interface StaffMember {
  id: string;
  name: string;
  schedule: Record<string, { start?: string; end?: string }>;
}

const WEEKDAYS = [
  { key: 'monday', short: 'Mon' },
  { key: 'tuesday', short: 'Tue' },
  { key: 'wednesday', short: 'Wed' },
  { key: 'thursday', short: 'Thu' },
  { key: 'friday', short: 'Fri' },
  { key: 'saturday', short: 'Sat' },
  { key: 'sunday', short: 'Sun' },
];

type ViewMode = 'list' | 'add' | 'edit';

export default function ServicesPage() {
  const business = useBusiness();
  const country = (business.country_code || 'NG') as CountryCode;
  const { labels } = useCategoryConfig(business.category);
  const isScheduling = business.flow_type === 'scheduling';
  const curr = formatCurrency(0, country).charAt(0);
  // Same rule as the M526 database guard: Pro, Premium or an active trial.
  const intakeEntitled = getLimitTier(business.subscription_tier, business.feature_trial_ends_at) !== 'free';

  const [services, setServices] = useState<Service[]>([]);
  const categories = services.map(service => service.category);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [statusPending, setStatusPending] = useState<Set<string>>(new Set());
  const statusPendingRef = useRef(new Set<string>());
  const [statusErrors, setStatusErrors] = useState<Record<string, string>>({});
  const [view, setView] = useState<ViewMode>('list');
  const [staffList, setStaffList] = useState<StaffMember[]>([]);
  const [filterTab, setFilterTab] = useState<'all' | 'services' | 'classes'>('all');
  const [showClassSchedule, setShowClassSchedule] = useState(false);
  const [classRoster, setClassRoster] = useState<Array<{ guest_name: string; guest_phone: string; status: string }>>([]);

  const emptyForm: Service = {
    id: '',
    name: '',
    description: null,
    category: null,
    price: 0,
    price_is_variable: false,
    duration_minutes: isScheduling ? 30 : null,
    buffer_minutes: 0,
    deposit_amount: 0,
    is_active: true,
    sort_order: 0,
    status: 'active',
    billing_type: 'one_time',
    recurring_interval: null,
    is_featured: false,
    image_url: null,
    cancellation_policy: null,
    available_days: [],
    available_from: null,
    available_to: null,
    requires_staff: false,
    staff_ids: [],
    allow_staff_selection: false,
    is_package: false,
    included_service_ids: [],
    gallery_urls: [],
    quote_enabled: false,
    metadata: {},
    is_class: false,
    class_schedule: [],
    intake_form_id: null,
    intake_timing: null,
    intake_frequency: null,
  };
  const [form, setForm] = useState<Service>(emptyForm);
  const intakeValue = {
    form_id: form.intake_form_id,
    timing: form.intake_timing || 'before_booking',
    frequency: form.intake_frequency || 'first_booking',
  } as const;
  const [addons, setAddons] = useState<ServiceAddon[]>([]);
  const [addonForm, setAddonForm] = useState<{ name: string; price: number; is_required: boolean }>({ name: '', price: 0, is_required: false });
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [showPrice, setShowPrice] = useState(labels.defaultHasPrice);
  // Toggle states for progressive disclosure
  const [showDuration, setShowDuration] = useState(false);
  const [showSchedule, setShowSchedule] = useState(false);
  const [showStaff, setShowStaff] = useState(false);
  const [showGallery, setShowGallery] = useState(false);
  const [showAddons, setShowAddons] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const galleryInputRef = useRef<HTMLInputElement>(null);

  async function fetchServices() {
    try {
      setError(false);
      const supabase = createClient();
      const { data } = await supabase
        .from('services')
        .select('*')
        .eq('business_id', business.id)
        .neq('service_type', 'giving')
        .is('deleted_at', null)
        .order('sort_order', { ascending: true });
      setServices((data as Service[]) || []);
    } catch {
      setError(true);
    }
    setLoading(false);
  }

  async function fetchStaff() {
    const supabase = createClient();
    const { data } = await supabase
      .from('business_staff')
      .select('id, name, schedule')
      .eq('is_rider', false)
      .eq('business_id', business.id)
      .eq('is_active', true);
    setStaffList((data as StaffMember[]) || []);
  }

  async function fetchClassRoster(serviceId: string) {
    const supabase = createClient();
    const today = new Date().toISOString().split('T')[0];
    const { data } = await supabase
      .from('bookings')
      .select('guest_name, guest_phone, status')
      .eq('business_id', business.id)
      .eq('service_id', serviceId)
      .gte('date', today)
      .in('status', ['confirmed', 'pending', 'in_progress'])
      .order('date', { ascending: true })
      .limit(50);
    setClassRoster((data as Array<{ guest_name: string; guest_phone: string; status: string }>) || []);
  }

  async function fetchAddons(serviceId: string) {
    const supabase = createClient();
    const { data } = await supabase
      .from('service_addons')
      .select('*')
      .eq('business_id', business.id)
      .or(`service_id.eq.${sanitizeFilterValue(serviceId)},service_id.is.null`)
      .eq('is_active', true)
      .order('sort_order');
    setAddons((data as ServiceAddon[]) || []);
  }

  async function saveAddon(serviceId: string) {
    if (!addonForm.name.trim()) return;
    const supabase = createClient();
    await supabase.from('service_addons').insert({
      business_id: business.id,
      service_id: serviceId,
      name: addonForm.name.trim(),
      price: addonForm.price,
      is_required: addonForm.is_required,
      sort_order: addons.length,
    });
    setAddonForm({ name: '', price: 0, is_required: false });
    fetchAddons(serviceId);
  }

  async function deleteAddon(addonId: string, serviceId: string) {
    const supabase = createClient();
    await supabase.from('service_addons').update({ is_active: false }).eq('id', addonId);
    fetchAddons(serviceId);
  }

  async function handleGalleryUpload(file: File) {
    if ((form.gallery_urls || []).length >= 3) return;
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('business_id', business.id);
      const res = await fetch('/api/services/upload-image', { method: 'POST', body: fd });
      const json = await res.json();
      if (json.success && json.url) {
        setForm(prev => ({ ...prev, gallery_urls: [...(prev.gallery_urls || []), json.url] }));
      }
    } catch { /* silent */ }
    setUploading(false);
  }

  useEffect(() => { fetchServices(); fetchStaff(); }, [business.id]);

  function openAdd() {
    setForm({ ...emptyForm, sort_order: services.length, duration_minutes: isScheduling ? 30 : null });
    setShowPrice(labels.defaultHasPrice);
    setShowDuration(false);
    setShowSchedule(false);
    setShowStaff(false);
    setShowGallery(false);
    setShowAddons(false);
    setShowClassSchedule(false);
    setClassRoster([]);
    setView('add');
  }

  function openEdit(service: Service) {
    if (statusPendingRef.current.has(service.id)) return;
    const meta = (service.metadata || {}) as Record<string, unknown>;
    setForm({
      ...emptyForm,
      ...service,
      available_days: service.available_days || [],
      staff_ids: service.staff_ids || [],
      included_service_ids: service.included_service_ids || [],
      gallery_urls: service.gallery_urls || [],
      metadata: meta,
      is_class: service.is_class || false,
      class_schedule: service.class_schedule || [],
    });
    setShowPrice(labels.defaultHasPrice || service.price > 0 || service.deposit_amount > 0);
    // Auto-expand toggles based on existing data
    setShowDuration(!!service.duration_minutes && service.duration_minutes > 0);
    setShowSchedule((service.available_days || []).length > 0 || !!service.available_from);
    setShowStaff(service.requires_staff);
    setShowGallery((service.gallery_urls || []).length > 0);
    setShowAddons(true); // always show if editing
    setShowClassSchedule(service.is_class || false);
    setClassRoster([]);
    if (service.id) fetchAddons(service.id);
    if (service.is_class && service.id) fetchClassRoster(service.id);
    setView('edit');
  }

  async function toggleServiceStatus(service: Service) {
    if (service.status === 'archived' || statusPendingRef.current.has(service.id)) return;
    statusPendingRef.current.add(service.id);
    setStatusPending(new Set(statusPendingRef.current));
    setStatusErrors(previous => ({ ...previous, [service.id]: '' }));
    const status = service.status === 'active' ? 'inactive' : 'active';
    try {
      const { data, error: updateError } = await createClient().from('services')
        .update({ status, is_active: status === 'active' })
        .eq('id', service.id)
        .eq('business_id', business.id)
        .is('deleted_at', null)
        .eq('status', service.status)
        .select('id, status, is_active')
        .maybeSingle();
      if (updateError || !data) throw new Error('Service status update failed');
      setServices(previous => previous.map(item => item.id === service.id
        ? { ...item, status: data.status, is_active: data.is_active } : item));
    } catch {
      setStatusErrors(previous => ({ ...previous, [service.id]: 'This service could not be saved. Please try again.' }));
    } finally {
      statusPendingRef.current.delete(service.id);
      setStatusPending(new Set(statusPendingRef.current));
    }
  }

  async function handleImageUpload(file: File) {
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('business_id', business.id);
      const res = await fetch('/api/services/upload-image', { method: 'POST', body: fd });
      const json = await res.json();
      if (json.success && json.url) {
        setForm(prev => ({ ...prev, image_url: json.url }));
      }
    } catch {
      // upload failed silently
    }
    setUploading(false);
  }

  async function handleSave() {
    if (!form.name.trim() || (form.category?.trim().length ?? 0) > SERVICE_CATEGORY_MAX_LENGTH) return;
    const category = form.category && !categories.includes(form.category)
      ? findMatchingCategory(form.category, categories) ?? form.category
      : form.category;
    let tax: ReturnType<typeof parseItemTax> | undefined;
    try { tax = form.tax_treatment === undefined ? undefined : parseItemTax(form); }
    catch (error) { alert(error instanceof Error ? error.message : 'Invalid tax settings'); return; }
    const depositError = getDepositConfigurationError({
      price: form.price,
      deposit: form.deposit_amount,
      priceIsVariable: form.price_is_variable,
    });
    if (depositError) {
      alert(depositError);
      return;
    }
    setSaving(true);
    const supabase = createClient();

    const payload = buildServicePayload({
      tax,
      businessId: business.id, name: form.name, description: form.description, category: category ?? null,
      price: form.price, price_is_variable: form.price_is_variable,
      duration_minutes: form.duration_minutes || 0, buffer_minutes: form.buffer_minutes,
      deposit_amount: form.deposit_amount, status: form.status, sort_order: form.sort_order,
      billing_type: form.billing_type, recurring_interval: form.recurring_interval,
      is_featured: form.is_featured, image_url: form.image_url,
      cancellation_policy: form.cancellation_policy, available_days: form.available_days,
      available_from: form.available_from, available_to: form.available_to,
      requires_staff: form.requires_staff, staff_ids: form.staff_ids,
      allow_staff_selection: form.allow_staff_selection, is_package: form.is_package,
      included_service_ids: form.included_service_ids, gallery_urls: form.gallery_urls,
      quote_enabled: form.quote_enabled, is_class: form.is_class,
      class_schedule: form.class_schedule,
      max_capacity: (form as unknown as Record<string, unknown>).max_capacity as number,
      metadata: form.metadata,
      intake: intakeValue,
    });

    let saveError: { message: string } | null = null;
    if (view === 'add') {
      const { data: inserted, error } = await supabase.from('services').insert(payload).select('id').single();
      saveError = error;
      if (inserted?.id) {
        try { captureProductEvent('service.created', { business_id: business.id, entity_id: inserted.id, entity_type: 'service', status: 'created' }); } catch { /* never affect creation */ }
      }
    } else {
      const { error } = await supabase.from('services').update(payload).eq('id', form.id);
      saveError = error;
    }

    setSaving(false);
    if (saveError) {
      // Keep the form open so nothing typed is lost (e.g. the intake plan check, M526).
      alert(saveError.message.includes('Pro or Premium')
        ? 'Client intake forms are on the Pro and Premium plans. Remove the form or upgrade, then save again.'
        : 'This service could not be saved. Please try again.');
      return;
    }
    setView('list');
    fetchServices();
  }

  async function handleDelete() {
    if (!form.id || !confirm('Delete this service?')) return;
    const supabase = createClient();
    // Soft delete — preserves foreign key references from bookings
    const { error } = await supabase
      .from('services')
      .update({ deleted_at: new Date().toISOString(), is_active: false })
      .eq('id', form.id);
    if (error) {
      alert('Failed to delete. Please try again.');
      return;
    }
    setView('list');
    fetchServices();
  }

  /** Format price with recurring suffix */
  function priceLabel(service: Service) {
    if (service.price_is_variable && service.price === 0) {
      return labels?.quantityLabel === 'amount'
        ? `${labels.personLabelPlural} choose amount`
        : 'Variable pricing';
    }
    const prefix = service.price_is_variable ? 'From ' : '';
    const base = formatCurrency(service.price, country);
    if (service.billing_type === 'recurring' && service.recurring_interval) {
      return `${prefix}${base}/${service.recurring_interval === 'weekly' ? 'week' : 'month'}`;
    }
    return `${prefix}${base}`;
  }

  if (loading) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
      </div>
    );
  }

  // ═══════════════════════════════════════════
  // ADD / EDIT — Full-page two-column form
  // ═══════════════════════════════════════════
  if (view === 'add' || view === 'edit') {
    return (
      <div>
        {/* Header */}
        <div className="flex items-center gap-3">
          <button
            onClick={() => setView('list')}
            className="rounded-lg p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-300"
          >
            <svg aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
          </button>
          <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100">
            {view === 'add' ? `Add ${labels.serviceName || 'Service'}` : `Edit ${labels.serviceName || 'Service'}`}
          </h1>
        </div>

        <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-[1fr_280px]">
          {/* Left column: Main fields */}
          <div className="space-y-4">
            {/* Image upload */}
            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">Image</label>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,image/gif"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleImageUpload(f);
                }}
              />
              {form.image_url ? (
                <div className="relative inline-block">
                  <img
                    src={form.image_url}
                    alt="Service"
                    className="h-28 w-28 rounded-lg border border-gray-200 object-cover"
                  />
                  <button
                    type="button"
                    onClick={() => setForm({ ...form, image_url: null })}
                    className="absolute -right-2 -top-2 flex h-6 w-6 items-center justify-center rounded-full bg-red-500 text-xs text-white shadow hover:bg-red-600"
                  >
                    &times;
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading}
                  className="flex h-28 w-full items-center justify-center rounded-lg border-2 border-dashed border-gray-200 text-sm text-gray-400 hover:border-brand hover:text-brand"
                >
                  {uploading ? 'Uploading...' : 'Click to upload image'}
                </button>
              )}
            </div>

            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
                Name <span className="text-red-400">*</span>
              </label>
              <input
                type="text"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder={labels.namePlaceholder}
                aria-describedby="service-name-hint"
                className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100"
                autoFocus
              />
              <WhatsAppTitleHint id="service-name-hint" value={form.name} cut="hard" />
            </div>

            <div>
              <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">Description</label>
              <textarea
                value={form.description || ''}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                rows={2}
                placeholder="Brief description (optional)"
                className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100"
              />
            </div>

            <CategoryField
              id="service-category"
              value={form.category}
              categories={categories}
              onChange={category => setForm(previous => ({ ...previous, category }))}
              placeholder="New category name, e.g. Hair, Lashes, Facials"
              maxLength={SERVICE_CATEGORY_MAX_LENGTH}
            />

            {/* Toggles for categories that don't require pricing (churches, mosques, etc.) */}
            {!labels.defaultHasPrice && (
              <div className="space-y-3">
                <div className="flex items-center justify-between rounded-lg border border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-4 py-3">
                  <div>
                    <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Set a fixed amount</p>
                    <p className="text-xs text-gray-400 dark:text-gray-500">Enable if this {(labels.serviceName || 'service').toLowerCase()} has a set price</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const next = !showPrice;
                      setShowPrice(next);
                      if (!next) setForm({ ...form, price: 0, deposit_amount: 0, price_is_variable: true });
                    }}
                    className={`relative h-6 w-11 shrink-0 rounded-full transition ${showPrice ? 'bg-brand' : 'bg-gray-200'}`}
                  >
                    <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: showPrice ? '22px' : '2px' }} />
                  </button>
                </div>

                <div className="flex items-center justify-between rounded-lg border border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-4 py-3">
                  <div>
                    <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Recurring</p>
                    <p className="text-xs text-gray-400 dark:text-gray-500">Customers book and pay for this service on a repeating schedule</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const isRecurring = form.billing_type === 'recurring';
                      setForm({
                        ...form,
                        billing_type: isRecurring ? 'one_time' : 'recurring',
                        recurring_interval: isRecurring ? null : (form.recurring_interval || 'monthly'),
                      });
                    }}
                    className={`relative h-6 w-11 shrink-0 rounded-full transition ${form.billing_type === 'recurring' ? 'bg-brand' : 'bg-gray-200'}`}
                  >
                    <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: form.billing_type === 'recurring' ? '22px' : '2px' }} />
                  </button>
                </div>

                {form.billing_type === 'recurring' && (
                  <div>
                    <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">How often?</label>
                    <select
                      value={form.recurring_interval || 'monthly'}
                      onChange={(e) => setForm({ ...form, recurring_interval: e.target.value as 'weekly' | 'monthly' | 'yearly' })}
                      className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100"
                    >
                      <option value="weekly">Weekly</option>
                      <option value="monthly">Monthly</option>
                      <option value="yearly">Yearly</option>
                    </select>
                  </div>
                )}
              </div>
            )}

            {/* Price + Deposit — side by side */}
            {showPrice && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
                    Price ({curr})
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={form.price || ''}
                    onChange={(e) => setForm({ ...form, price: Math.round(Number(e.target.value)) })}
                    placeholder="Enter price"
                    className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
                    {/* #1792: a class deposit is charged per spot booked */}
                    {form.is_class ? 'Deposit per spot' : 'Deposit'} ({curr}) <Tooltip text={FIELD_TOOLTIPS[form.is_class ? 'class.deposit' : 'service.deposit']} />
                  </label>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={form.deposit_amount || ''}
                    onChange={(e) => setForm({ ...form, deposit_amount: Math.round(Number(e.target.value)) })}
                    placeholder="Enter deposit"
                    className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100"
                  />
                  <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">0 = no deposit required</p>
                </div>
              </div>
            )}

            {/* Billing Type + Recurring Interval */}
            {showPrice && !isScheduling && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">Billing Type</label>
                  <select
                    value={form.billing_type}
                    onChange={(e) => {
                      const val = e.target.value as 'one_time' | 'recurring';
                      setForm({
                        ...form,
                        billing_type: val,
                        recurring_interval: val === 'recurring' ? (form.recurring_interval || 'monthly') : null,
                      });
                    }}
                    className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100"
                  >
                    <option value="one_time">One-time</option>
                    <option value="recurring">Recurring</option>
                  </select>
                </div>
                {form.billing_type === 'recurring' && (
                  <div>
                    <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">Recurring Interval</label>
                    <select
                      value={form.recurring_interval || 'monthly'}
                      onChange={(e) => setForm({ ...form, recurring_interval: e.target.value as 'weekly' | 'monthly' | 'yearly' })}
                      className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100"
                    >
                      <option value="weekly">Weekly</option>
                      <option value="monthly">Monthly</option>
                      <option value="yearly">Yearly</option>
                    </select>
                  </div>
                )}
              </div>
            )}

            <ItemTaxFields value={form} onChange={tax => setForm({ ...form, ...tax })} disabled={saving} />

            {/* ── Optional Sections (toggle to reveal) ── */}
            <div className="space-y-2 rounded-lg border border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-4">
              <p className="text-xs font-medium uppercase tracking-wide text-gray-400 mb-2">Additional Options</p>

              {/* Service Type */}
              <div className="flex items-center justify-between py-1">
                <div>
                  <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Drop-off Service <Tooltip text="A drop-off service is when customers bring in an item and leave it with you for processing — like wig revamps, laundry, phone repairs, or tailoring. There's no appointment time needed. The customer pays upfront, drops off their item, and picks it up when it's ready (based on the turnaround time you set)." /></p>
                  <p className="text-xs text-gray-400 dark:text-gray-500">Customer drops off an item for processing — no appointment needed</p>
                </div>
                <button type="button" onClick={() => setForm({ ...form, metadata: { ...form.metadata, is_dropoff: !(form.metadata?.is_dropoff as boolean) } })}
                  className={`relative h-6 w-11 shrink-0 rounded-full transition ${(form.metadata?.is_dropoff as boolean) ? 'bg-brand' : 'bg-gray-200'}`}>
                  <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: (form.metadata?.is_dropoff as boolean) ? '22px' : '2px' }} />
                </button>
              </div>
              {(form.metadata?.is_dropoff as boolean) && (
                <div className="ml-1 pb-2">
                  <p className="text-xs text-gray-500 mb-1">Turnaround time (days)</p>
                  <input type="number" min={1} step={1} value={((form.metadata?.turnaround_days ?? '') as number) || ''} onChange={(e) => setForm({ ...form, metadata: { ...form.metadata, turnaround_days: Number(e.target.value) || null } })}
                    placeholder="e.g. 3" className="w-32 rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100" />
                  <span className="ml-2 text-xs text-gray-400 dark:text-gray-500">days until ready</span>
                </div>
              )}

              {/* Group Class indicator — classes are managed at /dashboard/classes */}
              {form.is_class && (
                <div className="flex items-center justify-between py-1">
                  <div>
                    <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Group Class</p>
                    <p className="text-xs text-gray-400 dark:text-gray-500">Managed at the <a href="/dashboard/classes" className="text-brand hover:underline">Classes page</a></p>
                  </div>
                  <span className="rounded-full bg-blue-100 px-2.5 py-0.5 text-xs font-medium text-blue-700 dark:bg-blue-900/30 dark:text-blue-300">Class</span>
                </div>
              )}
              {form.is_class && showClassSchedule && (
                <div className="ml-1 pb-2 space-y-3">
                  {/* Class Roster (edit mode only) */}
                  {view === 'edit' && form.id && classRoster.length > 0 && (
                    <div>
                      <p className="text-xs font-medium text-gray-700 mb-1">
                        Enrolled Students ({classRoster.length} of {String((form as unknown as Record<string, unknown>).max_capacity || '?')} spots filled)
                      </p>
                      <div className="space-y-1 max-h-40 overflow-y-auto">
                        {classRoster.map((student, i) => (
                          <div key={i} className="flex items-center justify-between rounded-lg bg-white border border-gray-100 px-3 py-1.5">
                            <span className="text-sm text-gray-800 dark:text-gray-200">{student.guest_name || 'Unknown'}</span>
                            <span className="text-xs text-gray-400 dark:text-gray-500">{student.guest_phone}</span>
                            <span className={`text-xs px-2 py-0.5 rounded-full ${student.status === 'confirmed' ? 'bg-green-50 text-green-600' : 'bg-yellow-50 text-yellow-600'}`}>
                              {student.status}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  {view === 'edit' && form.id && classRoster.length === 0 && (
                    <p className="text-xs text-gray-400 dark:text-gray-500">No students enrolled for upcoming classes yet.</p>
                  )}
                </div>
              )}

              {/* Skip quantity toggle */}
              <div className="flex items-center justify-between py-1">
                <div>
                  <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Skip quantity <Tooltip text="When on, the bot won't ask 'How many people?' — auto-sets to 1. Use for individual services like haircuts, consultations, or wig services." /></p>
                  <p className="text-xs text-gray-400 dark:text-gray-500">Don't ask "How many people?"</p>
                </div>
                <button type="button" onClick={() => setForm({ ...form, metadata: { ...form.metadata, skip_quantity: !(form.metadata?.skip_quantity as boolean) } })}
                  className={`relative h-6 w-11 shrink-0 rounded-full transition ${(form.metadata?.skip_quantity as boolean) ? 'bg-brand' : 'bg-gray-200'}`}>
                  <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: (form.metadata?.skip_quantity as boolean) ? '22px' : '2px' }} />
                </button>
              </div>

              {/* Duration toggle */}
              <div className="flex items-center justify-between py-1">
                <div>
                  <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Duration <Tooltip text={FIELD_TOOLTIPS['service.duration']} /></p>
                  <p className="text-xs text-gray-400 dark:text-gray-500">This service takes a specific amount of time</p>
                </div>
                <button type="button" onClick={() => { setShowDuration(!showDuration); if (showDuration) setForm({ ...form, duration_minutes: null }); }}
                  className={`relative h-6 w-11 shrink-0 rounded-full transition ${showDuration ? 'bg-brand' : 'bg-gray-200'}`}>
                  <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: showDuration ? '22px' : '2px' }} />
                </button>
              </div>
              {showDuration && (
                <div className="ml-1 pb-2 space-y-2">
                  <div>
                    <label htmlFor="service-duration" className="mb-1 block text-xs text-gray-500">Duration (minutes)</label>
                    <input id="service-duration" type="number" min={5} step={5} value={form.duration_minutes || ''} onChange={(e) => setForm({ ...form, duration_minutes: Number(e.target.value) || null })}
                      placeholder="e.g. 30" className="w-32 rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100" />
                    <span className="ml-2 text-xs text-gray-400 dark:text-gray-500">minutes</span>
                  </div>
                  <div>
                    <label htmlFor="service-buffer" className="block text-xs text-gray-500 mb-1">Buffer time (minutes) <Tooltip text={FIELD_TOOLTIPS['service.buffer']} /></label>
                    <input id="service-buffer" type="number" min={0} step={5} value={form.buffer_minutes || ''} onChange={(e) => setForm({ ...form, buffer_minutes: Number(e.target.value) || 0 })}
                      placeholder="e.g. 10" className="w-32 rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100" />
                    <span className="ml-2 text-xs text-gray-400 dark:text-gray-500">min cleanup/prep</span>
                  </div>
                </div>
              )}

              {/* Schedule toggle */}
              <div className="flex items-center justify-between py-1">
                <div>
                  <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Availability Schedule</p>
                  <p className="text-xs text-gray-400 dark:text-gray-500">Limit which days/hours this service is available</p>
                </div>
                <button type="button" onClick={() => { setShowSchedule(!showSchedule); if (showSchedule) setForm({ ...form, available_days: [], available_from: null, available_to: null }); }}
                  className={`relative h-6 w-11 shrink-0 rounded-full transition ${showSchedule ? 'bg-brand' : 'bg-gray-200'}`}>
                  <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: showSchedule ? '22px' : '2px' }} />
                </button>
              </div>
              {showSchedule && (
                <div className="ml-1 pb-2 space-y-3">
                  <div>
                    <p className="mb-1.5 text-xs text-gray-500 dark:text-gray-400">Available Days</p>
                    <div className="flex flex-wrap gap-2">
                      {WEEKDAYS.map(day => {
                        const active = form.available_days.includes(day.key);
                        return (
                          <button key={day.key} type="button"
                            onClick={() => setForm({ ...form, available_days: active ? form.available_days.filter(d => d !== day.key) : [...form.available_days, day.key] })}
                            className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${active ? 'bg-brand text-white' : 'bg-white border border-gray-200 text-gray-600 hover:border-brand'}`}>
                            {day.short}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input type="time" value={form.available_from || ''} onChange={(e) => setForm({ ...form, available_from: e.target.value || null })}
                      className="rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100" />
                    <span className="text-sm text-gray-400">to</span>
                    <input type="time" value={form.available_to || ''} onChange={(e) => setForm({ ...form, available_to: e.target.value || null })}
                      className="rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100" />
                  </div>
                </div>
              )}

              {/* Staff toggle */}
              {staffList.length > 0 && (
                <>
                  <div className="flex items-center justify-between py-1">
                    <div>
                      <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Staff Assignment</p>
                      <p className="text-xs text-gray-400 dark:text-gray-500">Assign specific staff to this service</p>
                    </div>
                    <button type="button" onClick={() => { setShowStaff(!showStaff); if (showStaff) setForm({ ...form, requires_staff: false, staff_ids: [], allow_staff_selection: false }); else setForm({ ...form, requires_staff: true }); }}
                      className={`relative h-6 w-11 shrink-0 rounded-full transition ${showStaff ? 'bg-brand' : 'bg-gray-200'}`}>
                      <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: showStaff ? '22px' : '2px' }} />
                    </button>
                  </div>
                  {showStaff && (
                    <div className="ml-1 pb-2 space-y-3">
                      <div className="flex flex-wrap gap-2">
                        {staffList.map(s => {
                          const active = form.staff_ids.includes(s.id);
                          return (
                            <button key={s.id} type="button"
                              onClick={() => setForm({ ...form, staff_ids: active ? form.staff_ids.filter(id => id !== s.id) : [...form.staff_ids, s.id] })}
                              className={`rounded-lg px-3 py-2 text-xs font-medium transition ${active ? 'bg-brand text-white' : 'bg-white border border-gray-200 text-gray-600 hover:border-brand'}`}>
                              {s.name}
                            </button>
                          );
                        })}
                      </div>
                      {form.staff_ids.length > 0 && (
                        <label className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                          <input type="checkbox" checked={form.allow_staff_selection} onChange={e => setForm({ ...form, allow_staff_selection: e.target.checked })} className="rounded" />
                          Let customers choose their staff
                        </label>
                      )}
                    </div>
                  )}
                </>
              )}

              {/* Gallery toggle */}
              <div className="flex items-center justify-between py-1">
                <div>
                  <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Photos</p>
                  <p className="text-xs text-gray-400 dark:text-gray-500">Add images for this service</p>
                </div>
                <button type="button" onClick={() => setShowGallery(!showGallery)}
                  className={`relative h-6 w-11 shrink-0 rounded-full transition ${showGallery ? 'bg-brand' : 'bg-gray-200'}`}>
                  <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: showGallery ? '22px' : '2px' }} />
                </button>
              </div>
            </div>

            {/* Cancellation Policy — hidden for free-giving categories */}
            {labels.defaultHasPrice && <div>
              <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">Cancellation Policy</label>
              <textarea
                value={form.cancellation_policy || ''}
                onChange={(e) => setForm({ ...form, cancellation_policy: e.target.value })}
                rows={2}
                placeholder="e.g. Full refund if cancelled 24 hours before (optional)"
                className="w-full rounded-lg border border-gray-200 px-3 py-3 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100"
              />
            </div>}

            {/* ── Package Toggle ── */}
            {services.length > 1 && (
              <div className="space-y-3 rounded-lg border border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-4">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium text-gray-700 dark:text-gray-300">This is a package</p>
                    <p className="text-xs text-gray-400 dark:text-gray-500">Bundle multiple services at a package price</p>
                  </div>
                  <button type="button" onClick={() => setForm({ ...form, is_package: !form.is_package, included_service_ids: [] })}
                    className={`relative h-6 w-11 shrink-0 rounded-full transition ${form.is_package ? 'bg-brand' : 'bg-gray-200'}`}>
                    <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: form.is_package ? '22px' : '2px' }} />
                  </button>
                </div>
                {form.is_package && (
                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-gray-700 dark:text-gray-300">Included Services</label>
                    <div className="flex flex-wrap gap-2">
                      {services.filter(s => s.id !== form.id && !s.is_package).map(s => {
                        const active = form.included_service_ids.includes(s.id);
                        return (
                          <button key={s.id} type="button"
                            onClick={() => setForm({ ...form, included_service_ids: active ? form.included_service_ids.filter(id => id !== s.id) : [...form.included_service_ids, s.id] })}
                            className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${active ? 'bg-brand text-white' : 'bg-white border border-gray-200 text-gray-600 hover:border-brand'}`}>
                            {s.name}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* ── Gallery (max 3 images) ── */}
            {showGallery && (
              <div>
                <label className="mb-1.5 block text-sm font-medium text-gray-700 dark:text-gray-300">Portfolio Gallery</label>
                <p className="mb-2 text-xs text-gray-400 dark:text-gray-500">Up to 3 images shown to customers before booking</p>
                <input ref={galleryInputRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden"
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) handleGalleryUpload(f); }} />
                <div className="flex gap-2">
                  {(form.gallery_urls || []).map((url, i) => (
                    <div key={i} className="relative">
                      <Image src={url} alt={`Gallery ${i + 1}`} width={80} height={80} className="h-20 w-20 rounded-lg border border-gray-200 object-cover" />
                      <button type="button" onClick={() => setForm({ ...form, gallery_urls: form.gallery_urls.filter((_, j) => j !== i) })}
                        className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-red-500 text-xs text-white shadow">&times;</button>
                    </div>
                  ))}
                  {(form.gallery_urls || []).length < 3 && (
                    <button type="button" onClick={() => galleryInputRef.current?.click()} disabled={uploading}
                      className="flex h-20 w-20 items-center justify-center rounded-lg border-2 border-dashed border-gray-200 text-gray-400 hover:border-brand hover:text-brand">
                      {uploading ? '...' : '+'}
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* ── Add-ons (only on edit, after service exists) ── */}
            {view === 'edit' && form.id && (
              <div className="space-y-3 rounded-lg border border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-4">
                <p className="text-xs font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500">Add-ons</p>
                <p className="text-xs text-gray-400 dark:text-gray-500">Optional extras customers can add when booking</p>
                {addons.map(a => (
                  <div key={a.id} className="flex items-center justify-between rounded-lg bg-white border border-gray-100 px-3 py-2">
                    <div>
                      <span className="text-sm font-medium text-gray-800 dark:text-gray-200">{a.name}</span>
                      <span className="ml-2 text-xs text-gray-500 dark:text-gray-400">{formatCurrency(a.price, country)}</span>
                      {a.is_required && <span className="ml-2 text-xs text-amber-600">Required</span>}
                    </div>
                    <button onClick={() => deleteAddon(a.id, form.id)} className="text-xs text-red-400 hover:text-red-600">Remove</button>
                  </div>
                ))}
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input value={addonForm.name} onChange={e => setAddonForm({ ...addonForm, name: e.target.value })} placeholder="Add-on name"
                    className="flex-1 rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100" />
                  <input type="number" value={addonForm.price || ''} onChange={e => setAddonForm({ ...addonForm, price: Number(e.target.value) })} placeholder="Price"
                    className="w-full sm:w-24 rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100" />
                  <button onClick={() => saveAddon(form.id)} disabled={!addonForm.name.trim()}
                    className="rounded-lg bg-brand px-3 py-2 text-xs font-medium text-white disabled:opacity-50">Add</button>
                </div>
                <label className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
                  <input type="checkbox" checked={addonForm.is_required} onChange={e => setAddonForm({ ...addonForm, is_required: e.target.checked })} className="rounded" />
                  Required (customer must select this)
                </label>
              </div>
            )}

            {/* ── Feature Toggles (venue, multi-day, quotes) ── */}
            {(
              <div className="space-y-3 rounded-lg border border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-4">
                <p className="text-xs font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500">Options</p>

                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Collect address</p>
                    <p className="text-xs text-gray-400 dark:text-gray-500">Ask customers for their address during booking</p>
                  </div>
                  <button type="button" onClick={() => setForm({ ...form, metadata: { ...form.metadata, collect_venue: !form.metadata?.collect_venue } })}
                    className={`relative h-6 w-11 shrink-0 rounded-full transition ${form.metadata?.collect_venue ? 'bg-brand' : 'bg-gray-200'}`}>
                    <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: form.metadata?.collect_venue ? '22px' : '2px' }} />
                  </button>
                </div>

                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm font-medium text-gray-700 dark:text-gray-300">Multi-day booking</p>
                    <p className="text-xs text-gray-400 dark:text-gray-500">Allow bookings that span multiple days</p>
                  </div>
                  <button type="button" onClick={() => setForm({ ...form, metadata: { ...form.metadata, multi_day: !form.metadata?.multi_day } })}
                    className={`relative h-6 w-11 shrink-0 rounded-full transition ${form.metadata?.multi_day ? 'bg-brand' : 'bg-gray-200'}`}>
                    <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: form.metadata?.multi_day ? '22px' : '2px' }} />
                  </button>
                </div>

                {/* Max capacity */}
                <div>
                  <label htmlFor="service-capacity" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">Max bookings per time slot</label>
                  <p className="mb-1 text-xs text-gray-400 dark:text-gray-500">0 = unlimited. Prevents overbooking.</p>
                  <input id="service-capacity" type="number" min={0} value={(form as unknown as Record<string, unknown>).max_capacity as number || ''}
                    onChange={(e) => setForm({ ...form, ...{ max_capacity: Number(e.target.value) || null } } as Service)}
                    placeholder="Unlimited" className="w-32 rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100" />
                </div>
              </div>
            )}

            {/* ── Client intake form (Pro/Premium/trial, #963) ── */}
            <ServiceIntakeSettings
              businessId={business.id}
              entitled={intakeEntitled}
              value={intakeValue}
              onChange={v => setForm({ ...form, intake_form_id: v.form_id, intake_timing: v.timing, intake_frequency: v.frequency })}
            />
          </div>

          {/* Right column: Settings */}
          <div className="space-y-3">
            <p className="text-xs font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500">Settings</p>

            {/* Status dropdown */}
            <div className="rounded-lg border border-gray-100 dark:border-gray-700 bg-white dark:bg-gray-800 p-3">
              <label className="mb-1 block text-sm font-medium text-gray-800 dark:text-gray-200">Status</label>
              <select
                value={form.status}
                onChange={(e) => setForm({ ...form, status: e.target.value as 'active' | 'inactive' | 'archived' })}
                className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand dark:bg-gray-800 dark:border-gray-600 dark:text-gray-100"
              >
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
                <option value="archived">Archived</option>
              </select>
            </div>

            <ToggleRow
              label="Featured"
              description="Highlight this service"
              checked={form.is_featured}
              onChange={(v) => setForm({ ...form, is_featured: v })}
            />

            <ToggleRow
              label={labels?.quantityLabel === 'amount' ? 'Open Amount' : 'Variable Pricing'}
              description={labels?.quantityLabel === 'amount'
                ? `${labels.personLabelPlural} can give any amount they choose`
                : 'Price may vary (show \'from\' prefix)'}
              checked={form.price_is_variable}
              onChange={(v) => setForm({ ...form, price_is_variable: v })}
            />
          </div>
        </div>

        {/* Save / Cancel / Delete footer */}
        <div className="mt-6 flex flex-wrap gap-3 border-t border-gray-100 dark:border-gray-700 pt-4">
          <button
            onClick={handleSave}
            disabled={saving || !form.name.trim()}
            className="rounded-lg bg-brand px-6 py-2.5 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-50"
          >
            {saving ? 'Saving...' : view === 'add' ? `Add ${labels.serviceName || 'Service'}` : 'Save Changes'}
          </button>
          <button
            onClick={() => setView('list')}
            className="rounded-lg border border-gray-200 dark:border-gray-600 px-4 py-2.5 text-sm font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700"
          >
            Cancel
          </button>
          {view === 'edit' && form.id && (
            <button
              onClick={handleDelete}
              className="ml-auto rounded-lg px-4 py-2.5 text-sm font-medium text-red-500 hover:bg-red-50 dark:hover:bg-red-900/30"
            >
              Delete {labels.serviceName || 'Service'}
            </button>
          )}
        </div>

        {/* Pre-booking questions hint */}
        <div className="mt-6 rounded-xl border border-brand-100 bg-brand-50/30 p-4">
          <p className="text-sm font-medium text-gray-900 dark:text-gray-100">Want to collect info before each booking?</p>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Add pre-booking questions that customers answer before confirming. Great for:
          </p>
          <ul className="mt-2 space-y-1 text-xs text-gray-500 dark:text-gray-400">
            <li>🅿️ Parking — <span className="text-gray-700">"What is your license plate number?"</span></li>
            <li>💇 Salon — <span className="text-gray-700">"Do you have any hair allergies?"</span></li>
            <li>🍽️ Restaurant — <span className="text-gray-700">"Any dietary requirements?"</span></li>
            <li>📸 Photography — <span className="text-gray-700">"Indoor or outdoor shoot?"</span></li>
            <li>🏥 Clinic — <span className="text-gray-700">"Are you on any medication?"</span></li>
          </ul>
          <a
            href="/dashboard/settings"
            className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-brand hover:text-brand-600 transition"
          >
            Set up in Settings → WhatsApp & Booking
            <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" /></svg>
          </a>
        </div>
      </div>
    );
  }

  // ═══════════════════════════════════════════
  // SERVICE LIST
  // ═══════════════════════════════════════════
  return (
    <div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">{labels.serviceNamePlural || 'Services'}</h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            Manage what your business offers
          </p>
        </div>
        <button
          onClick={openAdd}
          className="rounded-lg bg-brand px-4 py-2.5 text-sm font-semibold text-white hover:bg-brand-600"
        >
          + Add {labels.serviceName || 'Service'}
        </button>
      </div>

      <PageHelp
        pageKey="services"
        title={`Your ${labels.serviceNamePlural || 'Services'}`}
        description={`These are the ${(labels.serviceNamePlural || 'services').toLowerCase()} your customers can request through WhatsApp. Add your prices, descriptions, and any deposit requirements. The bot will show these options to customers automatically.`}
      />

      {error && (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 dark:bg-red-900/20 dark:border-red-800 px-4 py-3 text-sm text-red-700 dark:text-red-400">
          Something went wrong loading data. <button onClick={() => { setError(false); fetchServices(); }} className="font-medium underline hover:no-underline">Try again</button>
        </div>
      )}

      {/* Filter tabs — show if there are both services and classes */}
      {services.length > 0 && services.some(s => s.is_class) && (
        <div className="mt-4 flex gap-1 rounded-lg bg-gray-100 dark:bg-gray-800 p-1 w-fit">
          {(['all', 'services', 'classes'] as const).map(tab => (
            <button
              key={tab}
              onClick={() => setFilterTab(tab)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${
                filterTab === tab ? 'bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 shadow-sm' : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300'
              }`}
            >
              {tab === 'all' ? 'All' : tab === 'services' ? 'Services' : 'Classes'}
              <span className="ml-1 text-gray-400">
                {tab === 'all' ? services.length : tab === 'services' ? services.filter(s => !s.is_class).length : services.filter(s => s.is_class).length}
              </span>
            </button>
          ))}
        </div>
      )}

      {services.length === 0 ? (
        <EmptyState
          icon="🛎️"
          title={`No ${(labels.serviceNamePlural || 'services').toLowerCase()} yet`}
          description={`Add the ${(labels.serviceNamePlural || 'services').toLowerCase()} you offer so customers can request them on WhatsApp.`}
          actionLabel={`Add your first ${(labels.serviceName || 'service').toLowerCase()}`}
          onAction={openAdd}
          tip={`Start with your most popular ${(labels.serviceName || 'service').toLowerCase()} — you can add more anytime.`}
        />
      ) : (
        <div className="mt-6 space-y-3">
          {services.filter(s => filterTab === 'all' ? true : filterTab === 'classes' ? s.is_class : !s.is_class).map((service) => (
            <div
              key={service.id}
              onClick={() => openEdit(service)}
              className={`cursor-pointer rounded-xl border bg-white dark:bg-gray-800 p-4 transition hover:shadow-sm ${
                service.status === 'active' ? 'border-gray-100 dark:border-gray-700 hover:border-gray-200 dark:hover:border-gray-600' : 'border-gray-100 dark:border-gray-700 opacity-60'
              }`}
            >
              <div className="flex items-center justify-between">
                <div className="flex min-w-0 flex-1 items-center gap-3 pr-4">
                  {/* Thumbnail */}
                  {service.image_url && (
                    <img
                      src={service.image_url}
                      alt={service.name}
                      className="h-10 w-10 shrink-0 rounded-lg border border-gray-100 object-cover"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{service.name}</h3>
                      {service.is_featured && (
                        <span className="text-amber-400" title="Featured">&#9733;</span>
                      )}
                      {service.status === 'archived' && <StatusBadge status={service.status} />}
                    </div>
                    {service.category?.trim() && (
                      <span className="mt-0.5 inline-block max-w-full break-words rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-500 dark:bg-gray-700 dark:text-gray-400">{service.category}</span>
                    )}
                    {service.onboarding_catalog_import_id && !service.is_active && <p className="mt-1 text-xs text-amber-700">Set duration and availability before activating this imported service.</p>}
                    {service.description && (
                      <p className="mt-0.5 text-xs text-gray-500 line-clamp-1">{service.description}</p>
                    )}
                    <div className="mt-1.5 flex items-center gap-3 text-xs text-gray-500 dark:text-gray-400">
                      <span className="font-medium text-gray-900 dark:text-gray-100">
                        {priceLabel(service)}
                      </span>
                      {service.duration_minutes && (
                        <span>{service.duration_minutes} min</span>
                      )}
                      {service.deposit_amount > 0 && (
                        <span>Deposit: {formatCurrency(service.deposit_amount, country)}{service.is_class ? ' per spot' : ''}</span>
                      )}
                      {service.available_days?.length > 0 && (
                        <span>{service.available_days.map(d => d.slice(0, 3)).join(', ')}</span>
                      )}
                      {service.requires_staff && service.staff_ids?.length > 0 && (
                        <span>{service.staff_ids.length} staff</span>
                      )}
                      {service.is_package && <span className="text-brand font-medium">Package</span>}
                      {service.is_class && <span className="text-blue-600 font-medium">Class</span>}
                      {service.is_class && service.class_schedule?.length > 0 && (
                        <span>{service.class_schedule.map(cs => cs.day.slice(0, 3)).join('/')}{service.class_schedule[0]?.time ? ` ${service.class_schedule[0].time}` : ''}</span>
                      )}
                      {(service.gallery_urls || []).length > 0 && <span>{service.gallery_urls.length} photos</span>}
                    </div>
                  </div>
                </div>

                {service.status !== 'archived' && (
                  <button
                    type="button"
                    aria-label={`${service.status === 'active' ? 'Active' : 'Inactive'}: ${service.name}`}
                    aria-pressed={service.status === 'active'}
                    aria-busy={statusPending.has(service.id)}
                    disabled={statusPending.has(service.id)}
                    onClick={event => { event.stopPropagation(); void toggleServiceStatus(service); }}
                    className="mr-2 min-h-[44px] min-w-[44px] shrink-0 rounded-lg border border-gray-200 px-3 text-xs font-medium text-gray-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand disabled:cursor-wait dark:border-gray-600 dark:text-gray-200"
                  >
                    {service.status === 'active' ? 'Active' : 'Inactive'}
                  </button>
                )}
                <svg aria-hidden="true" className="h-4 w-4 shrink-0 text-gray-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                </svg>
              </div>
              {statusErrors[service.id] && <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">{statusErrors[service.id]}</p>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Status badge ──
function StatusBadge({ status }: { status: string }) {
  if (status === 'active') return null; // active is the default, no badge needed
  const styles =
    status === 'inactive'
      ? 'bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400'
      : 'bg-gray-50 dark:bg-gray-800 text-gray-400 dark:text-gray-500'; // archived
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs capitalize ${styles}`}>
      {status}
    </span>
  );
}

// ── Reusable toggle row ──
function ToggleRow({ label, description, checked, onChange }: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between rounded-lg border border-gray-100 dark:border-gray-700 bg-white dark:bg-gray-800 p-3">
      <div className="mr-3">
        <p className="text-sm font-medium text-gray-800 dark:text-gray-200">{label}</p>
        <p className="text-xs text-gray-400 dark:text-gray-500">{description}</p>
      </div>
      <button
        type="button"
        onClick={() => onChange(!checked)}
        className={`relative h-6 w-11 shrink-0 rounded-full transition ${checked ? 'bg-brand' : 'bg-gray-200'}`}
      >
        <div className="absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition" style={{ left: checked ? '22px' : '2px' }} />
      </button>
    </div>
  );
}
