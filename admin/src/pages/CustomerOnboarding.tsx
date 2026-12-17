import { FormEvent, useEffect, useRef, useState } from 'react';
import OnboardingCatalog from '@/components/OnboardingCatalog';
import AddressAutocomplete from '@/components/AddressAutocomplete';
import PhoneNumberInput, { phoneToE164, type PhoneValue } from '@/components/PhoneNumberInput';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { useOwnNumberOpen } from '@/hooks/useOwnNumberOpen';
import { SortableTh } from '@/components/SortableTh';
import { sortTime, useTableSort } from '@/lib/tableSort';
import { resolveOnboardingSelection } from '@/lib/onboardingOptions';
import { BUSINESS_NAME_MAX, EMAIL_MAX, FEATURES_REQUIRED, PERSON_NAME_MAX, WHATSAPP_NAME_REQUIRED, WHATSAPP_NAME_TOO_SHORT, businessNameProblem, cleanText, emailProblem, fullPhoneNumberMessage, normalizeEmail, normalizeWhatsAppName, personNameProblem } from '@shared/onboarding-fields';
import { TIMEZONE_REQUIRED, timezoneChoicesFor } from '@shared/business-timezones';
import { CAPABILITIES, CAPABILITY_TIER_REQUIREMENTS, PLAN_LABELS, tierMeetsRequirement, type CapabilityId, type SubscriptionTier } from '@shared/capabilities';

type Stage = 'form' | 'review';
interface QueueItem { id: string; target_email: string; business_id: string | null; status: string; intended_plan: SubscriptionTier; whatsapp_method: string; invite_sent_at: string | null; created_at: string; last_error: string | null }
interface AuthorityOptions {
  countries: Array<{ code: string; name: string; dialing_code: string; phone_digits?: number; phone_placeholder?: string }>;
  categories: Array<{ key: string; name: string }>;
}
interface FormState {
  owner_first_name: string; owner_last_name: string; owner_email: string; owner_phone: PhoneValue;
  business_name: string; country: string; timezone: string; category: string; city: string; state: string; postcode: string;
  address: string; business_phone: PhoneValue; bot_code: string; intended_plan: SubscriptionTier;
  capabilities: CapabilityId[]; whatsapp_method: 'shared' | 'dedicated';
}
const initial: FormState = { owner_first_name: '', owner_last_name: '', owner_email: '', owner_phone: { country: '', national: '' }, business_name: '', country: '', timezone: '', category: '', city: '', state: '', postcode: '', address: '', business_phone: { country: '', national: '' }, bot_code: '', intended_plan: 'free', capabilities: [], whatsapp_method: 'shared' };
type TextKey = 'owner_first_name' | 'owner_last_name' | 'owner_email' | 'business_name' | 'city' | 'state' | 'postcode';
type FieldKey = TextKey | 'owner_phone' | 'business_phone' | 'country' | 'timezone' | 'address' | 'category' | 'bot_code' | 'capabilities';
type FieldErrors = Partial<Record<FieldKey, string>>;
// The fields the server requires (lib/onboarding/admin-assisted.ts validateAdminOnboardingInput;
// WhatsApp Name and a feature for every new request). Owner phone, state and postcode stay optional.
const REQUIRED: ReadonlySet<FieldKey> = new Set<FieldKey>(['owner_first_name', 'owner_last_name', 'owner_email', 'business_name', 'business_phone', 'country', 'address', 'category', 'city', 'bot_code', 'capabilities']);
const LABELS: Record<FieldKey, string> = { owner_first_name: 'Owner first name', owner_last_name: 'Owner last name', owner_email: 'Owner email', owner_phone: 'Owner phone', business_name: 'Business name', business_phone: 'Business phone', country: 'Country', timezone: 'Time zone', address: 'Address', category: 'Category', city: 'City', state: 'State', postcode: 'Postcode', bot_code: 'WhatsApp Name', capabilities: 'Capabilities' };
// Browser autofill hints and format examples for each text field.
const TEXT_INPUTS: Record<TextKey, { type: string; autoComplete: string; placeholder: string; maxLength?: number }> = {
  owner_first_name: { type: 'text', autoComplete: 'given-name', placeholder: 'e.g. Ada', maxLength: PERSON_NAME_MAX },
  owner_last_name: { type: 'text', autoComplete: 'family-name', placeholder: 'e.g. Okafor', maxLength: PERSON_NAME_MAX },
  owner_email: { type: 'email', autoComplete: 'email', placeholder: 'e.g. ada@example.com', maxLength: EMAIL_MAX },
  business_name: { type: 'text', autoComplete: 'organization', placeholder: "e.g. Lolah's Kitchen", maxLength: BUSINESS_NAME_MAX },
  city: { type: 'text', autoComplete: 'address-level2', placeholder: 'e.g. Lagos' },
  state: { type: 'text', autoComplete: 'address-level1', placeholder: 'e.g. Lagos State' },
  postcode: { type: 'text', autoComplete: 'postal-code', placeholder: 'e.g. 100001' },
};
const fieldId = (key: FieldKey) => key === 'bot_code' ? 'whatsapp-name' : key === 'capabilities' ? `capability-${CAPABILITIES[0].id}` : `onboarding-${key.replace(/_/g, '-')}`;
const errorId = (key: FieldKey) => `onboarding-${key.replace(/_/g, '-')}-error`;
function RequiredMark() { return <span aria-hidden="true" data-required-mark className="ml-0.5 text-red-600">*</span>; }
function RequiredNote() { return <p className="text-xs text-gray-500"><span aria-hidden="true" className="text-red-600">*</span> required<span className="sr-only"> — fields marked with an asterisk must be filled in</span></p>; }

export default function CustomerOnboarding() {
  const [catalogue, setCatalogue] = useState<{id:string;customer:string}|null>(null);
  const [form, setForm] = useState(initial);
  const ownNumberOpen = useOwnNumberOpen();
  const [stage, setStage] = useState<Stage>('form');
  const [formPage, setFormPage] = useState<'owner' | 'business' | 'setup'>('owner');
  const [optionsLoading, setOptionsLoading] = useState(true);
  const [optionsError, setOptionsError] = useState('');
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [options, setOptions] = useState<AuthorityOptions>({ countries: [], categories: [] });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [focusRequest, setFocusRequest] = useState<{ key: FieldKey; tick: number } | null>(null);
  const [placesAvailable, setPlacesAvailable] = useState<boolean | null>(null);
  // True once the current address came from a Google suggestion (with its details), false after manual typing.
  const [addressPicked, setAddressPicked] = useState(false);
  // Google works but found nothing for the typed text (Owner 2026-12-15, "Yes, allow typing").
  const [addressNoMatch, setAddressNoMatch] = useState(false);
  const messageRef = useRef<HTMLDivElement>(null);
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const [lastCreated, setLastCreated] = useState<{ email: string; businessName: string; businessId: string | null } | null>(null);
  const queueSort = useTableSort(queue, {
    customer: i => i.target_email,
    status: i => i.status,
    plan: i => PLAN_LABELS[i.intended_plan],
    created: i => sortTime(i.created_at),
  });

  async function loadQueue() {
    setOptionsLoading(true);
    setOptionsError('');
    try {
      const response = await adminApiGet('/api/admin/onboarding');
      if (!response.ok) throw new Error('Unable to load supported countries and categories.');
      const payload = await response.json();
      const nextOptions = {
        countries: Array.isArray(payload.options?.countries) ? payload.options.countries : [],
        categories: Array.isArray(payload.options?.categories) ? payload.options.categories : [],
      };
      if (!nextOptions.countries.length || !nextOptions.categories.length) {
        throw new Error('No active countries or categories are available. Contact platform support.');
      }
      setQueue(payload.onboardings || []);
      setOptions(nextOptions);
      setForm(current => {
        const country = resolveOnboardingSelection(nextOptions.countries.map((c: { code: string }) => c.code), current.country);
        const known = (code: string) => nextOptions.countries.some((c: { code: string }) => c.code === code);
        return {
          ...current,
          country,
          category: resolveOnboardingSelection(nextOptions.categories.map((c: { key: string }) => c.key), current.category, 'other'),
          business_phone: { ...current.business_phone, country },
          owner_phone: { ...current.owner_phone, country: known(current.owner_phone.country) ? current.owner_phone.country : country },
        };
      });
    } catch (error) {
      setOptionsError(error instanceof Error ? error.message : 'Unable to load onboarding options.');
      setOptions({ countries: [], categories: [] });
    } finally {
      setOptionsLoading(false);
    }
  }
  useEffect(() => { void loadQueue(); }, []);
  // Errors are shown next to their fields; the first invalid one gets focus (and is scrolled to).
  useEffect(() => {
    if (!focusRequest) return;
    const element = document.getElementById(fieldId(focusRequest.key));
    element?.scrollIntoView?.({ block: 'center' });
    element?.focus();
  }, [focusRequest]);
  // A page-level message (options, server result) must not appear off screen.
  useEffect(() => { if (message) messageRef.current?.scrollIntoView?.({ block: 'nearest' }); }, [message]);
  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm(current => ({ ...current, [key]: value }));
    clearError(key as FieldKey);
  }
  function clearError(key: FieldKey) { setErrors(current => (current[key] ? { ...current, [key]: undefined } : current)); }
  // The business phone must be in the business's country (the server's rule), so its flag and the Country follow each other.
  function setCountry(code: string) {
    setForm(current => ({
      ...current,
      country: code,
      // A zone belongs to its country (the US and Canada each have their own list).
      timezone: '',
      business_phone: { ...current.business_phone, country: code },
      owner_phone: current.owner_phone.national ? current.owner_phone : { ...current.owner_phone, country: code },
    }));
    // A Google pick belongs to the old country.
    setAddressPicked(false);
    setAddressNoMatch(false);
    clearError('country'); clearError('timezone'); clearError('business_phone');
  }
  const countryOf = (code: string) => options.countries.find(c => c.code === code);
  function phoneError(key: 'owner_phone' | 'business_phone', value: PhoneValue): string | undefined {
    if (!value.national.trim()) return REQUIRED.has(key) ? `${LABELS[key]} is required` : undefined;
    const country = countryOf(value.country);
    if (phoneToE164(value.national, country)) return undefined;
    return fullPhoneNumberMessage(country?.dialing_code || '', Number(country?.phone_digits) || 10, LABELS[key]);
  }
  /** Mirrors the server's country check (lib/onboarding/validation.ts) for the optional owner phone. */
  function ownerPhoneCountryError(): string | undefined {
    const phone = phoneToE164(form.owner_phone.national, countryOf(form.owner_phone.country));
    if (!phone) return undefined;
    const matches = options.countries.filter(c => c.dialing_code && phone.startsWith(c.dialing_code));
    if (!matches.length || matches.some(c => c.code === form.country)) return undefined;
    const business = countryOf(form.country);
    return `Owner phone must be a ${business?.name || form.country} number (${business?.dialing_code || ''}), the business's country`;
  }
  function validatePage(page: typeof formPage): Array<[FieldKey, string]> {
    const found: Array<[FieldKey, string]> = [];
    const requireText = (key: TextKey | 'address') => { if (!cleanText(form[key])) found.push([key, `${LABELS[key]} is required`]); };
    const check = (key: FieldKey, problem: string | null) => { if (problem) found.push([key, problem]); };
    if (page === 'owner') {
      // The same rules the server applies (shared/onboarding-fields).
      check('owner_first_name', personNameProblem(form.owner_first_name, LABELS.owner_first_name));
      check('owner_last_name', personNameProblem(form.owner_last_name, LABELS.owner_last_name));
      check('owner_email', emailProblem(form.owner_email));
      const ownerPhone = phoneError('owner_phone', form.owner_phone);
      if (ownerPhone) found.push(['owner_phone', ownerPhone]);
    } else if (page === 'business') {
      // Same required fields and rules as Get Started (Owner request 2026-11-18), in page order.
      check('business_name', businessNameProblem(form.business_name));
      const businessPhone = phoneError('business_phone', form.business_phone);
      if (businessPhone) found.push(['business_phone', businessPhone]);
      // Owner decision 2026-12-17: the US and Canada have several zones, so one is picked (the server checks it too).
      if (timezoneChoicesFor(form.country).length && !timezoneChoicesFor(form.country).some(choice => choice.value === form.timezone)) found.push(['timezone', TIMEZONE_REQUIRED]);
      requireText('address');
      // Owner decision 2026-12-15 ("Google when available"): when Google address search loaded,
      // the address must be picked from a suggestion; otherwise manual entry is allowed. City stays required.
      // Owner 2026-12-15 ("Yes, allow typing"): an address Google doesn't know (no suggestions) may be typed.
      if (cleanText(form.address) && placesAvailable === true && !addressPicked && !addressNoMatch) found.push(['address', 'Pick the address from the Google suggestions']);
      // Still loading (the loader gives up after 15 seconds): don't accept a typed address yet.
      else if (cleanText(form.address) && placesAvailable === null && !addressPicked) found.push(['address', 'Google address search is still loading. Wait a moment, then pick the address from the suggestions']);
      requireText('city');
      if (!form.bot_code) found.push(['bot_code', WHATSAPP_NAME_REQUIRED]);
      else if (form.bot_code.length < 2) found.push(['bot_code', WHATSAPP_NAME_TOO_SHORT]);
    } else if (!form.capabilities.length) {
      found.push(['capabilities', FEATURES_REQUIRED]);
    }
    return found;
  }
  function showErrors(found: Array<[FieldKey, string]>) {
    setErrors(Object.fromEntries(found));
    setFocusRequest(current => ({ key: found[0][0], tick: (current?.tick || 0) + 1 }));
  }
  const [checkingName, setCheckingName] = useState(false);
  /** Same availability check as create (GET /api/admin/onboarding?whatsapp_name=). Returns the "taken" message, if any. */
  async function whatsappNameTaken(): Promise<string | undefined> {
    setCheckingName(true);
    try {
      const response = await adminApiGet(`/api/admin/onboarding?whatsapp_name=${encodeURIComponent(form.bot_code)}`);
      const result = await response.json().catch(() => ({}));
      if (response.ok && result.available === false) return result.error || 'This WhatsApp Name is already taken';
      return undefined; // Unreachable check: create checks again and refuses a taken name.
    } catch {
      return undefined;
    } finally {
      setCheckingName(false);
    }
  }
  async function review(event: FormEvent) {
    event.preventDefault();
    setMessage('');
    if (optionsLoading || optionsError || !options.countries.some(c => c.code === form.country) || !options.categories.some(c => c.key === form.category)) {
      setMessage('Select a supported country and category after the options have loaded.');
      return;
    }
    const found = validatePage(formPage);
    if (found.length) { showErrors(found); return; }
    setErrors({});
    if (formPage === 'owner') { setFormPage('business'); return; }
    if (formPage === 'business') {
      // The owner phone's country is checked once the business's country is known.
      const ownerCountry = ownerPhoneCountryError();
      if (ownerCountry) { setFormPage('owner'); showErrors([['owner_phone', ownerCountry]]); return; }
      const taken = await whatsappNameTaken();
      if (taken) { showErrors([['bot_code', taken]]); return; }
      setFormPage('setup'); return;
    }
    setStage('review');
  }
  async function create() {
    setBusy(true); setMessage('');
    try {
      const { owner_phone, business_phone, ...rest } = form;
      // Sent cleaned, as the server stores it.
      const payload = {
        ...rest,
        owner_first_name: cleanText(rest.owner_first_name),
        owner_last_name: cleanText(rest.owner_last_name),
        owner_email: normalizeEmail(rest.owner_email),
        business_name: cleanText(rest.business_name),
        city: cleanText(rest.city),
        state: cleanText(rest.state),
        postcode: cleanText(rest.postcode),
        address: cleanText(rest.address),
        owner_phone: phoneToE164(owner_phone.national, countryOf(owner_phone.country)) || '',
        business_phone: phoneToE164(business_phone.national, countryOf(business_phone.country)) || '',
        request_key: requestKey,
      };
      const response = await adminApiFetch('/api/admin/onboarding', payload);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Onboarding failed');
      setLastCreated({ email: form.owner_email, businessName: form.business_name, businessId: result.onboarding?.business_id || null });
      const resetCountry = options.countries[0]?.code || '';
      setForm({ ...initial, country: resetCountry, owner_phone: { country: resetCountry, national: '' }, business_phone: { country: resetCountry, national: '' }, category: options.categories.find(c => c.key === 'other')?.key || options.categories[0]?.key || '' }); setAddressPicked(false); setAddressNoMatch(false); setRequestKey(crypto.randomUUID()); setFormPage('owner'); setStage('form'); setMessage('Activation invitation sent. Customer action is now required.'); await loadQueue();
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Onboarding failed'); }
    setBusy(false);
  }
  async function action(id: string, actionName: 'resend' | 'cancel' | 'retry' | 'change_plan', extra: Record<string, unknown> = {}) {
    setBusy(true); setMessage('');
    const response = await adminApiFetch(`/api/admin/onboarding/${id}`, { action: actionName, ...extra });
    const result = await response.json();
    setMessage(response.ok ? (actionName === 'resend' ? 'Activation email resent.' : actionName === 'retry' ? 'Provisioning retried.' : actionName === 'change_plan' ? 'Intended plan updated.' : 'Pending onboarding cancelled.') : result.error || 'Action failed');
    await loadQueue(); setBusy(false);
  }

  const businessCountry = countryOf(form.country);
  const ownerPhoneCountry = countryOf(form.owner_phone.country);
  const errorText = (key: FieldKey) => errors[key] ? <p id={errorId(key)} className="mt-1 text-xs font-medium text-red-600">{errors[key]}</p> : null;
  const describe = (key: FieldKey, helpId?: string) => [helpId, errors[key] ? errorId(key) : undefined].filter(Boolean).join(' ') || undefined;
  const labelRow = (key: FieldKey) => <div className="flex items-baseline"><label htmlFor={fieldId(key)} className="block text-sm font-medium text-gray-700">{LABELS[key]}</label>{REQUIRED.has(key) && <RequiredMark />}</div>;
  const inputClass = (key: FieldKey, extra = '') => `mt-1 w-full rounded-lg border ${errors[key] ? 'border-red-500' : 'border-gray-300'} px-3 py-2 ${extra}`.trim();
  const field = (key: TextKey) => <div>{labelRow(key)}<input id={fieldId(key)} className={inputClass(key)} {...TEXT_INPUTS[key]} value={form[key]} onChange={event => set(key, event.target.value)} required={REQUIRED.has(key)} aria-invalid={errors[key] ? true : undefined} aria-describedby={describe(key)} />{errorText(key)}</div>;
  const phoneField = (key: 'owner_phone' | 'business_phone', helpId: string, help: string) => <div>{labelRow(key)}<PhoneNumberInput id={fieldId(key)} label={LABELS[key]} countries={options.countries} value={form[key]} placeholder={countryOf(form[key].country)?.phone_placeholder ? `e.g. ${countryOf(form[key].country)!.phone_placeholder}` : undefined} required={REQUIRED.has(key)} invalid={!!errors[key]} describedBy={describe(key, helpId)} onChange={value => { if (key === 'business_phone' && value.country !== form.business_phone.country) setCountry(value.country); else set(key, value); }} /><span id={helpId} className="block pt-1 text-xs text-gray-500">{help}</span>{errorText(key)}</div>;
  return <div className="space-y-8">
    <div><h1 className="text-2xl font-bold text-gray-900">Customer onboarding</h1><p className="mt-1 text-sm text-gray-500">The same business setup as Get Started, prepared by an admin. The customer retains control of credentials, consent, billing, and Meta authorization.</p></div>
    <div className="flex flex-wrap gap-2" aria-label="Onboarding steps">
      {(['owner', 'business', 'setup', 'review'] as const).map((step, i) => <span key={step} className={`rounded-full px-3 py-1.5 text-xs font-semibold ${(stage === 'review' ? step === 'review' : formPage === step) ? 'bg-brand text-white' : 'bg-gray-100 text-gray-500'}`}>{i + 1}. {({ owner: 'Owner', business: 'Business & country', setup: 'Plan & WhatsApp', review: 'Review & invite' } as const)[step]}</span>)}
    </div>
    {optionsLoading && <p role="status" className="rounded-lg bg-gray-50 p-4 text-sm text-gray-700">Loading supported countries and categories…</p>}
    {optionsError && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">{optionsError} <button type="button" className="ml-2 font-semibold underline" onClick={() => void loadQueue()}>Retry</button></div>}
    {message && <div ref={messageRef} role="status" className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-800">{message}</div>}
    {lastCreated && <section aria-label="Customer activation next steps" className="rounded-xl border border-green-200 bg-green-50 p-4">
      <h2 className="text-base font-bold text-green-900">Invitation sent — customer activation required</h2>
      <p className="mt-1 text-sm text-green-900">{lastCreated.businessName} was prepared for {lastCreated.email}. The owner must activate their account, accept terms and privacy requirements, and complete any payment or Meta authorization themselves.</p>
      <p className="mt-2 text-xs text-green-800">A QR code or working WhatsApp link should be shared only after the allocated channel is confirmed ready. You can prepare the catalogue before activation. The owner activates the account and reviews, edits or deletes the items. Set up payout details after activation.</p>
      {lastCreated.businessId && <a href={'/businesses?business=' + encodeURIComponent(lastCreated.businessId)} className="mt-2 inline-block text-sm font-semibold text-green-900 underline">View business setup</a>}
      <button type="button" className="ml-4 text-sm font-semibold text-green-900 underline" onClick={() => setLastCreated(null)}>Dismiss</button>
    </section>}
    <section className="rounded-xl border border-gray-200 bg-white p-6">
      {(optionsLoading || optionsError || !options.countries.length || !options.categories.length) ? <p className="text-sm text-gray-600">Onboarding is unavailable until the supported country and category options load successfully.</p> : stage === 'form' ? <form onSubmit={review} noValidate className="space-y-6">
        {formPage === 'owner' && <><h2 className="text-lg font-semibold text-gray-900">Business owner</h2><p className="text-sm text-gray-500">We will invite the owner to set their own password and complete consent.</p><RequiredNote /><div className="grid gap-4 md:grid-cols-2">{field('owner_first_name')}{field('owner_last_name')}{field('owner_email')}{phoneField('owner_phone', 'owner-phone-help', `Optional. Full number: ${ownerPhoneCountry?.dialing_code || '—'} followed by ${Number(ownerPhoneCountry?.phone_digits) || 10} digits`)}</div></>}
        {formPage === 'business' && <><h2 className="text-lg font-semibold text-gray-900">Business details</h2><RequiredNote /><div className="grid gap-4 md:grid-cols-2">{field('business_name')}{phoneField('business_phone', 'business-phone-help', `Full number: ${businessCountry?.dialing_code || '—'} followed by ${Number(businessCountry?.phone_digits) || 10} digits`)}<div className="md:col-span-2">{labelRow('country')}<select id={fieldId('country')} aria-label="Country code" className={inputClass('country')} value={form.country} onChange={event => setCountry(event.target.value)} required>{options.countries.map(country => <option key={country.code} value={country.code}>{country.name} ({country.code})</option>)}</select><span className="block pt-1 text-xs text-gray-500">Country dialing code: {businessCountry?.dialing_code || '—'}</span>{errorText('country')}</div>{timezoneChoicesFor(form.country).length > 0 && <div className="md:col-span-2"><div className="flex items-baseline"><label htmlFor={fieldId('timezone')} className="block text-sm font-medium text-gray-700">{LABELS.timezone}</label><RequiredMark /></div><select id={fieldId('timezone')} className={inputClass('timezone')} value={form.timezone} onChange={event => set('timezone', event.target.value)} required aria-invalid={errors.timezone ? true : undefined} aria-describedby={describe('timezone', 'timezone-help')}><option value="" disabled>{TIMEZONE_REQUIRED}</option>{timezoneChoicesFor(form.country).map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}</select><span id="timezone-help" className="block pt-1 text-xs text-gray-500">Booking times and reminders use this time zone.</span>{errorText('timezone')}</div>}<div className="md:col-span-2">{labelRow('address')}<AddressAutocomplete id={fieldId('address')} ariaLabel="Address" value={form.address} countryCode={form.country} required ariaInvalid={!!errors.address} ariaDescribedBy={describe('address', 'address-help')} onAvailabilityChange={setPlacesAvailable} onNoMatchChange={setAddressNoMatch} className={inputClass('address')} onChange={(address, fields) => { setAddressPicked(!!fields); setForm(current => ({ ...current, address: fields?.address || address, ...(fields ? { city: fields.city, state: fields.state, postcode: fields.postcode } : {}) })); clearError('address'); if (fields?.city) clearError('city'); }} /><span id="address-help" className="block pt-1 text-xs text-gray-500">{placesAvailable === false ? "Google address search isn't available right now. Type the address, then fill in City (and State and Postcode if you know them)." : placesAvailable === true && addressNoMatch && !addressPicked ? "Google couldn't find this address. Check it, then fill in City (and State and Postcode if you know them)." : 'Start typing and pick the address from the Google suggestions. City, State and Postcode fill in for you.'}</span>{errorText('address')}</div><div>{labelRow('category')}<select id={fieldId('category')} aria-label="Category key" className={inputClass('category')} value={form.category} onChange={event => set('category', event.target.value)} required>{options.categories.map(category => <option key={category.key} value={category.key}>{category.name}</option>)}</select>{errorText('category')}</div>{field('city')}{field('state')}{field('postcode')}<div className="md:col-span-2"><div className="flex items-baseline"><label htmlFor="whatsapp-name" className="block text-sm font-medium text-gray-700">Your WhatsApp Name</label><RequiredMark /></div><p id="whatsapp-name-help" className="mt-1 text-xs text-gray-500">This is the name people will text to the Waaiio WhatsApp number to find and interact with the business. It also appears in their WhatsApp link. Pick something short, memorable, and easy to spell.</p><input id="whatsapp-name" aria-describedby={describe('bot_code', 'whatsapp-name-help')} aria-invalid={errors.bot_code ? true : undefined} className={inputClass('bot_code', 'font-mono uppercase')} type="text" placeholder="e.g. LOLAH-BEAUTY" value={form.bot_code} onChange={event => set('bot_code', normalizeWhatsAppName(event.target.value))} required minLength={2} />{errorText('bot_code')}</div></div></>}
        {formPage === 'setup' && <><h2 className="text-lg font-semibold text-gray-900">Capabilities, plan, and WhatsApp</h2><div className="grid gap-4 md:grid-cols-2"><label className="text-sm font-medium text-gray-700">Starting plan<select className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2" value={form.intended_plan} onChange={event => set('intended_plan', event.target.value as SubscriptionTier)}>{Object.entries(PLAN_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select><span className="mt-1 block text-xs text-gray-500">Paid selection records intent only; checkout remains customer-owned.</span></label><label className="text-sm font-medium text-gray-700">WhatsApp method<select className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2" value={form.whatsapp_method} onChange={event => set('whatsapp_method', event.target.value as FormState['whatsapp_method'])}><option value="shared">Shared number</option><option value="dedicated" disabled={!ownNumberOpen}>{ownNumberOpen ? "Business's own number (the owner connects it with Facebook)" : "Business's own number — coming soon"}</option></select></label></div>
        <RequiredNote /><fieldset aria-describedby={form.capabilities.length === 0 ? errorId('capabilities') : undefined}><legend className="text-sm font-semibold text-gray-800">Capabilities<RequiredMark /></legend><div className="mt-2 grid gap-2 md:grid-cols-3">{CAPABILITIES.map(cap => { const tier = CAPABILITY_TIER_REQUIREMENTS[cap.id]; return <label key={cap.id} className="flex gap-2 rounded-lg border border-gray-200 p-3 text-sm"><input id={`capability-${cap.id}`} type="checkbox" checked={form.capabilities.includes(cap.id)} onChange={event => set('capabilities', event.target.checked ? [...form.capabilities, cap.id] : form.capabilities.filter(item => item !== cap.id))} /><span>{cap.label}{!tierMeetsRequirement(form.intended_plan, tier) && <>{' '}<span className="inline-block rounded bg-amber-50 px-1.5 py-0.5 text-xs font-medium text-amber-800">{PLAN_LABELS[tier]} — included in 14-day trial</span></>}</span></label>; })}</div>{form.capabilities.length === 0 && <p id={errorId('capabilities')} className={`mt-2 text-xs ${errors.capabilities ? 'font-medium text-red-600' : 'text-red-500'}`}>{FEATURES_REQUIRED}</p>}</fieldset>
        <p className="rounded-lg bg-blue-50 p-3 text-sm text-blue-800">{ownNumberOpen ? "Every shop starts on the shared number where its country has one. The owner connects their own number later, with their own Meta account and card. This choice doesn't connect anything." : "A business's own number is coming soon and can't be connected yet."}</p></>}
        <div className="flex gap-3">
          {formPage !== 'owner' && <button type="button" disabled={checkingName} onClick={() => setFormPage(formPage === 'setup' ? 'business' : 'owner')} className="rounded-lg border border-gray-300 px-5 py-2.5 font-semibold">Back</button>}
          <button disabled={checkingName} aria-busy={checkingName || undefined} className="rounded-lg bg-brand px-5 py-2.5 font-semibold text-white disabled:opacity-50">{formPage === 'setup' ? 'Review onboarding' : 'Continue'}</button>
        </div>
      </form> : <div className="space-y-5"><div><h2 className="text-lg font-semibold">Review before creation</h2><p className="text-sm text-amber-700">This sends a one-time activation link. No temporary password, paid entitlement, consent, or Meta connection will be created.</p></div><dl className="grid gap-3 rounded-lg bg-gray-50 p-4 text-sm md:grid-cols-2"><div><dt className="text-gray-500">Owner</dt><dd>{form.owner_first_name} {form.owner_last_name} · {form.owner_email}</dd></div><div><dt className="text-gray-500">Business</dt><dd>{form.business_name} · {form.city}, {form.country}{form.timezone ? ` · ${timezoneChoicesFor(form.country).find(choice => choice.value === form.timezone)?.label || form.timezone}` : ''}</dd></div><div><dt className="text-gray-500">Plan intent</dt><dd>{PLAN_LABELS[form.intended_plan]}</dd></div><div><dt className="text-gray-500">WhatsApp</dt><dd>{form.whatsapp_method}</dd></div><div className="md:col-span-2"><dt className="text-gray-500">Capabilities</dt><dd>{form.capabilities.join(', ')}</dd></div><div><dt className="text-gray-500">WhatsApp Name</dt><dd>{form.bot_code}</dd></div></dl><div className="flex gap-3"><button disabled={busy} onClick={create} className="rounded-lg bg-brand px-5 py-2.5 font-semibold text-white disabled:opacity-50">{busy ? 'Creating…' : 'Create and send invite'}</button><button disabled={busy} onClick={() => { setStage('form'); setFormPage('setup'); }} className="rounded-lg border border-gray-300 px-5 py-2.5">Back</button></div></div>}
    </section>
    {catalogue && <OnboardingCatalog key={catalogue.id} onboardingId={catalogue.id} customer={catalogue.customer} onClose={() => setCatalogue(null)} />}
    <section className="rounded-xl border border-gray-200 bg-white"><div className="border-b border-gray-200 p-5"><h2 className="font-semibold text-gray-900">Onboarding queue</h2></div><div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead className="bg-gray-50 text-gray-500"><tr><SortableTh {...queueSort.sortProps('customer')} className="p-3">Customer</SortableTh><SortableTh {...queueSort.sortProps('status')} className="p-3">Status</SortableTh><SortableTh {...queueSort.sortProps('plan')} className="p-3">Plan</SortableTh><SortableTh {...queueSort.sortProps('created')} className="p-3">Created</SortableTh><th className="p-3">Actions</th></tr></thead><tbody>{queueSort.sorted.map(item => <tr key={item.id} className="border-t border-gray-100"><td className="p-3">{item.target_email}</td><td className="p-3">{item.status}{item.last_error ? <span className="block text-xs text-red-600">{item.last_error}</span> : null}</td><td className="p-3">{['invite_sent', 'customer_action_required'].includes(item.status) ? <select aria-label={`Intended plan for ${item.target_email}`} disabled={busy} className="rounded border border-gray-300 px-2 py-1" value={item.intended_plan} onChange={event => action(item.id, 'change_plan', { intended_plan: event.target.value })}>{Object.entries(PLAN_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select> : PLAN_LABELS[item.intended_plan]}</td><td className="p-3">{new Date(item.created_at).toLocaleString()}</td><td className="p-3"><div className="flex gap-2">{item.business_id && <a className="text-brand underline" href={`/businesses?business=${item.business_id}`}>Business</a>}{['customer_action_required','active','cancelled'].includes(item.status) && <button disabled={busy} className="text-brand underline" onClick={() => setCatalogue({id:item.id,customer:item.target_email})}>{item.status === 'customer_action_required' ? 'Import catalogue' : 'View catalogue imports'}</button>}{['invite_sent', 'customer_action_required'].includes(item.status) && <button disabled={busy} className="text-brand underline" onClick={() => action(item.id, 'resend')}>Resend</button>}{item.status === 'failed' && <button disabled={busy} className="text-brand underline" onClick={() => action(item.id, 'retry')}>Retry</button>}{!['active', 'cancelled'].includes(item.status) && <button disabled={busy} className="text-red-600 underline" onClick={() => action(item.id, 'cancel')}>Cancel</button>}</div></td></tr>)}</tbody></table>{queue.length === 0 && <p className="p-6 text-sm text-gray-500">No assisted onboarding records yet.</p>}</div></section>
  </div>;
}
