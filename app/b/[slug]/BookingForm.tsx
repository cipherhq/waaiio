'use client';

import type { TaxSnapshot } from '@/lib/tax/calculation';

import { useState, useEffect, useCallback } from 'react';
import { PhoneInput } from '@/components/auth/PhoneInput';
import { type CountryCode } from '@/lib/constants';
import { IntakeFormView } from '@/components/intake/IntakeFormView';
import {
  applicablePreBookingQuestions, preBookingTypeForWebItem, PRE_BOOKING_ANSWER_MAX, PRE_BOOKING_ANSWER_REQUIRED_ERROR,
  type PublicPreBookingQuestion,
} from '@/lib/bookings/pre-booking-answers';

// ── Types ──

interface BusinessInfo {
  id: string;
  name: string;
  slug: string;
  logo_url: string | null;
  description: string | null;
  address: string | null;
  operating_hours: Record<string, { open?: string; close?: string; closed?: boolean }> | null;
  country_code: string;
  /** White-label shops never show Waaiio branding (Owner 2027-01-01). */
  whiteLabel?: boolean;
}

interface ServiceInfo {
  id: string;
  name: string;
  description: string | null;
  price: number;
  deposit_amount: number | null;
  duration_minutes: number;
  image_url: string | null;
  is_dropoff: boolean;
  is_appointment?: boolean;
  /** #1180: a class service, so class questions apply. */
  is_class?: boolean;
  /** #963: the service links a client intake form, so the phone number is required. */
  has_form?: boolean;
}

interface TimeSlot {
  time: string;
  available: number;
}

interface BookingFormProps {
  business: BusinessInfo;
  services: ServiceInfo[];
  /** #1180: the business's pre-booking questions (public fields only). */
  preBookingQuestions?: PublicPreBookingQuestion[];
  /** #1723 F16: the server-rendered "Questions" section, shown under the form (not on the confirmation screen). */
  questions?: React.ReactNode;
}

/** #1180 F14: the questions that apply to this item, with the same rule the server uses. */
function questionsForItem(questions: PublicPreBookingQuestion[], svc: ServiceInfo | null): PublicPreBookingQuestion[] {
  if (!svc) return [];
  return applicablePreBookingQuestions(questions, preBookingTypeForWebItem({ isAppointment: !!svc.is_appointment, isClass: !!svc.is_class })) as PublicPreBookingQuestion[];
}

// ── Helpers ──

const STEPS = ['Service', 'Date', 'Time', 'Details', 'Confirm'] as const;

function getCurrencySymbol(cc: string): string {
  const map: Record<string, string> = { NG: '\u20a6', GH: 'GH\u20b5', GB: '\u00a3', CA: '$', US: '$' };
  return map[cc] || '$';
}

function formatPrice(amount: number, cc: string): string {
  return `${getCurrencySymbol(cc)}${amount.toLocaleString()}`;
}

function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function getNext30Days(operatingHours: BusinessInfo['operating_hours']): { date: string; label: string; dayName: string; closed: boolean }[] {
  const days: { date: string; label: string; dayName: string; closed: boolean }[] = [];
  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const now = new Date();

  for (let i = 0; i < 30; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() + i);
    const dateStr = d.toISOString().split('T')[0];
    const dayName = dayNames[d.getDay()];
    const closed = operatingHours?.[dayName]?.closed === true;

    days.push({
      date: dateStr,
      label: d.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short' }),
      dayName,
      closed,
    });
  }

  return days;
}

// ── Step Indicator ──

function StepIndicator({ currentStep }: { currentStep: number }) {
  return (
    <div className="flex items-center justify-center gap-2 mb-6">
      {STEPS.map((label, i) => {
        const stepNum = i + 1;
        const isActive = stepNum === currentStep;
        const isComplete = stepNum < currentStep;

        return (
          <div key={label} className="flex items-center gap-2">
            <div
              className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-semibold transition-colors ${
                isActive
                  ? 'bg-brand text-white'
                  : isComplete
                    ? 'bg-brand-100 text-brand-700'
                    : 'bg-gray-100 text-gray-400'
              }`}
            >
              {isComplete ? (
                <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
              ) : (
                stepNum
              )}
            </div>
            {i < STEPS.length - 1 && (
              <div className={`hidden sm:block h-0.5 w-6 ${isComplete ? 'bg-brand-300' : 'bg-gray-200'}`} />
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── Main Component ──

export default function BookingForm({ business, services, preBookingQuestions = [], questions }: BookingFormProps) {
  const [step, setStep] = useState(1);
  const [taxQuote, setTaxQuote] = useState<{ total: number; deposit: number; tax_snapshot: TaxSnapshot | null } | null>(null);
  const [selectedService, setSelectedService] = useState<ServiceInfo | null>(null);
  const [selectedDate, setSelectedDate] = useState('');
  const [selectedTime, setSelectedTime] = useState('');
  const [guestName, setGuestName] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [guestPhone, setGuestPhone] = useState('');
  const [termsNeedRefresh, setTermsNeedRefresh] = useState(false);
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  const [emailVerified, setEmailVerified] = useState(false);
  const [otpSent, setOtpSent] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [otpLoading, setOtpLoading] = useState(false);
  const [otpError, setOtpError] = useState('');
  const [otpToken, setOtpToken] = useState('');
  const [otpChallengeId, setOtpChallengeId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);
  const [referenceCode, setReferenceCode] = useState('');
  // #963 client intake form: answered inside the page before booking (before-booking
  // forms), or linked from the confirmation screen (after-booking forms).
  const [intake, setIntake] = useState<{ id: string; token: string | null; done: boolean } | null>(null);
  const [intakeLoading, setIntakeLoading] = useState(false);
  const [intakeUrl, setIntakeUrl] = useState('');
  const onIntakeDone = useCallback(() => setIntake(prev => (prev ? { ...prev, done: true } : prev)), []);
  const [slots, setSlots] = useState<TimeSlot[]>([]);
  const [loadingSlots, setLoadingSlots] = useState(false);
  // #1180 pre-booking questions: typed answers (kept on Back and failed submits),
  // per-question errors, and the "questions changed" stop (W1).
  const [pbqAnswers, setPbqAnswers] = useState<Record<string, string>>({});
  const [pbqErrors, setPbqErrors] = useState<Record<string, string>>({});
  const [questionsChanged, setQuestionsChanged] = useState(false);
  const itemQuestions = questionsForItem(preBookingQuestions, selectedService);

  const dates = getNext30Days(business.operating_hours);

  // Fetch slots when date changes
  const fetchSlots = useCallback(async () => {
    if (!selectedService || !selectedDate) return;
    setLoadingSlots(true);
    setSlots([]);
    setSelectedTime('');

    try {
      const params = new URLSearchParams({ businessId: business.id, date: selectedDate });
      if (selectedService.is_appointment) {
        params.set('appointmentId', selectedService.id);
      } else {
        params.set('serviceId', selectedService.id);
      }
      const res = await fetch(`/api/bookings/public/slots?${params}`);
      const data = await res.json();
      setSlots(data.slots || []);
    } catch {
      setSlots([]);
    } finally {
      setLoadingSlots(false);
    }
  }, [business.id, selectedService, selectedDate]);

  useEffect(() => {
    if (step === 3 && selectedDate && selectedService) {
      fetchSlots();
    }
  }, [step, selectedDate, selectedService, fetchSlots]);

  function goBack() {
    setError('');
    if (step > 1) setStep(step - 1);
  }

  function selectService(svc: ServiceInfo) {
    // F17: keep answers to questions that still apply to the new item, drop the rest.
    const stillApply = new Set(questionsForItem(preBookingQuestions, svc).map(q => q.id));
    setPbqAnswers(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => stillApply.has(id))));
    setPbqErrors({});
    setSelectedService(svc);
    setIntake(null); // another service never reuses a form answered for this one
    setSelectedDate('');
    setSelectedTime('');
    setStep(2);
  }

  function selectDate(dateStr: string) {
    setSelectedDate(dateStr);
    setSelectedTime('');
    // For drop-off services, skip time selection
    if (selectedService?.is_dropoff) {
      setSelectedTime('00:00');
      setStep(4);
    } else {
      setStep(3);
    }
  }

  function selectTime(time: string) {
    setSelectedTime(time);
    setStep(4);
  }

  async function sendOtp() {
    if (!guestEmail.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail)) {
      setOtpError('Enter a valid email first');
      return;
    }
    setOtpLoading(true); setOtpError('');
    try {
      const res = await fetch('/api/auth/email-otp', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: guestEmail.trim(), businessId: business.id }),
      });
      const d = await res.json();
      if (!res.ok) { setOtpError(d.error || 'Failed to send code'); }
      else { setOtpChallengeId(d.challengeId || ''); setOtpSent(true); }
    } catch { setOtpError('Network error'); }
    setOtpLoading(false);
  }

  async function verifyOtp() {
    if (!otpCode || otpCode.length !== 6) { setOtpError('Enter the 6-digit code'); return; }
    setOtpLoading(true); setOtpError('');
    try {
      const res = await fetch('/api/auth/email-otp?action=verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: guestEmail.trim(), code: otpCode, challengeId: otpChallengeId }),
      });
      const d = await res.json();
      if (d.verified) { setEmailVerified(true); setOtpToken(d.otpToken || ''); setOtpSent(false); }
      else { setOtpError(d.error || 'Invalid code'); }
    } catch { setOtpError('Network error'); }
    setOtpLoading(false);
  }

  const needsPhone = !!selectedService?.has_form && !selectedService.is_appointment;

  /** Asks whether this service needs a form before booking and, if so, opens it. */
  async function loadIntake(existingId?: string) {
    if (!selectedService || !needsPhone) { setIntake(null); return; }
    setIntakeLoading(true);
    try {
      const res = await fetch('/api/bookings/public/intake', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessSlug: business.slug, serviceId: selectedService.id,
          guestEmail: guestEmail.trim().toLowerCase(), guestPhone, otpToken,
          ...(existingId ? { intakeId: existingId } : {}),
        }),
      });
      const d = await res.json();
      if (!res.ok) { setError(d.error || 'Something went wrong. Please try again.'); setIntake(null); }
      else if (d.required) setIntake({ id: d.intakeId, token: d.token || null, done: !!d.submitted });
      else setIntake(null);
    } catch {
      setError('Something went wrong. Please try again.');
    }
    setIntakeLoading(false);
  }

  async function goToConfirm() {
    if (!guestName.trim() || !guestEmail.trim()) {
      setError('Please fill in your name and email.');
      return;
    }
    if (!emailVerified) {
      setError('Please verify your email first.');
      return;
    }
    if (needsPhone && guestPhone.replace(/\D/g, '').length < 6) {
      setError('Please add your phone number.');
      return;
    }
    // F16: a required question that applies must be answered before continuing.
    const missing: Record<string, string> = {};
    for (const q of itemQuestions) {
      if (q.required && !(pbqAnswers[q.id] || '').trim()) missing[q.id] = PRE_BOOKING_ANSWER_REQUIRED_ERROR;
    }
    setPbqErrors(missing);
    if (Object.keys(missing).length > 0) { setError(''); return; }
    setError(''); setTaxQuote(null); setAgreedToTerms(false);
    try {
      const response = await fetch('/api/bookings/public/create', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preview: true, businessSlug: business.slug,
          ...(selectedService?.is_appointment ? { appointmentId: selectedService.id } : { serviceId: selectedService?.id }),
          date: selectedDate, time: selectedTime, guestName: guestName.trim(), guestEmail: guestEmail.trim().toLowerCase(), guestPhone, otpToken }) });
      const quote = await response.json();
      if (!response.ok || !Number.isFinite(quote.total) || !Number.isFinite(quote.deposit)) { setError(quote.error || 'Could not verify the booking total. Please try again.'); return; }
      setTaxQuote(quote); setTermsNeedRefresh(false);
      if (quote.currentTerms) setSelectedService(current => current ? { ...current, price: quote.currentTerms.price, deposit_amount: quote.currentTerms.deposit } : current);
    } catch { setError('Could not verify the booking total. Please try again.'); return; }
    setStep(5);
    // Back then Continue reuses the same intake (kept if already answered); the server
    // opens a new one only if the service or phone no longer match it.
    await loadIntake(intake?.id);
  }

  async function handleBooking() {
    if (!selectedService || !selectedDate || !selectedTime) return;
    setSubmitting(true);
    setError('');

    try {
      const res = await fetch('/api/bookings/public/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessSlug: business.slug,
          ...(selectedService.is_appointment
            ? { appointmentId: selectedService.id }
            : { serviceId: selectedService.id }),
          date: selectedDate,
          time: selectedTime,
          guestName: guestName.trim(),
          guestEmail: guestEmail.trim().toLowerCase(),
          guestPhone: guestPhone || undefined,
          otpToken,
          ...(intake?.done ? { intakeId: intake.id } : {}),
          // #1180 S12: answers to the questions shown, and which of them were shown as required.
          answers: Object.fromEntries(itemQuestions
            .map(q => [q.id, (pbqAnswers[q.id] || '').trim()] as const)
            .filter(([, a]) => a.length > 0)),
          required_shown: itemQuestions.filter(q => q.required).map(q => q.id),
          expectedTerms: { price: selectedService.price, deposit: selectedService.deposit_amount ?? 0, country: business.country_code, quantity: 1, tax_snapshot: taxQuote?.tax_snapshot ?? null },
        }),
      });

      const data = await res.json();

      if (!res.ok) {
        if (data.code === 'terms_changed') {
          setAgreedToTerms(false); setTaxQuote(null); setStep(4);
          if (data.currentTerms && data.currentTerms.country === business.country_code
              && Number.isFinite(data.currentTerms.price) && data.currentTerms.price >= 0
              && Number.isFinite(data.currentTerms.deposit) && data.currentTerms.deposit >= 0) {
            setSelectedService({ ...selectedService, price: data.currentTerms.price, deposit_amount: data.currentTerms.deposit });
          } else {
            setTermsNeedRefresh(true);
          }
        }
        if (data.code === 'intake_required') await loadIntake(intake?.id);
        // W1 (F20/F21): the questions changed under the customer; nothing was booked.
        if (data.code === 'questions_changed') {
          setQuestionsChanged(true);
          setSubmitting(false);
          return;
        }
        // F16a: a missing or too-long answer goes back to Details, under that question.
        if ((data.code === 'answer_required' || data.code === 'answer_too_long' || data.code === 'answer_invalid') && typeof data.questionId === 'string') {
          setStep(4);
          setPbqErrors({ [data.questionId]: data.error || PRE_BOOKING_ANSWER_REQUIRED_ERROR });
          setError('');
          setSubmitting(false);
          return;
        }
        setError(data.error || 'Something went wrong. Please try again.');
        setSubmitting(false);
        return;
      }

      if (data.paymentUrl) {
        window.location.href = data.paymentUrl;
        return;
      }

      setReferenceCode(data.referenceCode || '');
      setIntakeUrl(typeof data.intakeUrl === 'string' ? data.intakeUrl : '');
      setSuccess(true);
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  const cc = business.country_code || 'NG';

  // ── Success State ──
  if (success) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50 p-4">
        <div className="w-full max-w-md rounded-2xl bg-white p-8 text-center shadow-sm">
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-green-100">
            <svg className="h-8 w-8 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
          </div>
          <h2 className="mt-4 text-xl font-bold text-gray-900">Booking Confirmed!</h2>
          <p className="mt-2 text-sm text-gray-500">
            Your booking with {business.name} has been confirmed.
          </p>
          {referenceCode && (
            <p className="mt-3 rounded-lg bg-gray-50 px-4 py-2 text-sm font-mono text-gray-700">
              Reference: {referenceCode}
            </p>
          )}
          {intakeUrl && (
            <div className="ph-no-capture mt-5 rounded-xl border border-violet-100 bg-violet-50 p-4 text-left">
              <p className="text-sm font-medium text-gray-900">{business.name} would like a few answers from you before your booking.</p>
              <a href={intakeUrl} target="_blank" rel="noopener noreferrer"
                className="mt-3 block w-full rounded-lg bg-brand py-2.5 text-center text-sm font-semibold text-white hover:bg-brand-600">
                Fill in your form
              </a>
              <p className="mt-2 text-xs text-gray-500">We also emailed you the link. Only {business.name} can see your answers.</p>
            </div>
          )}
          <p className="mt-4 text-xs text-gray-400">
            A confirmation has been sent to {guestEmail}.
          </p>
          <div className="mt-6">
            <button
              onClick={() => window.location.reload()}
              className="text-sm font-medium text-brand hover:text-brand-700"
            >
              Book another service
            </button>
          </div>
          {!business.whiteLabel && <PoweredByWaaiio />}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 pb-8">
      {/* Header */}
      <div className="bg-white border-b border-gray-100 px-4 py-5">
        <div className="mx-auto max-w-lg flex items-center gap-3">
          {business.logo_url ? (
            <img
              src={business.logo_url}
              alt={business.name}
              className="h-12 w-12 rounded-xl object-cover"
            />
          ) : (
            <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-brand text-lg font-bold text-white">
              {business.name.charAt(0)}
            </div>
          )}
          <div>
            <h1 className="text-lg font-bold text-gray-900">{business.name}</h1>
            {business.address && (
              <p className="text-xs text-gray-500">{business.address}</p>
            )}
          </div>
        </div>
      </div>

      <div className="mx-auto max-w-lg px-4 pt-6">
        <StepIndicator currentStep={step} />

        <div aria-live="polite" role="alert">
          {error && (
            <div className="mb-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">
              {error}
            </div>
          )}
        </div>

        {/* Step 1: Service Selection */}
        {step === 1 && (
          <div>
            <h2 className="mb-4 text-lg font-semibold text-gray-900">Choose a service</h2>
            {services.length === 0 ? (
              <p className="text-sm text-gray-500">No services available at this time.</p>
            ) : (
              <div className="space-y-3">
                {services.map((svc) => (
                  <button
                    key={svc.id}
                    onClick={() => selectService(svc)}
                    className="w-full text-left rounded-xl bg-white p-4 shadow-sm border border-gray-100 hover:border-brand-300 hover:shadow-md transition"
                  >
                    <div className="flex gap-3">
                      {svc.image_url && (
                        <img
                          src={svc.image_url}
                          alt={svc.name}
                          className="h-16 w-16 rounded-lg object-cover flex-shrink-0"
                        />
                      )}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-start justify-between gap-2">
                          <h3 className="font-semibold text-gray-900 truncate">{svc.name}</h3>
                          <span className="text-sm font-semibold text-brand whitespace-nowrap">
                            {svc.price > 0 ? formatPrice(svc.price, cc) : 'Free'}
                          </span>
                        </div>
                        {svc.description && (
                          <p className="mt-0.5 text-xs text-gray-500 line-clamp-2">
                            {svc.description}
                          </p>
                        )}
                        <div className="mt-1.5 flex items-center gap-3 text-xs text-gray-400">
                          {svc.duration_minutes > 0 && (
                            <span className="flex items-center gap-1">
                              <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                              </svg>
                              {formatDuration(svc.duration_minutes)}
                            </span>
                          )}
                          {svc.deposit_amount && svc.deposit_amount < svc.price && (
                            <span>Deposit: {formatPrice(svc.deposit_amount, cc)}</span>
                          )}
                        </div>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Step 2: Date Selection */}
        {step === 2 && selectedService && (
          <div>
            <BackButton onClick={goBack} />
            <h2 className="mb-1 text-lg font-semibold text-gray-900">Pick a date</h2>
            <p className="mb-4 text-sm text-gray-500">
              {selectedService.name} &middot; {formatDuration(selectedService.duration_minutes)}
            </p>
            <div className="flex gap-2 overflow-x-auto pb-2 -mx-1 px-1 scrollbar-hide">
              {dates.map((d) => {
                const isToday = d.date === new Date().toISOString().split('T')[0];
                return (
                  <button
                    key={d.date}
                    disabled={d.closed}
                    onClick={() => selectDate(d.date)}
                    className={`flex-shrink-0 flex flex-col items-center rounded-xl px-3 py-3 text-center transition min-w-[72px] ${
                      d.closed
                        ? 'bg-gray-50 text-gray-300 cursor-not-allowed'
                        : selectedDate === d.date
                          ? 'bg-brand text-white shadow-md'
                          : isToday
                            ? 'bg-brand-50 text-brand-700 border-2 border-brand-200 hover:border-brand-400'
                            : 'bg-white text-gray-700 border border-gray-100 hover:border-brand-300'
                    }`}
                  >
                    <span className="text-[10px] font-medium uppercase">
                      {d.label.split(' ')[0]}
                    </span>
                    <span className="text-lg font-bold leading-tight">
                      {d.label.split(' ')[1]}
                    </span>
                    <span className="text-[10px]">
                      {d.label.split(' ')[2]}
                    </span>
                    {d.closed && <span className="text-[9px] mt-0.5">Closed</span>}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Step 3: Time Selection */}
        {step === 3 && selectedService && selectedDate && (
          <div>
            <BackButton onClick={goBack} />
            <h2 className="mb-1 text-lg font-semibold text-gray-900">Choose a time</h2>
            <p className="mb-4 text-sm text-gray-500">
              {selectedService.name} &middot;{' '}
              {new Date(selectedDate + 'T00:00').toLocaleDateString('en-US', {
                weekday: 'long',
                day: 'numeric',
                month: 'long',
              })}
            </p>

            {loadingSlots ? (
              <div className="flex items-center justify-center py-12">
                <div className="h-6 w-6 animate-spin rounded-full border-2 border-brand border-t-transparent" />
              </div>
            ) : slots.length === 0 ? (
              <div className="rounded-xl bg-white p-6 text-center shadow-sm">
                <p className="text-sm text-gray-500">No available slots for this date.</p>
                <button
                  onClick={goBack}
                  className="mt-3 text-sm font-medium text-brand hover:text-brand-700"
                >
                  Pick a different date
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                {slots.map((slot) => (
                  <button
                    key={slot.time}
                    onClick={() => selectTime(slot.time)}
                    className={`rounded-lg py-3 text-sm font-medium transition ${
                      selectedTime === slot.time
                        ? 'bg-brand text-white shadow-md'
                        : 'bg-white text-gray-700 border border-gray-100 hover:border-brand-300'
                    }`}
                  >
                    {slot.time}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Step 4: Guest Details */}
        {step === 4 && (
          <div>
            <BackButton onClick={goBack} />
            <h2 className="mb-4 text-lg font-semibold text-gray-900">Your details</h2>
            <div className="space-y-4 rounded-xl bg-white p-5 shadow-sm">
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">
                  Full Name <span className="text-red-500">*</span>
                </label>
                <input
                  type="text"
                  value={guestName}
                  onChange={(e) => setGuestName(e.target.value)}
                  placeholder="John Doe"
                  className="w-full rounded-lg border border-gray-200 px-3 py-2.5 text-sm outline-none focus:border-brand focus:ring-1 focus:ring-brand"
                />
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">
                  Email <span className="text-red-500">*</span>
                </label>
                {emailVerified ? (
                  <div className="flex items-center gap-2 rounded-lg border border-green-300 bg-green-50 px-3 py-2.5 text-sm">
                    <span className="text-green-600">&#10003;</span>
                    <span className="text-gray-700">{guestEmail}</span>
                    <button type="button" onClick={() => { setEmailVerified(false); setOtpSent(false); setOtpCode(''); }} className="ml-auto text-xs text-gray-400 hover:text-gray-600">Change</button>
                  </div>
                ) : otpSent ? (
                  <div>
                    <p className="mb-2 text-xs text-gray-500">Code sent to {guestEmail}</p>
                    <div className="flex gap-2">
                      <input type="text" inputMode="numeric" maxLength={6} value={otpCode} onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="6-digit code" className="flex-1 rounded-lg border border-gray-200 px-3 py-2.5 text-center text-lg font-bold tracking-[0.3em] outline-none focus:border-brand" />
                      <button type="button" onClick={verifyOtp} disabled={otpLoading || otpCode.length !== 6} className="rounded-lg bg-brand px-4 py-2.5 text-sm font-bold text-white hover:bg-brand-600 disabled:opacity-50">{otpLoading ? '...' : 'Verify'}</button>
                    </div>
                    <button type="button" onClick={sendOtp} disabled={otpLoading} className="mt-1 text-xs text-brand hover:underline">Resend code</button>
                    {otpError && <p className="mt-1 text-xs text-red-500">{otpError}</p>}
                  </div>
                ) : (
                  <div>
                    <p className="text-xs text-gray-500 mb-1">We&apos;ll send a code to verify your email — your booking confirmation will be sent here.</p>
                    <div className="flex gap-2">
                      <input type="email" value={guestEmail} onChange={(e) => setGuestEmail(e.target.value)} placeholder="john@example.com" className="flex-1 rounded-lg border border-gray-200 px-3 py-2.5 text-sm outline-none focus:border-brand focus:ring-1 focus:ring-brand" />
                      <button type="button" onClick={sendOtp} disabled={otpLoading || !guestEmail.trim()} className="rounded-lg bg-brand px-4 py-2.5 text-sm font-bold text-white hover:bg-brand-600 disabled:opacity-50">{otpLoading ? '...' : 'Verify'}</button>
                    </div>
                    {otpError && <p className="mt-1 text-xs text-red-500">{otpError}</p>}
                  </div>
                )}
              </div>
              <div>
                <label className="mb-1 block text-sm font-medium text-gray-700">
                  Phone {needsPhone ? <span className="text-red-500">*</span> : <span className="text-xs text-gray-400">(optional)</span>}
                </label>
                <PhoneInput
                  value={guestPhone}
                  onChange={setGuestPhone}
                  countryCode={(cc as CountryCode) || 'US'}
                />
              </div>
              {itemQuestions.length > 0 && (
                <div className="space-y-4 border-t border-gray-100 pt-4">
                  <h3 className="text-sm font-semibold text-gray-900">Questions from {business.name}</h3>
                  {itemQuestions.map(q => (
                    <div key={q.id}>
                      <label htmlFor={`pbq-${q.id}`} className="mb-1 block text-sm font-medium text-gray-700">
                        {q.question}{' '}
                        {q.required ? <span className="text-red-500">*</span> : <span className="text-xs text-gray-400">(optional)</span>}
                      </label>
                      <textarea
                        id={`pbq-${q.id}`}
                        value={pbqAnswers[q.id] || ''}
                        maxLength={PRE_BOOKING_ANSWER_MAX}
                        rows={2}
                        aria-invalid={!!pbqErrors[q.id]}
                        aria-describedby={pbqErrors[q.id] ? `pbq-${q.id}-error` : undefined}
                        onChange={(e) => {
                          const value = e.target.value;
                          setPbqAnswers(prev => ({ ...prev, [q.id]: value }));
                          if (pbqErrors[q.id]) setPbqErrors(prev => { const next = { ...prev }; delete next[q.id]; return next; });
                        }}
                        className="w-full rounded-lg border border-gray-200 px-3 py-2.5 text-sm outline-none focus:border-brand focus:ring-1 focus:ring-brand"
                      />
                      {pbqErrors[q.id] && <p id={`pbq-${q.id}-error`} className="mt-1 text-xs text-red-500">{pbqErrors[q.id]}</p>}
                    </div>
                  ))}
                </div>
              )}
              <button
                onClick={goToConfirm}
                className="w-full rounded-lg bg-brand py-3 text-sm font-semibold text-white hover:bg-brand-600 transition"
              >
                Continue
              </button>
            </div>
          </div>
        )}

        {/* Step 5: Confirmation */}
        {step === 5 && selectedService && (
          <div>
            <BackButton onClick={goBack} />
            {intakeLoading && (
              <div className="flex justify-center py-10">
                <div className="h-8 w-8 animate-spin rounded-full border-4 border-gray-200 border-t-violet-600" />
              </div>
            )}
            {!intakeLoading && intake && !intake.done && intake.token && (
              <div className="mb-6 rounded-xl bg-white p-5 shadow-sm">
                <p className="mb-4 text-sm text-gray-600">Before you book, {business.name} needs a few answers from you.</p>
                <IntakeFormView token={intake.token} onDone={onIntakeDone} />
              </div>
            )}
            {!intakeLoading && (!intake || intake.done) && (<>
            <h2 className="mb-4 text-lg font-semibold text-gray-900">Confirm your booking</h2>
            <div className="rounded-xl bg-white p-5 shadow-sm space-y-4">
              {/* Summary */}
              <div className="space-y-3">
                <SummaryRow label="Service" value={selectedService.name} />
                <SummaryRow
                  label="Date"
                  value={new Date(selectedDate + 'T00:00').toLocaleDateString('en-US', {
                    weekday: 'long',
                    day: 'numeric',
                    month: 'long',
                    year: 'numeric',
                  })}
                />
                {!selectedService.is_dropoff && (
                  <SummaryRow label="Time" value={selectedTime} />
                )}
                <SummaryRow label="Duration" value={formatDuration(selectedService.duration_minutes)} />
                <SummaryRow label="Guest" value={guestName} />

                <div className="border-t border-gray-100 pt-3">
                  <SummaryRow
                    label="Total"
                    value={taxQuote ? formatPrice(taxQuote.total, cc) : 'Unavailable'}
                    bold
                  />
                  {taxQuote?.tax_snapshot && <><SummaryRow label="Before tax" value={formatPrice(taxQuote.tax_snapshot.netAmount / 100, cc)} /><SummaryRow label="Tax" value={formatPrice(taxQuote.tax_snapshot.taxAmount / 100, cc)} /></>}
                  {taxQuote && taxQuote.deposit > 0 && taxQuote.deposit < taxQuote.total && (
                    <p className="mt-1 text-xs text-gray-500">
                      Deposit due now: {formatPrice(taxQuote.deposit, cc)}
                    </p>
                  )}
                </div>
              </div>

              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={agreedToTerms}
                  onChange={(e) => setAgreedToTerms(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-gray-300 text-brand focus:ring-brand"
                />
                <span className="text-xs text-gray-500">
                  I agree to {business.name}&apos;s and <a href="/terms" target="_blank" className="text-brand underline">Waaiio&apos;s terms</a> and policies
                </span>
              </label>

              {termsNeedRefresh && <button type="button" onClick={() => window.location.reload()} className="text-brand underline">Refresh booking details</button>}
              {questionsChanged && (
                <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-gray-800">
                  <p>{business.name} has just updated its booking questions. Please refresh the page and fill in the form again.</p>
                  <button type="button" onClick={() => window.location.reload()} className="mt-2 rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-600">Refresh page</button>
                </div>
              )}
              <button
                onClick={handleBooking}
                disabled={submitting || !agreedToTerms || termsNeedRefresh || questionsChanged || !taxQuote}
                className="w-full rounded-lg bg-brand py-3 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-50 transition"
              >
                {submitting
                  ? 'Processing...'
                  : (taxQuote?.deposit ?? 0) > 0
                    ? `Pay ${formatPrice(taxQuote!.deposit, cc)}`
                    : 'Book Now'}
              </button>
            </div>
            </>)}
          </div>
        )}

        {questions}

        {!business.whiteLabel && <PoweredByWaaiio />}
      </div>
    </div>
  );
}

// ── Sub-components ──

function BackButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="mb-4 flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700 transition"
    >
      <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
      </svg>
      Back
    </button>
  );
}

function SummaryRow({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-sm text-gray-500">{label}</span>
      <span className={`text-sm ${bold ? 'font-bold text-gray-900' : 'font-medium text-gray-900'}`}>
        {value}
      </span>
    </div>
  );
}

function PoweredByWaaiio() {
  return (
    <div className="mt-8 text-center">
      <a
        href="https://waaiio.com/get-started"
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1.5 rounded-full bg-gray-50 px-3 py-1.5 text-xs font-medium text-gray-500 transition hover:bg-brand-50 hover:text-brand"
      >
        <span className="text-brand font-bold">waaiio</span> — Automate your business on WhatsApp
        <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" /></svg>
      </a>
    </div>
  );
}
