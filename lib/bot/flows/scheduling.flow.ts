import { bookingListRows, bookingPageSelection } from './shared/booking-list-pages';
import { isListPageNav, nextListPage } from './shared/list-pages';
import {
  categoryMenu, clearServiceCatalogState, normalizeServiceCategory, serviceCatalogSnapshot, serviceGroups,
  stageServiceCatalogSnapshot, visitServiceCatalog, SERVICE_CATEGORY_BACK, SERVICE_CATEGORY_PREFIX,
} from './shared/service-categories';
import { loadSeatingHolds, seatsAvailableDuring } from '@/lib/seating/holds';
import { persistStoreCustomerEmail, reuseStoreCustomerEmail } from './shared/customer-email';
import { quoteBookingTax, isTaxTermsChanged, isSafePurchaseAmount } from '@/lib/tax/server-quote';
import { prepareFreeCompletion } from './shared/free-completion';
import type { FlowDefinition, FlowContext, PromptMessage, ValidationResult } from './types';
import { getFlowCopy, fillFlowCopy } from './flow-localization';
import { BOOKING_DEFAULTS, generateTimeSlots, formatCurrency, getLocale, getMaxQuantity, getCurrencyCode, getStaffDaySchedule, isStaffAvailable, type CountryCode } from '@/lib/constants';
import { getCategoryLabels, entityTitle } from '@/lib/categoryConfig';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { createWhatsAppUser, findUserByPhone, isReservedEmailDomain } from './shared/user';
import { initializePayment } from './shared/payment';
import { validatePromoForCheckout } from '@/lib/promotions/checkout-eligibility';
import { clearBookingPromo, findCheckoutPromo, isPromoDeclineCode, isPromoEntryPostback, isPromoTap, promoEntryPrompt, resolvePromoEntryPostback } from './shared/checkout-promo-navigation';
import { repeatSessionData } from './shared/navigation';
import { buildListItem, truncTitle } from '../utils/truncate';
import { savedPaymentAdapter } from '@/lib/payments/saved-payment-adapter';
import { resolveRuntimeDeposit } from '@/lib/payments/deposit-amount-authority';
import type { ChargeOutcome } from '@/lib/payments/saved-payment-adapter';
import { safeButtons } from './shared/safe-interactive';
import { createNotification } from './shared/notifications';
import { getConfirmationMessage } from './shared/templates';
import { handlePostCompletion, mergeBookingMetadata } from './shared/post-completion';
import { getTermsPrompt, getBusinessTermsUrl } from './shared/terms';
import { notifyOwnerNewBooking, notifyOwnerNewPayment } from './shared/notify-owner';
import { preBookingAnswerLines, applicablePreBookingQuestions, preBookingTypeFromSession, isRequiredPreBookingQuestion, type PreBookingQuestion } from '@/lib/bookings/pre-booking-answers';
import { analyzeReceipt, receiptMatchesExpected } from '@/lib/bot/receipt-ocr';
import { aiReceiptCheckLine } from './shared/ai-receipt-check';
import { parseIvePaidInput, isIvePaidInput } from '@/lib/bot/flows/shared/ive-paid-input';
import { checkBankTransferEligibility, createPendingTransfer, formatBankTransferBlock, submitTransferProof, BANK_ONLY_BUTTONS } from './shared/bank-transfer';
import { awaitTransferProof, bankTransferPaymentPrompt } from './shared/bank-transfer-proof';
import { evaluateRules } from '@/lib/bot/automation/rules-engine';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { triggerSequences } from '@/lib/bot/automation/sequence-service';
import type { SubscriptionTier } from '@/lib/constants';
import { checkTierLimit } from '@/lib/tier-limits';
import { getEnabledCapabilities } from '@/lib/capabilities/service';
import { getCalendarLinksText } from '@/lib/calendar/generate-links';
import { resolveBusinessLocalNow, hasTableSlotLeftToday, addDaysToDateStr, filterSlotsAfterNow, type BusinessLocalNow } from './shared/table-same-day';
import { parseTypedDate, isCalendarDate } from './shared/typed-date';
import { matchBookForAnswer } from './shared/book-for-answer';
import { catalogChoicePrompt, isTypedCatalogName, matchCatalogName } from './shared/catalog-name-selection';
import { openTimesOnDate, tableTimeInsideBusinessHours, type OpenTime, type SlotBookingRow } from './shared/slot-availability';
import { seatingGalleryMessages } from './table-reservation.flow';
import { tableOffer, tableOfferLines, tablePayableNow, tablePaysInFull } from './shared/table-offer';
import {
  beforeBookingMessage, deliverAfterBookingIntake, hasAnsweredBefore, intakeState, isIntakeEntitled,
  linkIntakeToBooking, loadUsableForm, openBeforeBookingIntake, syncIntakeExpiry, toE164,
} from '@/lib/intake/send';

/** Table deposits are flat; discard transient promo state even on resumed steps. */
function clearTablePromoState(ctx: FlowContext): boolean {
  const d = ctx.session.session_data;
  if (d._is_table_reservation !== true) return false;
  clearBookingPromo(d);
  return true;
}

/**
 * Date and time skip on a kept answer. After "back" went past them, ask again
 * (c09), except for drop-off services, which never ask for a date or time.
 */
function reshowDateTimeAfterBack(ctx: FlowContext): boolean {
  return (ctx.session.session_data._service_metadata as Record<string, unknown> | undefined)?.is_dropoff !== true;
}

function timeToMinutes(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

/** Format time for display — 12hr or 24hr based on business preference */
function formatTime(time: string, use12hr: boolean): string {
  if (!use12hr) return time;
  const [h, m] = time.split(':').map(Number);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h > 12 ? h - 12 : h === 0 ? 12 : h;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}
import type { BusinessCategoryKey } from '@/lib/constants';
import { customerFeeLinesInstead, customerFeeOnlineLines, customerFeePriceInstead } from '@/lib/payments/customerFeeDisplay';

/** Category-aware date prompt */
function getDatePrompt(category: string, lang?: string): string {
  switch (category) {
    case 'event_services':
    case 'photographer':
    case 'catering':
      return getFlowCopy(lang, 'booking.date_event');
    case 'restaurant':
      return getFlowCopy(lang, 'booking.date_dining');
    case 'hotel':
    case 'shortlet':
      return getFlowCopy(lang, 'booking.date_checkin');
    case 'laundry':
      return getFlowCopy(lang, 'booking.date_pickup');
    case 'car_wash':
    case 'car_park':
      return getFlowCopy(lang, 'booking.date_come_in');
    case 'church':
    case 'mosque':
      return getFlowCopy(lang, 'booking.date_appointment');
    default:
      return getFlowCopy(lang, 'booking.date_default');
  }
}

async function availableTablePartySize(ctx: FlowContext): Promise<number> {
  const d = ctx.session.session_data;
  const capacity = (d._seating_capacity as number) || 10;
  if (!d.date || !d.time || !d.seating_resource_id) return capacity;
  const date = d.date as string;
  const holds = await loadSeatingHolds(ctx.supabase, ctx.business!.id, d.seating_resource_id as string,
    `${date}T00:00:00`, `${addDaysToDateStr(date, 2)}T00:00:00`);
  return seatsAvailableDuring(holds, capacity, `${date}T${String(d.time).slice(0, 5)}:00`,
    (d._seating_duration as number) || 90);
}

type StaffSchedule = Record<string, { start?: string; end?: string }>;

/**
 * Bookings that can take this customer's times, from `fromDate` to `toDate`
 * (#919): the chosen table's bookings, or else the non-table bookings (of the
 * chosen staff member, when there is one). The same scope as the booking functions.
 */
async function fetchSlotBookings(ctx: FlowContext, fromDate: string, toDate: string, limit?: number): Promise<SlotBookingRow[]> {
  const d = ctx.session.session_data;
  const seatingResourceId = d.seating_resource_id as string | null;
  const staffId = d.staff_id as string | null;
  let bookingsQuery = ctx.supabase
    .from('bookings')
    .select('date, time, staff_id, metadata, services(duration_minutes, buffer_minutes)')
    .eq('business_id', ctx.business!.id);
  bookingsQuery = fromDate === toDate
    ? bookingsQuery.eq('date', fromDate)
    : bookingsQuery.gte('date', fromDate).lte('date', toDate);
  bookingsQuery = bookingsQuery.in('status', ['confirmed', 'pending', 'in_progress']);
  if (d._is_table_reservation === true && seatingResourceId) {
    // Table reservations: filter by specific resource to show resource-level availability
    bookingsQuery = bookingsQuery.eq('seating_resource_id', seatingResourceId);
  } else {
    // Non-table bookings: exclude table reservations from capacity count (M477)
    bookingsQuery = bookingsQuery.is('seating_resource_id', null);
    if (staffId) bookingsQuery = bookingsQuery.eq('staff_id', staffId);
  }
  const { data } = limit ? await bookingsQuery.limit(limit) : await bookingsQuery;
  return (data || []) as unknown as SlotBookingRow[];
}

/** The chosen staff member's weekly schedule, or null (none chosen or none set). */
async function loadStaffSchedule(ctx: FlowContext): Promise<StaffSchedule | null> {
  const staffId = ctx.session.session_data.staff_id as string | null;
  if (!staffId) return null;
  const { data: staffRow } = await ctx.supabase
    .from('business_staff')
    .select('schedule')
    .eq('is_rider', false)
    .eq('id', staffId)
    .maybeSingle();
  return (staffRow?.schedule as StaffSchedule | null) || null;
}

/**
 * Start times the time list offers on a date before bookings are counted:
 * service, staff and business hours, slot interval, the customer's
 * morning/afternoon/evening preference, the booking length within staff or
 * table closing time, and (tables, today) only times after now.
 * `extraTime`: a typed or pre-filled time between list times, added when it
 * falls inside the opening hours, then judged by the same filters (#919).
 */
function candidateTimes(ctx: FlowContext, dateStr: string, staffSchedule: StaffSchedule | null, localNow: BusinessLocalNow | null, pref?: string, extraTime?: string): string[] {
  const d = ctx.session.session_data;
  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const dayIdx = new Date(dateStr + 'T00:00').getDay();
  const opHours = (ctx.business?.operating_hours || {}) as Record<string, { open?: string; close?: string; closed?: boolean }>;
  const dayHours = opHours[dayNames[dayIdx]];

  const serviceFrom = d._service_available_from as string | null;
  const serviceTo = d._service_available_to as string | null;
  let openTime = serviceFrom || (dayHours && !dayHours.closed && dayHours.open ? dayHours.open : '08:00');
  let closeTime = serviceTo || (dayHours && !dayHours.closed && dayHours.close ? dayHours.close : '22:00');

  // Narrow time window by staff schedule when a staff member is assigned
  const staffDay = staffSchedule ? getStaffDaySchedule(staffSchedule, dayIdx) : undefined;
  if (staffDay?.start) {
    // Use the more restrictive of business/service vs staff hours
    const staffOpen = staffDay.start;
    const staffClose = staffDay.end || '23:59';
    if (timeToMinutes(staffOpen) > timeToMinutes(openTime)) openTime = staffOpen;
    if (timeToMinutes(staffClose) < timeToMinutes(closeTime)) closeTime = staffClose;
  }

  // Use service duration or business metadata for slot interval (default 60)
  const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
  const serviceDuration = d.service_duration as number | undefined;
  const slotInterval = (meta.slot_interval_minutes as number) || serviceDuration || 60;

  // Opening and closing at the same time means open 24 hours, as book_table_atomic
  // reads business hours (M510); generateTimeSlots alone returns no times for it.
  const openMin = timeToMinutes(openTime);
  const allDay = openMin === timeToMinutes(closeTime);
  const lastMinute = (openMin + 24 * 60 - 1) % (24 * 60);
  const listClose = allDay
    ? `${String(Math.floor(lastMinute / 60)).padStart(2, '0')}:${String(lastMinute % 60).padStart(2, '0')}`
    : closeTime;
  let slots = generateTimeSlots(openTime, listClose, slotInterval);

  // Filter by time preference if smart intent set one
  if (pref === 'morning') {
    slots = generateTimeSlots(openTime, '12:00', slotInterval);
  } else if (pref === 'afternoon') {
    slots = generateTimeSlots('12:00', '17:00', slotInterval);
  } else if (pref === 'evening') {
    slots = generateTimeSlots('17:00', closeTime, slotInterval);
  }

  if (extraTime && !slots.includes(extraTime)) {
    // Inside [open, close), the same window generateTimeSlots uses (close after midnight too)
    const t = timeToMinutes(extraTime);
    const closeMin = timeToMinutes(closeTime);
    const inside = allDay || (closeMin > openMin ? t >= openMin && t < closeMin : t >= openMin || t < closeMin);
    if (inside) slots = [...slots, extraTime];
  }

  // Filter slots where booking duration would extend past staff end
  if (staffSchedule && serviceDuration && staffDay?.end) {
    const staffEndMin = timeToMinutes(staffDay.end);
    slots = slots.filter(slot => {
      const slotStart = timeToMinutes(slot);
      return slotStart + serviceDuration <= staffEndMin;
    });
  }

  // Filter table-reservation slots where reservation end exceeds closing time
  const isTableRes = d._is_table_reservation === true;
  if (isTableRes && serviceDuration) {
    const seatingTo = d._seating_available_to as string | null;
    let closeMin = timeToMinutes(seatingTo || closeTime);
    // Business hours that close at or after midnight run into the next day, as
    // book_table_atomic reads them (M510). A table's own closing time is
    // compared as it is, like book_table_atomic does.
    const overnight = !seatingTo && closeMin <= openMin;
    if (overnight) closeMin += 24 * 60;
    slots = slots.filter(slot => {
      let start = timeToMinutes(slot);
      if (overnight && start < openMin) start += 24 * 60;
      return start + serviceDuration <= closeMin;
    });
  }

  // Tables: the window above uses the table's own hours when it has them, but
  // book_table_atomic (M510) also requires the business to be open for the
  // whole booking. Drop the times it would refuse.
  if (isTableRes) {
    const tableDuration = (d._seating_duration as number) || 90; // as create_booking sends it
    slots = slots.filter(slot =>
      tableTimeInsideBusinessHours(dateStr, timeToMinutes(slot), tableDuration, ctx.business?.operating_hours));
  }

  // Same-day tables: only times after the current time in the business timezone
  if (isTableRes && localNow && dateStr === localNow.date) slots = filterSlotsAfterNow(slots, localNow.minutes);
  return slots;
}

interface OpenTimesInputs {
  pref?: string;
  /** A typed or pre-filled time to judge as well (candidateTimes). */
  extraTime?: string;
  /** Bookings around the date (prefetched by the date list). */
  rows?: SlotBookingRow[];
  staffSchedule?: StaffSchedule | null;
  localNow?: BusinessLocalNow | null;
}

/** Eligible services for the current booking or class picker. */
function selectableServiceQuery(ctx: FlowContext, activeCap: string | undefined, exactRepeat = false) {
  const query = ctx.supabase
    .from('services')
    .select('id, name, category, sort_order, price, price_is_variable, duration_minutes, buffer_minutes, max_capacity, deposit_amount, auto_approve, billing_type, recurring_interval, available_days, available_from, available_to, requires_staff, staff_ids, allow_staff_selection, metadata, is_class, class_schedule')
    .eq('business_id', ctx.business!.id)
    .eq('is_active', true)
    .neq('service_type', 'giving')
    .is('deleted_at', null);

  // Quick rebook supplies a saved service ID and uses scheduling for classes too.
  if (exactRepeat) return query;

  return activeCap === 'class_booking'
    ? query.eq('is_class', true)
    : query.or('is_class.is.null,is_class.eq.false');
}

async function readSelectableServices(ctx: FlowContext, activeCap: string | undefined, matchedIds: string[] | undefined) {
  let query = selectableServiceQuery(ctx, activeCap).order('sort_order');

  // If smart intent matched multiple services, only show those
  if (matchedIds && matchedIds.length > 0) {
    query = query.in('id', matchedIds);
  }

  const { data, error } = await query;
  // Tie-break within the configured service ordering without changing its primary sort.
  return error || !data ? null : data.sort((a, b) => {
    const order = (a.sort_order ?? Infinity) - (b.sort_order ?? Infinity);
    return order || String(a.id).localeCompare(String(b.id));
  });
}

/**
 * Bot latency 2026-11-19: select_service's skipIf reads the same services list its
 * prompt shows, in the same execute() (same ctx). The prompt takes it from here.
 */
const servicesReadBySkipIf = new WeakMap<FlowContext, {
  classPath: boolean;
  services: NonNullable<Awaited<ReturnType<typeof readSelectableServices>>>;
}>();

/** Bookings needed to judge one date: that date, and the dates either side for tables (M510). */
function slotBookingRange(ctx: FlowContext, dateStr: string): [string, string] {
  return ctx.session.session_data._is_table_reservation === true
    ? [addDaysToDateStr(dateStr, -1), addDaysToDateStr(dateStr, 1)]
    : [dateStr, dateStr];
}

/** Times that can be booked on a date (#919): the time list's rules and the booking function's. */
async function openTimesForDate(ctx: FlowContext, dateStr: string, inputs: OpenTimesInputs = {}): Promise<OpenTime[]> {
  const d = ctx.session.session_data;
  const isTableRes = d._is_table_reservation === true;
  // Bot latency 2026-11-19: these reads are independent, so they run together.
  const [staffSchedule, localNow, rows, seatingHolds] = await Promise.all([
    inputs.staffSchedule !== undefined ? inputs.staffSchedule : loadStaffSchedule(ctx),
    inputs.localNow !== undefined ? inputs.localNow : (isTableRes ? resolveBusinessLocalNow(ctx) : null),
    inputs.rows ?? fetchSlotBookings(ctx, ...slotBookingRange(ctx, dateStr)),
    isTableRes && d.seating_resource_id
      ? loadSeatingHolds(ctx.supabase, ctx.business!.id, d.seating_resource_id as string,
        `${dateStr}T00:00:00`, `${addDaysToDateStr(dateStr, 2)}T00:00:00`)
      : [],
  ]);
  const slots = candidateTimes(ctx, dateStr, staffSchedule, localNow, inputs.pref, inputs.extraTime);
  return openTimesOnDate(slots, rows, {
    date: dateStr,
    isTable: isTableRes,
    seatingHolds,
    seatingCapacity: (d._seating_capacity as number) || 10,
    seatsRequired: (d.party_size as number) || (d._seating_min_party as number) || 1,
    maxCapacity: (d._service_max_capacity as number) || 1,
    fallbackDuration: (d.service_duration as number) || 30,
    // The lengths and buffer create_booking sends to book_table_atomic / book_slot_atomic
    candidateDuration: isTableRes ? ((d._seating_duration as number) || 90) : ((d.service_duration as number) || 30),
    bufferMinutes: isTableRes ? 0 : ((d._service_buffer_minutes as number) || 0),
  });
}

/**
 * Whether `time` (HH:MM) can be booked on `dateStr` (#919): 'open' when the
 * time list's rules and the booking function's allow it (a list time, or a
 * time between list times inside the hours; with or without the customer's
 * time preference), 'taken' when it is inside the hours but booked,
 * 'not_offered' otherwise (outside the hours).
 */
async function checkTimeOpen(ctx: FlowContext, dateStr: string, time: string): Promise<'open' | 'taken' | 'not_offered'> {
  const isTableRes = ctx.session.session_data._is_table_reservation === true;
  const pref = ctx.session.session_data._time_preference as string | undefined;
  // Bot latency 2026-11-19: these reads are independent, so they run together.
  const [staffSchedule, localNow, rows] = await Promise.all([
    loadStaffSchedule(ctx),
    isTableRes ? resolveBusinessLocalNow(ctx) : null,
    fetchSlotBookings(ctx, ...slotBookingRange(ctx, dateStr)),
  ]);
  const runs: OpenTimesInputs[] = [{ extraTime: time }, ...(pref ? [{ pref }] : [])];
  for (const run of runs) {
    const open = await openTimesForDate(ctx, dateStr, { ...run, rows, staffSchedule, localNow });
    if (open.some(s => s.time === time)) return 'open';
  }
  const offered = runs.some(run => candidateTimes(ctx, dateStr, staffSchedule, localNow, run.pref, run.extraTime).includes(time));
  return offered ? 'taken' : 'not_offered';
}

/**
 * The date list's exact "fully booked" check applies (#919) when no staff
 * member is chosen after the date: tables, and services without staff. Else
 * capacity is per staff member and select_staff runs again after every date
 * (a staff_id already in the session is not final), so the old per-day count
 * is kept and the time list judges the day.
 */
function usesExactDateCheck(ctx: FlowContext): boolean {
  const d = ctx.session.session_data;
  return d._is_table_reservation === true || d._service_requires_staff === false;
}

/**
 * Whether a date still has a time to offer (#919). `rows` are the bookings on
 * and around the date (slotBookingRange); `staffSchedule` is used by the exact check.
 */
async function dateHasRoom(ctx: FlowContext, dateStr: string, rows: SlotBookingRow[], staffSchedule: StaffSchedule | null, localNow: BusinessLocalNow | null): Promise<boolean> {
  if (usesExactDateCheck(ctx)) {
    return (await openTimesForDate(ctx, dateStr, { rows, staffSchedule, localNow })).length > 0;
  }
  // Staff still to be chosen: count available slots vs bookings (unchanged)
  const d = ctx.session.session_data;
  const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
  const maxCapacity = (d._service_max_capacity as number) || 1;
  const durationMin = (d._service_duration as number) || 30;
  const slotInterval = (meta.slot_interval_minutes as number) || durationMin;
  const opHours = (ctx.business?.operating_hours || {}) as Record<string, { open?: string; close?: string; closed?: boolean }>;
  const dayOfWeek = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][new Date(dateStr + 'T00:00').getDay()];
  const openTime = opHours[dayOfWeek]?.open || '08:00';
  const closeTime = opHours[dayOfWeek]?.close || '18:00';
  // Handle midnight-crossing hours (e.g., 22:00-06:00)
  const openMin = timeToMinutes(openTime);
  let closeMin = timeToMinutes(closeTime);
  if (closeMin <= openMin) closeMin += 24 * 60;
  const totalSlots = Math.max(1, Math.floor(
    (closeMin - openMin) / slotInterval
  ));
  const bookedCount = rows.filter(r => r.date === dateStr).length;
  const maxBookingsForDate = totalSlots * maxCapacity;
  return bookedCount < maxBookingsForDate;
}

/** Times a final claim may be refused in one session before the old "Send Hi" message (no loop). */
const MAX_SLOT_TAKEN_RETRIES = 2;
/** Postback id of the Skip button on optional pre-booking questions. */
const PBQ_SKIP_ID = 'pbq_skip';

/**
 * The business's pre-booking questions that apply to this booking's type
 * (#1180). skipIf, prompt, validate, next and the steps that lead in all use
 * this one list, so the counter and the position always agree.
 */
function applicableBookingQuestions(ctx: FlowContext): PreBookingQuestion[] {
  const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
  return applicablePreBookingQuestions(meta.pre_booking_questions, preBookingTypeFromSession(ctx.session.session_data));
}

/**
 * Step after guest names / special requests: the questions when one is still
 * to be asked, otherwise straight to the intake form. Not opening the question
 * step at all means a flow-editor "Require" row on it cannot stall the
 * customer when nothing applies (#1180 S9).
 */
function stepAfterGuestDetails(ctx: FlowContext): 'pre_booking_questions' | 'intake_form' {
  const idx = (ctx.session.session_data._pbq_index as number) || 0;
  return idx < applicableBookingQuestions(ctx).length ? 'pre_booking_questions' : 'intake_form';
}

/**
 * create_booking was reached while a new time is still to be picked and
 * confirmed after a taken one (#919), e.g. by "back" from the re-shown summary
 * or after "Change date". Never claim then: show the time list again (or the
 * date list when the date was cleared); nextAfterPrompt waits there.
 */
/**
 * Before-booking client intake (#963): the service's linked form, when this
 * booking must answer it first. Null means no intake step: no form, an
 * after-booking form, an appointment or table booking, a business without
 * Pro/Premium/trial, a client who already answered (first booking only), or a
 * form that cannot be answered on the intake page. Read failures also mean no
 * step, so a database hiccup never blocks booking.
 */
async function beforeBookingIntakeConfig(ctx: FlowContext): Promise<{ formId: string; key: string } | null> {
  const d = ctx.session.session_data;
  // A reschedule keeps the original booking and its intake: never ask again.
  if (!ctx.business || !d.service_id || d._is_appointment || d._is_table_reservation || d._reschedule_booking_id) return null;
  const { data: svc, error } = await ctx.supabase.from('services')
    .select('intake_form_id, intake_timing, intake_frequency, is_class')
    .eq('id', d.service_id as string).eq('business_id', ctx.business.id).maybeSingle();
  // Classes are skipped (#963 lane 3 contract).
  if (error || !svc?.intake_form_id || svc.intake_timing !== 'before_booking' || svc.is_class === true) return null;
  const formId = svc.intake_form_id as string;
  const key = `${d.service_id}:${formId}`;
  if (d._intake_done_key === key) return null;
  const phone = toE164(ctx.from);
  if (!phone) return null;
  if (!(await isIntakeEntitled(ctx.supabase, ctx.business.id, ctx.business.subscription_tier))) return null;
  // The intake of this booking in progress is not an earlier answer.
  const current = d._intake_key === key ? (d._intake_id as string | undefined) : undefined;
  if (svc.intake_frequency === 'first_booking' && await hasAnsweredBefore(ctx.supabase, ctx.business.id, formId, phone, current)) return null;
  if (!(await loadUsableForm(ctx.supabase, ctx.business.id, formId))) return null;
  return { formId, key };
}

async function reshowPickerAfterTakenTime(ctx: FlowContext): Promise<PromptMessage[]> {
  const stepId = ctx.session.session_data.date ? 'select_time' : 'select_date';
  const step = schedulingFlow.steps.find(s => s.id === stepId);
  const messages = step ? await step.prompt(ctx) : [];
  // The time list is the last message; table photos before it were already seen
  return stepId === 'select_time' ? messages.slice(-1) : messages;
}

/**
 * A reply that reaches create_booking while that picker is showing ("back"
 * keeps current_step on create_booking; the executor's BACK handler does not
 * apply nextAfterPrompt): it is the customer's tap on the time (or date)
 * list, so that step validates it and decides the next step (#919).
 */
function pickerAfterTakenTime(ctx: FlowContext) {
  const stepId = ctx.session.session_data.date ? 'select_time' : 'select_date';
  return { stepId, step: schedulingFlow.steps.find(s => s.id === stepId) };
}

/**
 * The time was taken after the customer picked it (#919): say so and send the
 * open times on the same date again (or "fully booked" with "Pick another
 * date"). After a new time, select_time goes back to the summary to confirm.
 * Null when it does not apply (drop-off, or refused too often); the caller then
 * keeps its old message.
 */
async function backToTimeList(ctx: FlowContext, notice?: string): Promise<PromptMessage[] | null> {
  const d = ctx.session.session_data;
  if ((d._service_metadata as Record<string, unknown> | undefined)?.is_dropoff) return null;
  const refusals = ((d._slot_taken_count as number) || 0) + 1;
  d._slot_taken_count = refusals;
  if (refusals > MAX_SLOT_TAKEN_RETRIES) return null;
  const timeStep = schedulingFlow.steps.find(s => s.id === 'select_time');
  if (!timeStep) return null;
  // The taken time stays until a new one is picked, so "back" still shows a whole summary
  d._slot_taken_return = true;
  const timeMessages = await timeStep.prompt(ctx);
  // The last message is the time list; table photos before it were already seen
  const timeList = timeMessages[timeMessages.length - 1];
  return [{ type: 'text', text: notice ?? getFlowCopy(ctx.copyLang, 'booking.time_taken') }, ...(timeList ? [timeList] : [])];
}

type StaffCandidate = { id: string; name: string };

/**
 * "Any available" on a service that requires staff. book_slot_atomic refuses a booking
 * with no staff member for such a service, with the same answer as a full slot, so the
 * customer was told the time had just been booked. Instead, create_booking offers the
 * time to each staff member shown on the staff step, least busy that day first, until the
 * booking function accepts one (claimAnyStaff). Each try is a full booking-function call:
 * the staff schedule, per-staff capacity and buffer and the slot lock are unchanged.
 *
 * A booking this session already made (an answer lost before the session was saved) is
 * tried first with its own staff member, so the retry repeats the same request and the
 * booking function returns that booking instead of refusing a changed request.
 * Returns null when "Any available" does not apply; then exactly one call is made, as before.
 */
async function anyStaffCandidates(ctx: FlowContext): Promise<StaffCandidate[] | null> {
  const d = ctx.session.session_data;
  if (d._staff_any !== true || d._service_requires_staff !== true) return null;
  if (d._is_table_reservation === true || d._service_is_class === true || d._class_session_id) return null;
  // A list kept from an earlier service (e.g. the staff step skipped by a merchant override)
  // only counts for staff members this service names.
  const serviceStaff = (d._service_staff_ids as string[] | undefined) || [];
  const listed = ((d._available_staff as StaffCandidate[] | undefined) || [])
    .filter(s => s && s.id && (serviceStaff.length === 0 || serviceStaff.includes(s.id)));
  if (listed.length === 0 || !ctx.business) return null;

  const { data: existing } = await ctx.supabase.from('bookings')
    .select('staff_id')
    .eq('bot_session_id', ctx.session.id)
    .eq('business_id', ctx.business.id)
    .in('status', ['pending', 'confirmed'])
    .maybeSingle();
  const already = listed.find(s => s.id === (existing as { staff_id?: string | null } | null)?.staff_id);
  if (already) return [already];

  // Least busy that day first, as the staff step does when it assigns one itself
  const counts = await Promise.all(listed.map(async (s, i) => {
    const { count } = await ctx.supabase.from('bookings')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', ctx.business!.id)
      .eq('staff_id', s.id)
      .eq('date', d.date as string)
      .in('status', ['confirmed', 'pending', 'in_progress']);
    return { s, i, n: count || 0 };
  }));
  counts.sort((a, b) => a.n - b.n || a.i - b.i);
  return counts.map(c => ({ id: c.s.id, name: c.s.name }));
}

/**
 * Runs one booking-function call per staff candidate (or one call when there are none),
 * with d.staff_id / d.staff_name set to the staff member being tried. Stops at a booking,
 * or at the first answer that is not a plain refusal (an error, or a refusal for another reason).
 * Without a booking, staff_id / staff_name are cleared again: the time list shown next is not
 * narrowed to the last staff member tried, and a later confirmation or retry starts from
 * "Any available" (a booking this session already made is then found by anyStaffCandidates).
 */
async function claimAnyStaff<R>(
  ctx: FlowContext,
  candidates: StaffCandidate[] | null,
  call: () => Promise<R>,
  refused: (r: R) => boolean,
  booked: (r: R) => boolean,
): Promise<R> {
  const d = ctx.session.session_data;
  if (!candidates) return call();
  let result!: R;
  for (const c of candidates) {
    d.staff_id = c.id;
    d.staff_name = c.name;
    result = await call();
    if (booked(result)) return result;
    if (!refused(result)) break;
  }
  d.staff_id = null;
  d.staff_name = null;
  return result;
}

/** WhatsApp lists hold at most 10 rows. */
const DATE_LIST_MAX_ROWS = 10;

type DateRow = { title: string; postbackText: string };

/**
 * Every open date in the booking window, in order (#916). The date list and
 * the check on a typed date both use it: the service's available days, closed
 * days, today for tables (a slot must be left), and fully booked days.
 * Bookings for the whole window are read in one query, as before.
 *
 * Fully booked (#919): a date is kept only when the time list would show a
 * time on it (openTimesForDate). While the staff member is still to be chosen
 * after the date, the old per-day count is kept: capacity is then per staff
 * member, and the time list judges it once one is chosen.
 */
async function collectOpenDates(ctx: FlowContext, tableLocalNow: BusinessLocalNow | null): Promise<DateRow[]> {
  const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
  const maxAdvanceDays = (meta.max_advance_days as number) || 30;
  const availableDays = (ctx.session.session_data._service_available_days as string[]) || [];
  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const dates: DateRow[] = [];

  const opHours = (ctx.business?.operating_hours || {}) as Record<string, { open?: string; close?: string; closed?: boolean }>;

  const isTableRes = ctx.session.session_data._is_table_reservation === true;
  const dateSeatingResourceId = ctx.session.session_data.seating_resource_id as string | null;
  // One formatter for the whole scan (same output as toLocaleDateString); windows can be 365 days
  const labelFormat = new Intl.DateTimeFormat(getLocale((ctx.business?.country_code || 'NG') as CountryCode), { weekday: 'short', day: 'numeric', month: 'short' });

  // Pre-fetch all bookings for the next maxAdvanceDays to filter fully-booked dates
  const todayStr = tableLocalNow ? tableLocalNow.date : new Date().toISOString().split('T')[0];
  const futureDate = new Date();
  futureDate.setDate(futureDate.getDate() + maxAdvanceDays);
  const futureDateStr = tableLocalNow ? addDaysToDateStr(tableLocalNow.date, maxAdvanceDays) : futureDate.toISOString().split('T')[0];

  // Table reservations: scope to selected resource so other tables don't block dates.
  // Tables also read the day before: a late booking can run past midnight (M510).
  const fetchFrom = isTableRes && dateSeatingResourceId ? addDaysToDateStr(todayStr, -1) : todayStr;
  const allBookings = await fetchSlotBookings(ctx, fetchFrom, futureDateStr, 2000);

  // Bookings per date
  const rowsByDate = new Map<string, SlotBookingRow[]>();
  for (const b of allBookings) {
    if (b.date) rowsByDate.set(b.date, [...(rowsByDate.get(b.date) || []), b]);
  }
  const staffSchedule = usesExactDateCheck(ctx) ? await loadStaffSchedule(ctx) : null;

  // Scan up to maxAdvanceDays. The list pages through the result (#916).
  // Tables with a known timezone start at today (i = 0), in local calendar days.
  for (let i = tableLocalNow ? 0 : 1; i <= maxAdvanceDays; i++) {
    let d: Date;
    let dateStr: string;
    if (tableLocalNow) {
      dateStr = addDaysToDateStr(tableLocalNow.date, i);
      d = new Date(dateStr + 'T00:00');
    } else {
      d = new Date();
      d.setDate(d.getDate() + i);
      dateStr = d.toISOString().split('T')[0];
    }
    const dayOfWeek = dayNames[d.getDay()];

    // Filter by service available days
    if (availableDays.length > 0 && !availableDays.includes(dayOfWeek)) continue;

    // Filter by business operating hours (skip closed days)
    if (opHours[dayOfWeek]?.closed) continue;

    // Today (tables only): offer it only while a slot after the current local time is free
    if (tableLocalNow && i === 0) {
      if (!(await hasTableSlotLeftToday(ctx, tableLocalNow))) continue;
    }

    // Filter fully-booked dates: no time left that the time list would show (#919)
    const [from, to] = slotBookingRange(ctx, dateStr);
    const days = from === to ? [dateStr] : [from, dateStr, to];
    const rows = days.flatMap(day => rowsByDate.get(day) || []);
    if (!(await dateHasRoom(ctx, dateStr, rows, staffSchedule, tableLocalNow))) continue;

    dates.push({ title: labelFormat.format(d), postbackText: dateStr });
  }
  return dates;
}

/**
 * One page of the date list (#916). Ten or fewer dates: one page, unchanged.
 * More: page 0 has 9 dates and "Later dates"; later pages start with
 * "Earlier dates" and hold 8 dates and "Later dates", the last up to 9.
 * Page rows are tapped as `dates_page_<n>` (not `date_`, which is a date).
 */
function pageDateRows(dates: DateRow[], requestedPage: number, lang: string | undefined): DateRow[] {
  if (dates.length <= DATE_LIST_MAX_ROWS) return dates;
  const pages: Array<[number, number]> = [[0, DATE_LIST_MAX_ROWS - 1]];
  let start = DATE_LIST_MAX_ROWS - 1;
  while (start < dates.length) {
    const remaining = dates.length - start;
    const size = remaining <= DATE_LIST_MAX_ROWS - 1 ? remaining : DATE_LIST_MAX_ROWS - 2;
    pages.push([start, start + size]);
    start += size;
  }
  const page = Math.min(Math.max(0, Math.floor(requestedPage) || 0), pages.length - 1);
  const [from, to] = pages[page];
  const items: DateRow[] = [];
  if (page > 0) items.push({ title: getFlowCopy(lang, 'booking.earlier_dates'), postbackText: `dates_page_${page - 1}` });
  items.push(...dates.slice(from, to));
  if (page < pages.length - 1) items.push({ title: getFlowCopy(lang, 'booking.later_dates'), postbackText: `dates_page_${page + 1}` });
  return items;
}

/** The date prompt plus the "Or type a date" line (#916). */
function datePromptWithHint(category: string, lang: string | undefined): string {
  return `${getDatePrompt(category, lang)}\n\n${getFlowCopy(lang, 'booking.type_date_hint')}`;
}

/** Category-aware staff prompt */
function getStaffPrompt(category: string, lang?: string): string {
  switch (category) {
    case 'barber':
    case 'salon':
    case 'spa':
    case 'tattoo':
      return getFlowCopy(lang, 'booking.staff_who');
    case 'clinic':
    case 'dental':
    case 'veterinary':
      return getFlowCopy(lang, 'booking.staff_doctor');
    case 'gym':
    case 'tutor':
      return getFlowCopy(lang, 'booking.staff_instructor');
    default:
      return getFlowCopy(lang, 'booking.staff_prefer');
  }
}

/** Special request options are now fully business-driven via metadata.special_request_options */
// Removed hardcoded category defaults — businesses configure their own options in dashboard


/** Expected customer terms only; monetary authority remains in M518. */
function schedulingExpectedTerms604(d: Record<string, unknown>, country: string) {
  return {
    price: Number(d.service_price ?? 0), deposit: Number(d.service_deposit ?? 0),
    discount: Number(d._promo_discount ?? 0), country,
    service: d.service_id ?? null, staff: d.staff_id ?? null,
    classSession: d._class_session_id ?? null, location: d.location_id ?? null,
    date: d.date ?? null, time: String(d.time ?? '').slice(0, 5),
    quantity: Number(d.party_size ?? 1), addons: d._selected_addons ?? [],
    tax_snapshot: d._tax_snapshot ?? null,
  };
}

export const schedulingFlow: FlowDefinition = {
  type: 'scheduling',
  steps: [
    // ── Select Location (multi-location businesses) ──
    {
      id: 'select_location',
      // "Back" from the service picker re-shows this list; the next reply is a
      // new choice, not a skip on the saved location_id (#1731).
      reshowAfterBack: () => true,
      async skipIf(ctx: FlowContext) {
        if (!ctx.business) return true;
        // Already selected via NL or previous step
        if (ctx.session.session_data.location_id) return true;
        const { count, error: countError } = await ctx.supabase
          .from('business_locations')
          .select('id', { count: 'exact', head: true })
          .eq('business_id', ctx.business.id)
          .eq('is_active', true);
        // A failed count is not "no branches": show the step instead of skipping it without a branch (#1787 review)
        if (countError) return false;
        if (!count || count <= 1) {
          // If exactly 1 location, auto-select it
          if (count === 1) {
            const { data: loc } = await ctx.supabase
              .from('business_locations')
              .select('id, name')
              .eq('business_id', ctx.business.id)
              .eq('is_active', true)
              .single();
            if (loc) {
              ctx.session.session_data.location_id = loc.id;
              ctx.session.session_data._location_name = loc.name;
            }
          }
          return true;
        }
        return false;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const { data: locations, error: locationsError } = await ctx.supabase
          .from('business_locations')
          .select('id, name, address')
          .eq('business_id', ctx.business!.id)
          .eq('is_active', true)
          .order('is_primary', { ascending: false })
          // Fixed order within the primary/other groups, so list pages never repeat or skip a location (#1731)
          .order('name', { ascending: true })
          .order('id', { ascending: true });

        // A failed read is not "no locations": say something went wrong; the step stays, so a reply retries it
        if (locationsError) return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];
        if (!locations || locations.length === 0) {
          return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'booking.no_locations') }];
        }

        return [{
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'booking.locations_title'),
          body: getFlowCopy(ctx.copyLang, 'booking.locations_body'),
          buttonLabel: getFlowCopy(ctx.copyLang, 'booking.choose_location'),
          // Ten rows per page, with More/Previous, so every active location is reachable (#1731)
          items: bookingListRows(ctx, '_location_list_page', locations.map(l => ({
            title: truncTitle(l.name, 24),
            description: (l.address || '').slice(0, 72),
            postbackText: l.id,
          }))),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const page = await bookingPageSelection(input, ctx, '_location_list_page', this.prompt);
        if (page) return page;
        // First try exact ID match (list postback)
        const { data: location } = await ctx.supabase
          .from('business_locations')
          .select('id, name')
          .eq('id', input)
          .eq('business_id', ctx.business!.id)
          .eq('is_active', true)
          .maybeSingle();

        if (location) {
          return {
            valid: true,
            data: { location_id: location.id, _location_name: location.name },
          };
        }

        // Fuzzy fallback: match by name (exact, substring) or numbered selection
        const { data: allLocations } = await ctx.supabase
          .from('business_locations')
          .select('id, name')
          .eq('business_id', ctx.business!.id)
          .eq('is_active', true)
          .order('is_primary', { ascending: false })
          // Fixed order within the primary/other groups, so list pages never repeat or skip a location (#1731)
          .order('name', { ascending: true })
          .order('id', { ascending: true });

        if (allLocations && allLocations.length > 0) {
          const lower = input.trim().toLowerCase();
          // Numbered selection (1, 2, 3…)
          const numIdx = parseInt(input.trim(), 10) - 1;
          if (!isNaN(numIdx) && numIdx >= 0 && numIdx < allLocations.length) {
            const matched = allLocations[numIdx];
            return { valid: true, data: { location_id: matched.id, _location_name: matched.name } };
          }
          // Exact name match (case-insensitive)
          let matched = allLocations.find(l => l.name.toLowerCase() === lower);
          // Substring match
          if (!matched) matched = allLocations.find(l => l.name.toLowerCase().includes(lower) || lower.includes(l.name.toLowerCase()));
          if (matched) {
            return { valid: true, data: { location_id: matched.id, _location_name: matched.name } };
          }
        }

        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.location_not_found') };
      },
      async next(ctx: FlowContext) {
        delete ctx.session.session_data._location_list_page;
        return 'select_service';
      },
    },

    // ── Select Service ──
    {
      id: 'select_service',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        if (!ctx.business) return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];

        // Bot latency 2026-11-19: skipIf just read this business's services for the
        // same message; reuse that list (same filters and order) instead of reading again.
        const activeCap = ctx.session.session_data.active_capability as string | undefined;
        visitServiceCatalog(ctx);
        const d = ctx.session.session_data;
        const matchedIds = ctx.session.session_data._matched_service_ids as string[] | undefined;
        const skipRead = servicesReadBySkipIf.get(ctx);
        servicesReadBySkipIf.delete(ctx);
        let services = skipRead && skipRead.classPath === (activeCap === 'class_booking')
          ? (matchedIds && matchedIds.length > 0 ? skipRead.services.filter(s => matchedIds.includes(s.id)) : skipRead.services)
          : await readSelectableServices(ctx, activeCap, matchedIds);

        if (!services || services.length === 0) {
          // The picker has been visited. An empty or failed read must never become a General booking.
          clearServiceCatalogState(d, true);
          return [stageServiceCatalogSnapshot(ctx, {
            type: 'list', title: getFlowCopy(ctx.copyLang, 'booking.service_title'),
            body: getFlowCopy(ctx.copyLang, 'booking.no_services'),
            buttonLabel: getFlowCopy(ctx.copyLang, 'nav.choose'),
            items: [{ title: getFlowCopy(ctx.copyLang, 'nav.back_to_menu'), postbackText: 'menu' }],
          }, 'choices', [])];
        }

        const groups = serviceGroups(services, ctx.copyLang, ctx.business.id);
        const group = groups.length > 1 ? groups.find(item => item.id === d._service_catalog_group) : undefined;
        const wasGrouped = !!d._service_catalog_group || !!serviceCatalogSnapshot(ctx) || !!d._service_catalog_validated;
        delete d._service_catalog_validated;
        if (!group) {
          delete d._service_catalog_group;
          if (groups.length > 1) return [categoryMenu(ctx, groups)];
          delete d._service_category_page;
        } else {
          services = group.services;
        }

        // Pre-fetch upcoming booking counts for class services to show spots left
        const classServices = services.filter(s => (s as Record<string, unknown>).is_class && s.max_capacity && s.max_capacity > 1);
        const spotsMap = new Map<string, number>();
        if (classServices.length > 0) {
          const todayStr = new Date().toISOString().split('T')[0];
          const futureDate = new Date();
          futureDate.setDate(futureDate.getDate() + 14);
          const futureDateStr = futureDate.toISOString().split('T')[0];
          // Bot latency 2026-11-19: one count per class, run together instead of one by one.
          const businessId = ctx.business.id;
          const counts = await Promise.all(classServices.map(cs => ctx.supabase
            .from('bookings')
            .select('id', { count: 'exact', head: true })
            .eq('business_id', businessId)
            .eq('service_id', cs.id)
            .in('status', ['confirmed', 'pending', 'in_progress'])
            .gte('date', todayStr)
            .lte('date', futureDateStr)));
          classServices.forEach((cs, i) => {
            spotsMap.set(cs.id, Math.max(0, (cs.max_capacity || 1) - (counts[i].count || 0)));
          });
        }

        const labels = getCategoryLabels(ctx.business.category);
        const title = group ? truncTitle(group.name, 24) : getFlowCopy(ctx.copyLang, 'booking.service_title');
        const question = group && ctx.copyLang !== 'en'
          ? labels.actionVerb === 'Book'
            ? getFlowCopy(ctx.copyLang, 'reservation.what_to_book')
            : await ctx.t(`What would you like to ${labels.actionVerb.toLowerCase()}?`)
          : `What would you like to ${labels.actionVerb.toLowerCase()}?`;
        const list = {
          type: 'list' as const,
          title,
          body: group && group.name !== title ? `${group.name}\n\n${question}` : question,
          buttonLabel: getFlowCopy(ctx.copyLang, 'nav.choose'),
          items: bookingListRows(ctx, '_service_list_page', services.map(s => {
            const cc = (ctx.business?.country_code || 'NG') as CountryCode;
            const sAny = s as Record<string, unknown>;
            const isClass = sAny.is_class === true;
            const classSchedule = (sAny.class_schedule as Array<{ day: string; time: string }>) || [];
            let desc = '';

            // For classes, show schedule + spots left
            if (isClass && classSchedule.length > 0) {
              const days = classSchedule.map(cs => cs.day.slice(0, 3).charAt(0).toUpperCase() + cs.day.slice(1, 3)).join('/');
              const time = classSchedule[0]?.time || '';
              const timeDisplay = time ? formatTime(time, true) : '';
              const spots = spotsMap.get(s.id);
              desc = `${days} ${timeDisplay}`;
              if (spots !== undefined) desc += ` • ${spots} spot${spots !== 1 ? 's' : ''} left`;
              if (s.price > 0) {
                const priceStr = s.price_is_variable ? fillFlowCopy(ctx.copyLang, 'booking.price_from', { price: formatCurrency(s.price, cc) }) : formatCurrency(s.price, cc);
                desc = `${priceStr} • ${desc}`;
              }
            } else if (s.price > 0) {
              const priceStr = s.price_is_variable ? fillFlowCopy(ctx.copyLang, 'booking.price_from', { price: formatCurrency(s.price, cc) }) : formatCurrency(s.price, cc);
              if (s.billing_type === 'recurring' && s.recurring_interval) {
                const suffix = s.recurring_interval === 'weekly' ? '/week' : '/month';
                desc = `${priceStr}${suffix}`;
              } else {
                desc = priceStr;
              }
              const meta = (s as Record<string, unknown>).metadata as Record<string, unknown> | null;
              const turnaround = meta?.turnaround_days as number | undefined;
              if (turnaround) {
                desc += ` • ${turnaround} day${turnaround > 1 ? 's' : ''}`;
              } else if (s.duration_minutes) {
                desc += s.duration_minutes >= 60
                  ? ` • ${Math.floor(s.duration_minutes / 60)}hr${s.duration_minutes % 60 ? ` ${s.duration_minutes % 60}min` : ''}`
                  : ` • ${s.duration_minutes}min`;
              }
            } else {
              const meta = (s as Record<string, unknown>).metadata as Record<string, unknown> | null;
              const turnaround = meta?.turnaround_days as number | undefined;
              if (turnaround) {
                desc = `${turnaround} day${turnaround > 1 ? 's' : ''}`;
              } else if (s.duration_minutes) {
                desc = s.duration_minutes >= 60
                  ? `${Math.floor(s.duration_minutes / 60)}hr${s.duration_minutes % 60 ? ` ${s.duration_minutes % 60}min` : ''}`
                  : `${s.duration_minutes}min`;
              }
            }
            const sTitle = s.name.length <= 24 ? s.name : s.name.slice(0, 23) + '…';
            const detailParts = s.price_is_variable && s.price > 0 ? [desc, s.name] : [s.name, desc];
            const sDesc = s.name.length > 24 ? detailParts.filter(Boolean).join(' · ').slice(0, 72) : desc;
            return { title: sTitle, description: sDesc, postbackText: s.id };
          }), group ? [{
            title: truncTitle(getFlowCopy(ctx.copyLang, 'ordering.back_to_categories'), 24),
            description: getFlowCopy(ctx.copyLang, 'ordering.browse_other'), postbackText: SERVICE_CATEGORY_BACK,
          }] : undefined),
          _localization: group ? { protectedValues: [group.name, title, ...services.map(service => service.name)] } : undefined,
        };
        if (group || wasGrouped) {
          const visibleIds = new Set(services.map(service => service.id));
          return [stageServiceCatalogSnapshot(ctx, list, group ? 'services' : 'flat',
            list.items.filter(item => visibleIds.has(item.postbackText)).map(item => item.postbackText))];
        }
        return [list];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const d = ctx.session.session_data;
        if (d._service_catalog_visited && d._service_catalog_visited !== ctx.business?.id) clearServiceCatalogState(d);
        const exactRepeat = d._repeat_selection_id === input;
        delete d._repeat_selection_id;
        const activeCap = d.active_capability as string | undefined;
        const typed = isTypedCatalogName(input, ctx.mediaType, ctx.verifiedVoiceTranscript);
        const snapshot = serviceCatalogSnapshot(ctx);
        const groupId = d._service_catalog_group;
        const matchedIds = d._matched_service_ids as string[] | undefined;
        const cached = servicesReadBySkipIf.get(ctx);
        const globalServices = !exactRepeat && (typed || snapshot || groupId || isListPageNav(input) || input.startsWith(SERVICE_CATEGORY_PREFIX))
          ? cached?.services ?? await readSelectableServices(ctx, activeCap, undefined)
          : null;
        const displayServices = globalServices?.filter(service => !matchedIds?.length || matchedIds.includes(service.id)) || [];
        const groups = serviceGroups(displayServices, ctx.copyLang, ctx.business?.id || '');
        const grouped = groups.length > 1;
        const group = groups.find(item => item.id === groupId);
        const refresh = async (stale = false, recognized = false): Promise<ValidationResult> => {
          if (stale) {
            clearServiceCatalogState(d, true);
            // Keep old ordinal replies invalid until a refreshed picker is accepted.
            d._service_catalog_snapshot = { kind: 'choices', ids: [], accepted: false };
          }
          const [choicePrompt] = await this.prompt(ctx);
          if (choicePrompt?.type !== 'list') {
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.service_not_found'), persistSessionDataOnFailure: true };
          }
          if (stale && groups.length > 0) {
            choicePrompt.body = `${getFlowCopy(ctx.copyLang, 'booking.category_unavailable')}\n\n${choicePrompt.body}`.slice(0, 1024);
          }
          return { valid: false, choicePrompt, recognizedServiceCatalogInput: recognized };
        };
        const openGroup = async (id: string, recognized = false): Promise<ValidationResult> => {
          if (!grouped || !groups.some(item => item.id === id)) return refresh(true);
          visitServiceCatalog(ctx);
          d._service_catalog_group = id;
          delete d._service_list_page;
          return refresh(false, recognized);
        };

        if (isListPageNav(input)) {
          if (groupId && !group) return refresh(true);
          if (grouped || snapshot) {
            const key = groupId || !grouped ? '_service_list_page' : '_service_category_page';
            d[key] = nextListPage(d[key], input);
            return refresh();
          }
          const page = await bookingPageSelection(input, ctx, '_service_list_page', this.prompt);
          if (page) return page;
        }
        if (input === SERVICE_CATEGORY_BACK) {
          delete d._service_catalog_group;
          delete d._service_list_page;
          return refresh();
        }
        if (input.startsWith(SERVICE_CATEGORY_PREFIX)) return openGroup(input);

        const number = typed && /^\d+$/.test(input.trim());
        let selectedId = input;
        if (number && (snapshot || grouped || d._service_catalog_validated)) {
          if (!snapshot?.accepted) return refresh();
          if (snapshot.kind !== 'flat') {
            selectedId = snapshot.ids[Number(input.trim()) - 1] || '';
            if (!selectedId) return refresh();
            if (selectedId.startsWith(SERVICE_CATEGORY_PREFIX)) return openGroup(selectedId);
          }
        }

        // A typed name may select any eligible service, even outside the displayed group/subset.
        // On the category screen, exact names and suggestions are resolved across both kinds.
        const categoryScreen = grouped && !groupId;
        if (typed && (!number || (!snapshot && !grouped)) && !exactRepeat) {
          if (categoryScreen || groupId || snapshot?.kind === 'choices') {
            const serviceChoices = (globalServices || []).map(service => ({ ...service, kind: 'service' as const }));
            const groupChoices = categoryScreen ? groups.map(item => ({ ...item, kind: 'category' as const })) : [];
            const candidates = [...groupChoices, ...serviceChoices];
            const norm = normalizeServiceCategory(input);
            // Include the canonical English alias for the shared localized Other services group.
            const exact = candidates.filter(item => normalizeServiceCategory(item.name) === norm ||
              (item.kind === 'category' && item.other && norm === 'other services'));
            const shortened = exact.length ? [] : candidates.filter(item =>
              truncTitle(item.name, 24) === input.trim() || (item.name.slice(0, 23) + '…') === input.trim());
            const { selected, choices } = exact.length === 1 ? { selected: exact[0], choices: [] }
              : exact.length > 1 ? { selected: null, choices: exact.slice(0, 3) }
              : shortened.length ? { selected: null, choices: shortened.slice(0, 3) }
              : matchCatalogName(input, candidates, true);
            if (choices.length) {
              visitServiceCatalog(ctx);
              const result = catalogChoicePrompt(choices, ctx.copyLang, item => item.kind === 'category'
                ? getFlowCopy(ctx.copyLang, 'ordering.category_label')
                : [getFlowCopy(ctx.copyLang, 'booking.service_label'), item.price > 0
                  ? item.price_is_variable
                    ? fillFlowCopy(ctx.copyLang, 'booking.price_from', { price: formatCurrency(item.price, ctx.business?.country_code || 'NG') })
                    : formatCurrency(item.price, ctx.business?.country_code || 'NG') : '', item.category].filter(Boolean).join(' · '), () => true);
              const prompt = result.choicePrompt!;
              for (const [index, item] of choices.entries()) {
                const title = prompt.items[index].title;
                if (choices.filter(choice => truncTitle(choice.name, 24) === title).length > 1) {
                  prompt.items[index].title = truncTitle(`${index + 1}. ${item.name}`, 24);
                }
              }
              prompt.body = [prompt.body, ...choices.map((item, index) =>
                `${index + 1}. ${getFlowCopy(ctx.copyLang, item.kind === 'category' ? 'ordering.category_label' : 'booking.service_label')} · ${item.name}${item.kind === 'service' && item.category ? ' · ' + item.category : ''}`)].join('\n').slice(0, 1024);
              result.choicePrompt = stageServiceCatalogSnapshot(ctx, prompt, 'choices', choices.map(item => item.id));
              // Keep exact catalog ambiguities, including duplicate service names, ahead of bare language aliases.
              result.recognizedServiceCatalogInput = exact.length > 1;
              return result;
            }
            if (selected?.kind === 'category') return openGroup(selected.id, exact.length === 1);
            if (selected?.kind === 'service') selectedId = selected.id;
          } else {
            const { selected, choices } = matchCatalogName(input, globalServices || [], true);
            if (choices.length) {
              return catalogChoicePrompt(choices, ctx.copyLang, item => item.price > 0
                ? item.price_is_variable
                  ? fillFlowCopy(ctx.copyLang, 'booking.price_from', { price: formatCurrency(item.price, ctx.business?.country_code || 'NG') })
                  : formatCurrency(item.price, ctx.business?.country_code || 'NG')
                : '', item => item.price_is_variable === true);
            }
            if (selected) selectedId = selected.id;
          }
        }
        if (number && selectedId === input && (!snapshot || snapshot.kind === 'flat') && !grouped) {
          // Legacy flat pickers retain the full-catalog ordinal.
          selectedId = globalServices?.[Number(input.trim()) - 1]?.id || '';
        }
        // Reject stale group/service taps and numbered rows that moved out of the shown group.
        if (!exactRepeat && groupId && !group && (!typed || number)) return refresh(true);
        if (!exactRepeat && group && (!typed || number) && snapshot?.kind !== 'choices' &&
            !group.services.some(service => service.id === selectedId)) return refresh(true);
        const { data: matched } = selectedId
          ? await selectableServiceQuery(ctx, activeCap, exactRepeat).eq('id', selectedId).maybeSingle()
          : { data: null };

        if (!matched) {
          if (snapshot || groupId || grouped) return refresh(!typed || !!number);
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.service_not_found') };
        }
        // Clear picker state before merchant branch evaluation. Keep visited recovery through an interrupted CAS.
        visitServiceCatalog(ctx);
        clearServiceCatalogState(d, true);
        d._service_catalog_validated = true;

        return {
          valid: true,
          data: {
            service_id: matched.id,
            service_name: matched.name,
            service_price: matched.price,
            _service_price_is_variable: (matched as Record<string, unknown>).price_is_variable === true,
            service_duration: matched.duration_minutes,
            service_deposit: matched.deposit_amount,
            service_billing_type: matched.billing_type || 'one_time',
            service_recurring_interval: matched.recurring_interval || null,
            _service_available_days: (matched as Record<string, unknown>).available_days || [],
            _service_available_from: (matched as Record<string, unknown>).available_from || null,
            _service_available_to: (matched as Record<string, unknown>).available_to || null,
            _service_max_capacity: (matched as Record<string, unknown>).max_capacity || 1,
            _service_buffer_minutes: (matched as Record<string, unknown>).buffer_minutes || 0,
            _service_metadata: (matched as Record<string, unknown>).metadata || null,
            _auto_approve: (matched as Record<string, unknown>).auto_approve !== false,
            _service_requires_staff: (matched as Record<string, unknown>).requires_staff || false,
            _service_staff_ids: (matched as Record<string, unknown>).staff_ids || [],
            _service_allow_staff_selection: (matched as Record<string, unknown>).allow_staff_selection || false,
            _service_is_class: (matched as Record<string, unknown>).is_class || false,
            _service_class_schedule: (matched as Record<string, unknown>).class_schedule || [],
          },
        };
      },
      async next(ctx: FlowContext) {
        delete ctx.session.session_data._service_list_page;
        delete ctx.session.session_data._service_catalog_validated;
        // Class services route to session selection instead of date/time
        if (ctx.session.session_data._service_is_class) return 'select_class_session';
        return 'select_date';
      },
      async skipIf(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (d._service_catalog_visited && d._service_catalog_visited !== ctx.business?.id) {
          clearServiceCatalogState(d);
        } else if (!d._service_catalog_visited && !d._repeat_selection_id && !d.skip_service &&
          ctx.hasServicePickerInput && ctx.business && ctx.session.business_id === ctx.business.id &&
          ctx.session.current_step === 'select_service' && Array.isArray(d._step_history) &&
          d._step_history[d._step_history.length - 1] === 'select_service') {
          // Legacy pickers record the last displayed step in history. A new handoff can seed that history
          // before its first prompt, so require an incoming picker reply as well.
          visitServiceCatalog(ctx);
        }
        if (d._repeat_selection_id || d._service_catalog_visited) return false;
        if (d.skip_service) return true;
        if (!ctx.business) return true;

        const skipActiveCap = d.active_capability as string | undefined;
        const services = await readSelectableServices(ctx, skipActiveCap, undefined);
        if (!services) {
          visitServiceCatalog(ctx);
          return false;
        }
        if (services.length === 0) {
          // Set default values so downstream steps don't crash on null service data
          ctx.session.session_data.service_id = null;
          ctx.session.session_data.service_name = 'General';
          ctx.session.session_data.service_price = 0;
          ctx.session.session_data._service_price_is_variable = false;
          ctx.session.session_data.service_duration = 30;
          ctx.session.session_data.service_deposit = null;
          ctx.session.session_data.service_billing_type = 'one_time';
          ctx.session.session_data.service_recurring_interval = null;
          ctx.session.session_data._service_available_days = [];
          ctx.session.session_data._service_available_from = null;
          ctx.session.session_data._service_available_to = null;
          ctx.session.session_data._service_max_capacity = 1;
          ctx.session.session_data._service_buffer_minutes = 0;
          ctx.session.session_data._service_metadata = null;
          ctx.session.session_data._auto_approve = true;
          ctx.session.session_data._service_requires_staff = false;
          ctx.session.session_data._service_staff_ids = [];
          ctx.session.session_data._service_allow_staff_selection = false;
          ctx.session.session_data._service_is_class = false;
          ctx.session.session_data._service_class_schedule = [];
          ctx.session.session_data.skip_service = true;
          return true;
        }

        // Owner decision: the customer always picks the service, even when there is only one
        servicesReadBySkipIf.set(ctx, { classPath: skipActiveCap === 'class_booking', services });
        return false;
      },
    },

    // ── Select Class Session ──
    {
      id: 'select_class_session',
      async skipIf(ctx: FlowContext) {
        // Only active for class services
        return !ctx.session.session_data._service_is_class;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const serviceId = ctx.session.session_data.service_id as string;
        const serviceName = ctx.session.session_data.service_name as string || 'Class';

        // Fetch upcoming sessions via RPC
        const { data: sessions } = await ctx.supabase
          .rpc('get_upcoming_class_sessions', { p_service_id: serviceId, p_limit: 10 });

        if (!sessions || sessions.length === 0) {
          return [{
            type: 'buttons' as const,
            body: `Sorry, there are no upcoming ${serviceName} sessions available right now.`,
            buttons: [
              { id: 'recovery_other_options', title: getFlowCopy(ctx.copyLang, 'nav.view_options') },
              { id: 'recovery_exit', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
            ],
          }];
        }

        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const bizMeta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const use12hr = bizMeta.time_format !== '24hr';

        const items = sessions
          .filter((s: { spots_taken: number; capacity: number }) => s.spots_taken < s.capacity)
          .slice(0, 10)
          .map((s: { session_id: string; session_date: string; start_time: string; capacity: number; spots_taken: number; staff_name: string | null }) => {
            const dateLabel = new Date(s.session_date + 'T00:00').toLocaleDateString(
              getLocale(cc), { weekday: 'short', day: 'numeric', month: 'short' },
            );
            const timeLabel = formatTime(s.start_time.slice(0, 5), use12hr);
            const remaining = s.capacity - s.spots_taken;
            let desc = `${remaining} spot${remaining !== 1 ? 's' : ''} left`;
            if (s.staff_name) desc = `${s.staff_name} • ${desc}`;
            return {
              title: `${dateLabel}, ${timeLabel}`,
              description: desc,
              postbackText: `class_session_${s.session_id}`,
            };
          });

        if (items.length === 0) {
          return [{
            type: 'buttons' as const,
            body: `All upcoming ${serviceName} sessions are fully booked.`,
            buttons: [
              { id: 'recovery_other_options', title: getFlowCopy(ctx.copyLang, 'nav.view_options') },
              { id: 'recovery_exit', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
            ],
          }];
        }

        return [{
          type: 'list' as const,
          title: getFlowCopy(ctx.copyLang, 'booking.session_title'),
          body: `Pick a ${serviceName} session:`,
          buttonLabel: getFlowCopy(ctx.copyLang, 'nav.choose'),
          items,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        // Recovery buttons from no-sessions / fully-booked prompts
        if (input === 'recovery_other_options') {
          return { valid: true, data: { _recovery_action: 'other_options' } };
        }
        if (input === 'recovery_exit') {
          return { valid: true, data: { _action: 'cancel' } };
        }

        const match = input.match(/^class_session_(.+)$/);
        if (!match) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.session_not_found') };
        }
        const sessionId = match[1];
        // The session must belong to the class chosen in this conversation (whose
        // service was already verified as this business's); a typed id is untrusted.
        const serviceId = ctx.session.session_data.service_id as string | undefined;
        if (!serviceId) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.session_unavailable') };
        }

        // Verify session exists, is scheduled, belongs to the chosen class, and has capacity
        const { data: session } = await ctx.supabase
          .from('class_sessions')
          .select('id, date, start_time, end_time, capacity, status, staff_id, location_id')
          .eq('id', sessionId)
          .eq('service_id', serviceId)
          .eq('status', 'scheduled')
          .maybeSingle();

        if (!session) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.session_unavailable') };
        }

        // Check capacity using SUM(party_size), matching book_slot_atomic authority
        const { data: capacityRows } = await ctx.supabase
          .from('bookings')
          .select('party_size')
          .eq('class_session_id', sessionId)
          .in('status', ['confirmed', 'pending', 'in_progress']);

        const occupied = (capacityRows || []).reduce((sum, r) => sum + (r.party_size || 1), 0);
        if (occupied >= session.capacity) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.session_full') };
        }

        return {
          valid: true,
          data: {
            // A real pick is never a cancel: drop any flag left from earlier in the chat (#1791)
            _action: undefined,
            _class_session_id: session.id,
            date: session.date,
            time: session.start_time.slice(0, 5),
            staff_id: session.staff_id || null,
            location_id: session.location_id || null,
          },
        };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._recovery_action === 'other_options') {
          delete ctx.session.session_data._recovery_action;
          return 'select_capability';
        }
        if (ctx.session.session_data._action === 'cancel') {
          return null;
        }
        // Skip date, staff, time selection — session determines all of these
        // Route to quantity step for class bookings (supports multi-spot booking)
        return 'select_quantity';
      },
    },

    // ── Select Staff ──
    {
      id: 'select_staff',
      async skipIf(ctx: FlowContext) {
        if (!ctx.business) return true;
        const d = ctx.session.session_data;
        // A new pass through this step (e.g. after "Change date") forgets an earlier "Any available"
        delete d._staff_any;

        // Table reservations don't use staff selection
        if (d._is_table_reservation) return true;

        // If service explicitly says no staff needed, skip
        if (d._service_requires_staff === false) return true;

        // Skip if staff capability not enabled and service doesn't require staff
        const caps = await getEnabledCapabilities(ctx.supabase, ctx.business.id);
        if (!caps.includes('staff') && !d._service_requires_staff) return true;

        // Get staff — prefer service-level staff_ids, fall back to all active staff
        const serviceStaffIds = d._service_staff_ids as string[] | undefined;
        let staff: Array<{ id: string; name: string; schedule: Record<string, unknown> }>;

        if (serviceStaffIds && serviceStaffIds.length > 0) {
          const { data } = await ctx.supabase
            .from('business_staff')
            .select('id, name, schedule')
            .eq('is_rider', false)
            .in('id', serviceStaffIds)
            .eq('is_active', true);
          staff = data || [];
        } else {
          const { data } = await ctx.supabase
            .from('business_staff')
            .select('id, name, schedule, services')
            .eq('is_rider', false)
            .eq('business_id', ctx.business.id)
            .eq('is_active', true);
          // Filter by service name match (legacy behavior)
          let all = data || [];
          const serviceName = d.service_name as string | undefined;
          if (serviceName && all.length > 0) {
            const matched = all.filter(s => {
              const svcs = (s as unknown as { services: string[] }).services;
              return !svcs || svcs.length === 0 || svcs.includes(serviceName);
            });
            if (matched.length > 0) all = matched;
          }
          staff = all;
        }

        if (staff.length === 0) {
          // No active staff at all — if requires_staff, block the booking
          if (d._service_requires_staff) {
            ctx.session.session_data._staff_unavailable = true;
            return false; // proceed to prompt which will show "no staff available"
          }
          return true;
        }

        // Filter by staff schedule — only show staff who work on the selected date
        const selectedDate = d.date as string | undefined;
        const serviceDurationForStaff = (d.service_duration as number) || 30;
        if (selectedDate) {
          const dayIdx = new Date(selectedDate + 'T00:00').getDay();
          staff = staff.filter(s => {
            const sched = s.schedule as Record<string, { start?: string; end?: string }> | null;
            if (!sched || Object.keys(sched).length === 0) return true; // No schedule = always available
            const daySchedule = getStaffDaySchedule(sched, dayIdx);
            return !!daySchedule && !!daySchedule.start; // Has a start time for this day
          });
        }

        if (staff.length === 0) {
          // All staff filtered out by schedule — if requires_staff, block
          if (d._service_requires_staff) {
            ctx.session.session_data._staff_unavailable = true;
            return false; // proceed to prompt which will show "no staff available"
          }
          return true;
        }

        // Auto-assign if only 1 staff or customer selection disabled
        const allowSelection = d._service_allow_staff_selection as boolean | undefined;
        if (staff.length === 1 || allowSelection === false) {
          let assigned = staff[0];
          // Pick least-busy staff (fewest bookings today)
          if (staff.length > 1) {
            const selectedDate = d.date as string;
            const counts = await Promise.all(staff.map(async s => {
              const { count } = await ctx.supabase
                .from('bookings')
                .select('id', { count: 'exact', head: true })
                .eq('business_id', ctx.business!.id)
                .eq('staff_id', s.id)
                .eq('date', selectedDate)
                .in('status', ['confirmed', 'pending', 'in_progress']);
              return { staff: s, bookings: count || 0 };
            }));
            counts.sort((a, b) => a.bookings - b.bookings);
            assigned = counts[0].staff;
          }
          ctx.session.session_data.staff_id = assigned.id;
          ctx.session.session_data.staff_name = assigned.name;
          return true;
        }

        ctx.session.session_data._available_staff = staff.map(s => ({ id: s.id, name: s.name }));
        return false;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        // If requires_staff but no staff available, tell the customer
        if (ctx.session.session_data._staff_unavailable) {
          return [{
            type: 'buttons' as const,
            body: getFlowCopy(ctx.copyLang, 'booking.no_staff'),
            buttons: [
              { id: 'pick_another_date_staff', title: getFlowCopy(ctx.copyLang, 'booking.pick_another_date') },
              { id: 'cancel_staff', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
            ],
          }];
        }

        const staff = ctx.session.session_data._available_staff as Array<{ id: string; name: string }>;
        const promptBody = getStaffPrompt(ctx.business?.category || 'other', ctx.copyLang);

        // Use a list message for 3+ staff members; buttons for 1-2
        if (staff.length >= 3) {
          const items = staff.map(s => ({
            title: truncTitle(s.name, 24),
            description: '',
            postbackText: `staff_${s.id}`,
          }));
          items.push({ title: getFlowCopy(ctx.copyLang, 'booking.any_available'), description: '', postbackText: 'staff_any' });
          return [{
            type: 'list',
            title: getFlowCopy(ctx.copyLang, 'booking.staff_title'),
            body: promptBody,
            buttonLabel: getFlowCopy(ctx.copyLang, 'nav.choose'),
            items: bookingListRows(ctx, '_staff_list_page', items),
          }];
        }

        const buttons = staff.slice(0, 2).map(s => ({
          id: `staff_${s.id}`,
          title: truncTitle(s.name),
        }));
        buttons.push({ id: 'staff_any', title: getFlowCopy(ctx.copyLang, 'booking.any_available') });

        return [{
          type: 'buttons',
          body: promptBody,
          buttons,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const page = await bookingPageSelection(input, ctx, '_staff_list_page', this.prompt);
        if (page) return page;
        // Handle staff-unavailable recovery actions
        if (input === 'pick_another_date_staff') {
          return { valid: true, data: { _staff_action: 'change_date' } };
        }
        if (input === 'cancel_staff') {
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('👍 No problem! Send *Hi* to explore other options.') });
          return { valid: true, data: { _staff_action: 'cancel' } };
        }

        // "Any available": no staff member yet. A staff member kept from an earlier pass is
        // dropped; create_booking picks one the booking function accepts (see claimAnyStaff).
        const anyStaff = { valid: true, data: { staff_id: null, staff_name: null, _staff_any: true } };
        if (input === 'staff_any') {
          return anyStaff;
        }
        const match = input.match(/^staff_(.+)$/);
        if (match) {
          const staffId = match[1];
          const staff = ctx.session.session_data._available_staff as Array<{ id: string; name: string }>;
          const found = staff?.find(s => s.id === staffId);
          if (found) {
            return { valid: true, data: { staff_id: found.id, staff_name: found.name, _staff_any: false } };
          }
        }
        // Fuzzy match by typed name (e.g., "Mike" matches "Mike Johnson")
        if (input.toLowerCase() === 'any' || input.toLowerCase() === 'anyone') {
          return anyStaff;
        }
        const staff = ctx.session.session_data._available_staff as Array<{ id: string; name: string }>;
        if (staff) {
          const lower = input.toLowerCase().trim();
          const nameMatch = staff.find(s =>
            s.name.toLowerCase() === lower ||
            s.name.toLowerCase().includes(lower) ||
            lower.includes(s.name.toLowerCase().split(' ')[0])
          );
          if (nameMatch) {
            return { valid: true, data: { staff_id: nameMatch.id, staff_name: nameMatch.name, _staff_any: false } };
          }
        }
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.staff_not_found') };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        delete ctx.session.session_data._staff_list_page;
        if (d._staff_action === 'change_date') {
          delete d.date;
          delete d._staff_action;
          delete d._staff_unavailable;
          return 'select_date';
        }
        if (d._staff_action === 'cancel') {
          delete d._staff_action;
          delete d._staff_unavailable;
          return null; // end session cleanly
        }
        delete d._staff_unavailable;
        return 'select_time';
      },
    },

    // ── Select Date ──
    {
      id: 'select_date',
      reshowAfterBack: reshowDateTimeAfterBack,
      async skipIf(ctx: FlowContext) {
        // Drop-off services (wig revamp, styling) don't need date/time
        const svcMeta = ctx.session.session_data._service_metadata as Record<string, unknown> | undefined;
        if (svcMeta?.is_dropoff) {
          ctx.session.session_data.date = new Date().toISOString().split('T')[0];
          return true;
        }

        const preDate = ctx.session.session_data.date as string | undefined;
        if (!preDate) return false;

        // Validate: must be in the future, business must be open, not fully booked
        const selected = new Date(preDate + 'T00:00');
        const today = new Date(); today.setHours(0, 0, 0, 0);

        // Tables: a pre-filled date follows the same-day rule, in the business's local
        // calendar. Today is kept only when the business timezone fits its country and a
        // slot is still free today; otherwise the tomorrow-first rule applies and the
        // picker is shown. Other flows keep the existing server-date check.
        if (ctx.session.session_data._is_table_reservation !== true) {
          if (selected < today) { delete ctx.session.session_data.date; return false; }
        } else {
          const local = await resolveBusinessLocalNow(ctx);
          if (local) {
            if (preDate < local.date || (preDate === local.date && !(await hasTableSlotLeftToday(ctx, local)))) {
              delete ctx.session.session_data.date; return false;
            }
          } else {
            const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1); tomorrow.setHours(0, 0, 0, 0);
            if (selected < tomorrow) { delete ctx.session.session_data.date; return false; }
          }
        }

        // Check business is open on this day
        const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
        const dayName = dayNames[selected.getDay()];
        const opHours = (ctx.business?.operating_hours || {}) as Record<string, { closed?: boolean }>;
        if (opHours[dayName]?.closed) { delete ctx.session.session_data.date; return false; }

        // Check available days for this service
        const availDays = (ctx.session.session_data._service_available_days as string[]) || [];
        if (availDays.length > 0 && !availDays.includes(dayName)) { delete ctx.session.session_data.date; return false; }

        // Not fully booked: the date list's check (#919)
        const isTableSkip = ctx.session.session_data._is_table_reservation === true;
        if (!isTableSkip || ctx.session.session_data.seating_resource_id) {
          const rows = await fetchSlotBookings(ctx, ...slotBookingRange(ctx, preDate));
          const staffSchedule = usesExactDateCheck(ctx) ? await loadStaffSchedule(ctx) : null;
          const localNow = isTableSkip ? await resolveBusinessLocalNow(ctx) : null;
          if (!(await dateHasRoom(ctx, preDate, rows, staffSchedule, localNow))) {
            delete ctx.session.session_data.date;
            return false;
          }
        }

        return true;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const messages: PromptMessage[] = [];

        // Send gallery images (max 3) if not already sent
        if (!ctx.session.session_data._gallery_sent) {
          const serviceId = ctx.session.session_data.service_id as string | undefined;
          if (serviceId) {
            const { data: svc } = await ctx.supabase
              .from('services')
              .select('gallery_urls')
              .eq('id', serviceId)
              .maybeSingle();
            const urls = (svc?.gallery_urls as string[]) || [];
            for (const url of urls.slice(0, 3)) {
              messages.push({ type: 'image' as const, imageUrl: url, caption: undefined });
            }
            ctx.session.session_data._gallery_sent = true;
          }
        }
        // Table bookings: photos of the tapped table or section (#892)
        messages.push(...await seatingGalleryMessages(ctx));

        const availableDays = (ctx.session.session_data._service_available_days as string[]) || [];
        const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
        const opHours = (ctx.business?.operating_hours || {}) as Record<string, { open?: string; close?: string; closed?: boolean }>;

        const isTableRes = ctx.session.session_data._is_table_reservation === true;
        const dateSeatingResourceId = ctx.session.session_data.seating_resource_id as string | null;

        // Fail-safe: table reservation mode requires a selected resource
        if (isTableRes && !dateSeatingResourceId) {
          return [{ type: 'text' as const, text: 'Please select a table first. Send *Hi* to start over.' }];
        }

        // Same-day bookings are for tables only, counted in the business timezone.
        // Without a readable timezone, tables keep the tomorrow-first list.
        const tableLocalNow = isTableRes ? await resolveBusinessLocalNow(ctx) : null;

        // Every open date in the booking window; the list pages through them (#916)
        const dates = await collectOpenDates(ctx, tableLocalNow);

        if (dates.length === 0) {
          // Offer waitlist if capability enabled
          const caps = (ctx.session.session_data.capabilities as string[]) || [];
          if (caps.includes('waitlist')) {
            return [...messages, {
              type: 'buttons' as const,
              body: getFlowCopy(ctx.copyLang, 'booking.no_dates_waitlist'),
              buttons: [
                { id: 'wl_join', title: getFlowCopy(ctx.copyLang, 'booking.join_waitlist') },
                { id: 'wl_skip', title: getFlowCopy(ctx.copyLang, 'nav.no_thanks') },
              ],
            }];
          }
          return [...messages, { type: 'text', text: getFlowCopy(ctx.copyLang, 'booking.no_dates') }];
        }

        // ── Quick date shortcuts: show "Tomorrow" / "This Saturday" / "Pick a Date" as buttons ──
        // Only show shortcuts on first prompt (not after "Pick a Date" was tapped)
        if (!ctx.session.session_data._show_full_date_list) {
          let tomorrowStr: string;
          let tomorrowDay: string;
          let nextSatStr: string;
          if (tableLocalNow) {
            // Tables: shortcuts follow the business's local calendar
            tomorrowStr = addDaysToDateStr(tableLocalNow.date, 1);
            tomorrowDay = dayNames[new Date(tomorrowStr + 'T00:00').getDay()];
            const todayDow = new Date(tableLocalNow.date + 'T00:00').getDay();
            nextSatStr = addDaysToDateStr(tableLocalNow.date, (6 - todayDow + 7) % 7 || 7);
          } else {
            const tomorrow = new Date();
            tomorrow.setDate(tomorrow.getDate() + 1);
            tomorrowStr = tomorrow.toISOString().split('T')[0];
            tomorrowDay = dayNames[tomorrow.getDay()];

            // Find next Saturday
            const nextSat = new Date();
            nextSat.setDate(nextSat.getDate() + ((6 - nextSat.getDay() + 7) % 7 || 7));
            nextSatStr = nextSat.toISOString().split('T')[0];
          }
          const tomorrowOpen = !opHours[tomorrowDay]?.closed && (availableDays.length === 0 || availableDays.includes(tomorrowDay));
          const tomorrowAvailable = dates.some(d => d.postbackText === tomorrowStr);
          const satOpen = !opHours['saturday']?.closed && (availableDays.length === 0 || availableDays.includes('saturday'));
          const satAvailable = dates.some(d => d.postbackText === nextSatStr);

          const quickButtons: Array<{ id: string; title: string }> = [];
          // Tables: "Today" first when a slot is still free today (already checked in the date scan)
          if (tableLocalNow && dates.some(d => d.postbackText === tableLocalNow.date)) {
            const todayDay = dayNames[new Date(tableLocalNow.date + 'T00:00').getDay()];
            quickButtons.push({ id: `date_${tableLocalNow.date}`, title: `Today (${todayDay.charAt(0).toUpperCase() + todayDay.slice(1, 3)})` });
          }
          if (tomorrowAvailable && tomorrowOpen) {
            const dayLabel = tomorrowDay.charAt(0).toUpperCase() + tomorrowDay.slice(1, 3);
            quickButtons.push({ id: `date_${tomorrowStr}`, title: `Tomorrow (${dayLabel})` });
          }
          if (satAvailable && satOpen && nextSatStr !== tomorrowStr && quickButtons.length < 2) {
            quickButtons.push({ id: `date_${nextSatStr}`, title: getFlowCopy(ctx.copyLang, 'booking.this_saturday') });
          }

          // Show quick buttons if we have at least 1 shortcut + "Pick a Date"
          if (quickButtons.length > 0) {
            // WhatsApp allows 3 buttons: at most 2 shortcuts, then "Pick a Date"
            const shortcuts = quickButtons.slice(0, 2);
            shortcuts.push({ id: 'pick_date', title: getFlowCopy(ctx.copyLang, 'booking.pick_a_date') });
            messages.push({
              type: 'buttons' as const,
              body: datePromptWithHint(ctx.business?.category || 'other', ctx.copyLang),
              buttons: shortcuts,
            });
            return messages;
          }
        }

        // Full date list (default fallback or after "Pick a Date" / a page row was tapped).
        // The page set by a "Later dates"/"Earlier dates" tap applies only with the flag.
        const requestedPage = ctx.session.session_data._show_full_date_list
          ? Number(ctx.session.session_data._date_page) || 0
          : 0;
        // Reset the flag so next time we show shortcuts again
        if (ctx.session.session_data._show_full_date_list) {
          delete ctx.session.session_data._show_full_date_list;
        }
        const dateItems = pageDateRows(dates, requestedPage, ctx.copyLang);

        messages.push({
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'booking.select_date'),
          body: datePromptWithHint(ctx.business?.category || 'other', ctx.copyLang),
          buttonLabel: getFlowCopy(ctx.copyLang, 'booking.choose_date'),
          items: dateItems,
        });
        return messages;
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        // Handle waitlist join from "no dates" prompt
        if (input === 'wl_join') {
          return { valid: true, data: { _join_waitlist: true } };
        }
        if (input === 'wl_skip') {
          return { valid: true, data: { _action: 'cancel' } };
        }

        // Handle "Pick a Date" button — show full date list on re-prompt
        if (input === 'pick_date') {
          ctx.session.session_data._show_full_date_list = true;
          delete ctx.session.session_data._date_page;
          await ctx.supabase.from('bot_sessions').update({ session_data: ctx.session.session_data }).eq('id', ctx.session.id);
          return { valid: false, errorMessage: undefined };
        }

        // "Later dates" / "Earlier dates" rows: show that page of the list (#916)
        const pageTap = /^dates_page_(\d{1,3})$/.exec(input);
        if (pageTap) {
          ctx.session.session_data._date_page = Number(pageTap[1]);
          ctx.session.session_data._show_full_date_list = true;
          return { valid: false, errorMessage: undefined, persistSessionDataOnFailure: true };
        }

        // Every date error re-shows the full date list from the first page,
        // so the customer can always tap a date (#916)
        const fail = (errorMessage: string): ValidationResult => {
          ctx.session.session_data._show_full_date_list = true;
          delete ctx.session.session_data._date_page;
          return { valid: false, errorMessage };
        };

        const notARealDate = "That date doesn't look right. Try a date like *20 Dec*, or tap one from the list.";
        const unreadable = 'Try typing a date like *20 Dec*, a day like *Saturday*, or *tomorrow*. Or tap a date from the list.';

        // Same-day is for tables only, in the business timezone (null → tomorrow-first rule)
        const isTableRes = ctx.session.session_data._is_table_reservation === true;
        const tableLocalNow = isTableRes ? await resolveBusinessLocalNow(ctx) : null;

        // Handle quick date shortcut buttons (date_YYYY-MM-DD)
        let dateStr = input;
        // A typed date without a year whose day this year has passed ("4 Nov" on 5 Nov)
        let typedRolledOver = false;
        const quickDateMatch = /^date_(\d{4}-\d{2}-\d{2})$/.exec(input);
        if (quickDateMatch) {
          dateStr = quickDateMatch[1];
        } else if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) {
          // Natural language date parsing — tolerant of surrounding text (e.g., "tomorrow at 6pm")
          const lower = input.toLowerCase().trim();
          const now = new Date();
          // Typed calendar dates: "Dec 20", "20 Dec", "20th December", "20/12", "20/12/2026" (#916).
          // Slash dates are day/month; month/day for US businesses.
          const monthFirst = (ctx.business?.country_code || '').toUpperCase() === 'US';
          const serverToday = now.toISOString().split('T')[0];
          const looksTyped = parseTypedDate(input, { today: serverToday, monthFirst }) !== null;
          if (/\b(today|2day|todey)\b/.test(lower)) {
            dateStr = tableLocalNow ? tableLocalNow.date : now.toISOString().split('T')[0];
          } else if (/\b(tomorrow|2moro|2morrow|tmrw|tmr|2mr|2mrw)\b/.test(lower)) {
            const tmr = new Date(now); tmr.setDate(tmr.getDate() + 1);
            dateStr = tableLocalNow ? addDaysToDateStr(tableLocalNow.date, 1) : tmr.toISOString().split('T')[0];
          } else if (/\bnext\s*week\b/.test(lower)) {
            const nw = new Date(now); nw.setDate(nw.getDate() + 7);
            dateStr = nw.toISOString().split('T')[0];
          } else if (looksTyped) {
            // A date without a year is the next one not before today, in the business's local calendar
            const localToday = tableLocalNow?.date ?? (await resolveBusinessLocalNow(ctx))?.date ?? serverToday;
            const typed = parseTypedDate(input, { today: localToday, monthFirst });
            if (!typed || typed.kind === 'invalid') {
              return fail(notARealDate);
            }
            dateStr = typed.date;
            typedRolledOver = typed.rolledOver === true;
          } else if (/^(mon|tue|wed|thu|fri|sat|sun)/i.test(lower) || /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(lower)) {
            const dayMap: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
            const dayMatch = lower.match(/\b(sun|mon|tue|wed|thu|fri|sat)\w*/i);
            if (dayMatch) {
              const target = dayMap[dayMatch[1].slice(0, 3).toLowerCase()];
              if (target !== undefined) {
                const d = new Date(now);
                const diff = (target - d.getDay() + 7) % 7 || 7;
                d.setDate(d.getDate() + diff);
                dateStr = d.toISOString().split('T')[0];
              }
            }
          } else {
            // The old `new Date(input)` fallback read "Dec 20" as 2001-12-20; unknown text now gets help instead
            return fail(unreadable);
          }
        }

        if (!isCalendarDate(dateStr)) {
          return fail(/^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? notARealDate : unreadable);
        }

        const selected = new Date(dateStr + 'T00:00');
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        tomorrow.setHours(0, 0, 0, 0);

        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const maxAdvanceDays = (meta.max_advance_days as number) || BOOKING_DEFAULTS.maxAdvanceDays;
        // "4 Nov" typed on 5 Nov means next year's, which is too far ahead; say it has passed instead
        const tooFarMessage = typedRolledOver
          ? 'That date has passed. Try *tomorrow* or pick a future date.'
          : `Bookings open up to ${maxAdvanceDays} days ahead. Please pick an earlier date.`;

        if (tableLocalNow) {
          // Tables: today onwards in the business's local calendar
          if (dateStr < tableLocalNow.date) return fail('That date has passed. Try *tomorrow* or pick a future date.');
          if (dateStr === tableLocalNow.date && !(await hasTableSlotLeftToday(ctx, tableLocalNow))) {
            return fail('There are no more times left today. Try *tomorrow* or pick a future date.');
          }
          if (dateStr > addDaysToDateStr(tableLocalNow.date, maxAdvanceDays)) return fail(tooFarMessage);
        } else {
          if (selected < tomorrow) return fail('That date has passed. Try *tomorrow* or pick a future date.');

          const maxDate = new Date();
          maxDate.setDate(maxDate.getDate() + maxAdvanceDays);
          if (selected > maxDate) return fail(tooFarMessage);
        }

        // The same rules as the date list (#916): closed days, the service's days, fully booked
        if (isTableRes && !ctx.session.session_data.seating_resource_id) {
          return fail('Please select a table first. Send *Hi* to start over.');
        }
        const openDates = await collectOpenDates(ctx, tableLocalNow);
        if (!openDates.some(d => d.postbackText === dateStr)) {
          const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
          const dayName = dayNames[selected.getDay()];
          const dayPlural = `${dayName.charAt(0).toUpperCase()}${dayName.slice(1)}s`;
          const opHours = (ctx.business?.operating_hours || {}) as Record<string, { closed?: boolean }>;
          if (opHours[dayName]?.closed) return fail(`We're closed on ${dayPlural}. Please pick another date.`);
          const availDays = (ctx.session.session_data._service_available_days as string[]) || [];
          if (availDays.length > 0 && !availDays.includes(dayName)) {
            return fail(`This service isn't available on ${dayPlural}. Please pick another date.`);
          }
          return fail('That day is fully booked. Please pick another date.');
        }

        delete ctx.session.session_data._date_page;
        delete ctx.session.session_data._time_list_page; // a new date's times start on page one (#1730)
        ctx.intelligence.resetAbuse(ctx.from);
        return { valid: true, data: { date: dateStr } };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._join_waitlist) return 'waitlist_join';
        if (ctx.session.session_data._action === 'cancel') {
          delete ctx.session.session_data._action;
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('👍 No problem! Send *Hi* to explore other options.') });
          return null; // end session cleanly
        }
        return 'select_staff';
      },
    },

    // ── Select Time ──
    {
      id: 'select_time',
      reshowAfterBack: reshowDateTimeAfterBack,
      async skipIf(ctx: FlowContext) {
        // Drop-off services don't need time selection
        const svcMeta = ctx.session.session_data._service_metadata as Record<string, unknown> | undefined;
        if (svcMeta?.is_dropoff) {
          ctx.session.session_data.time = '00:00'; // valid time for DB; display handled separately
          return true;
        }

        const preTime = ctx.session.session_data.time as string | undefined;
        const dateStr = ctx.session.session_data.date as string | undefined;
        if (!preTime || !dateStr) return false;

        // Validate: time must be within business operating hours for this day
        const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
        const selectedDay = dayNames[new Date(dateStr + 'T00:00').getDay()];
        const opHours = (ctx.business?.operating_hours || {}) as Record<string, { open?: string; close?: string; closed?: boolean }>;
        const dayHours = opHours[selectedDay];

        const openTime = (dayHours && !dayHours.closed && dayHours.open) ? dayHours.open : '08:00';
        const closeTime = (dayHours && !dayHours.closed && dayHours.close) ? dayHours.close : '22:00';

        const preMinutes = timeToMinutes(preTime);
        const openMinutes = timeToMinutes(openTime);
        let closeMinutes = timeToMinutes(closeTime);

        // Handle midnight-crossing hours (e.g., 22:00-06:00)
        const crossesMidnight = closeMinutes <= openMinutes;
        if (crossesMidnight) closeMinutes += 24 * 60;

        // Normalize preMinutes for comparison when hours cross midnight
        const adjustedPreMinutes = (crossesMidnight && preMinutes < openMinutes)
          ? preMinutes + 24 * 60
          : preMinutes;

        // If time is outside operating hours, clear it and show the picker
        if (adjustedPreMinutes < openMinutes || adjustedPreMinutes >= closeMinutes) {
          delete ctx.session.session_data.time;
          return false;
        }

        // If time is in the past (today), clear it
        const now = new Date();
        const todayStr = now.toISOString().split('T')[0];
        if (dateStr === todayStr) {
          const nowMinutes = now.getHours() * 60 + now.getMinutes();
          if (preMinutes <= nowMinutes) { delete ctx.session.session_data.time; return false; }
        }

        // Tables: also judge "past" in the business timezone (same-day bookings)
        if (ctx.session.session_data._is_table_reservation === true) {
          const local = await resolveBusinessLocalNow(ctx);
          if (local && dateStr === local.date && preMinutes <= local.minutes) {
            delete ctx.session.session_data.time;
            return false;
          }
        }

        // Booked, or not a time the list offers: show the time list instead (#919)
        if (await checkTimeOpen(ctx, dateStr, preTime.slice(0, 5)) !== 'open') {
          delete ctx.session.session_data.time;
          return false;
        }

        return true;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const dateStr = ctx.session.session_data.date as string;
        const dateLabel = new Date(dateStr + 'T00:00').toLocaleDateString(getLocale((ctx.business?.country_code || 'NG') as CountryCode), { weekday: 'long', day: 'numeric', month: 'short' });

        // Open times: the time list's rules and the booking function's (#919)
        const pref = ctx.session.session_data._time_preference as string | undefined;
        const maxCapacity = (ctx.session.session_data._service_max_capacity as number) || 1;
        const availableSlots = await openTimesForDate(ctx, dateStr, { pref });

        if (availableSlots.length === 0) {
          // All slots fully booked — show buttons to pick new date or cancel
          return [{
            type: 'buttons',
            body: `All time slots on ${dateLabel} are fully booked.`,
            buttons: [
              { id: 'pick_another_date', title: getFlowCopy(ctx.copyLang, 'booking.pick_another_date') },
              { id: 'cancel_booking', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
            ],
          }];
        }

        const prefLabel = pref ? ` ${pref}` : '';
        const bizMeta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const use12hr = bizMeta.time_format !== '24hr'; // default to 12hr

        const timeRows = availableSlots.map(s => ({
          title: formatTime(s.time, use12hr),
          description: maxCapacity > 1 ? `${s.remaining} spot${s.remaining !== 1 ? 's' : ''} left` : undefined,
          postbackText: s.time, // always send 24hr format as postback value
        }));
        // WhatsApp lists take 10 rows in all: page the times with the shared pager and
        // keep "Change Date" on every page (#1730). The pager puts fixed rows first;
        // "Change Date" stays last, where it has always been.
        const changeDate = { title: getFlowCopy(ctx.copyLang, 'booking.change_date'), description: getFlowCopy(ctx.copyLang, 'booking.change_date_desc'), postbackText: 'change_date' };
        const items = bookingListRows(ctx, '_time_list_page', timeRows, [changeDate]).filter(row => row !== changeDate);
        items.push(changeDate);

        // Table bookings whose date was already given skip select_date: show the seat's photos here (#892)
        return [...await seatingGalleryMessages(ctx), {
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'booking.select_time'),
          body: `Pick a${prefLabel} time on ${dateLabel}:`,
          buttonLabel: getFlowCopy(ctx.copyLang, 'booking.choose_time'),
          items,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        // "More Options" / previous-page rows: show that page of the time list (#1730)
        const page = await bookingPageSelection(input, ctx, '_time_list_page', this.prompt);
        if (page) return page;

        // Handle "Change Date" navigation
        if (input === 'change_date' || input === 'pick_another_date') {
          return { valid: true, data: { _time_action: 'change_date' } };
        }
        // Handle cancel from fully-booked prompt
        if (input === 'cancel_booking') {
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('👍 No problem! Send *Hi* to explore other options.') });
          return { valid: true, data: { _time_action: 'cancel' } };
        }

        // Extract time from rich text (e.g., "6pm for 5 people" → "6pm")
        let timeInput = input.trim();
        if (!/^\d{2}:\d{2}$/.test(timeInput) && !/^time_/.test(timeInput)) {
          // Not a postback — try to extract time from natural text
          const richTimeMatch = timeInput.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)\b/i);
          const rich24Match = timeInput.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
          const richByMatch = timeInput.match(/\b(?:by|at|around)\s+(\d{1,2})(?:\s*o'?clock)?\b(?!\s*(?:people|person|guest|pax|am|pm))/i);
          if (richTimeMatch) {
            let hours = parseInt(richTimeMatch[1]);
            const minutes = richTimeMatch[2] || '00';
            const period = richTimeMatch[3].replace(/\./g, '').toLowerCase();
            if (period === 'pm' && hours < 12) hours += 12;
            if (period === 'am' && hours === 12) hours = 0;
            timeInput = `${hours.toString().padStart(2, '0')}:${minutes}`;
          } else if (rich24Match) {
            timeInput = `${rich24Match[1].padStart(2, '0')}:${rich24Match[2]}`;
          } else if (richByMatch) {
            let h = parseInt(richByMatch[1]);
            if (h >= 1 && h <= 7) h += 12;
            if (h >= 8 && h <= 23) timeInput = `${h.toString().padStart(2, '0')}:00`;
          }
        }

        // Accept HH:MM, HH:MM AM/PM, "10am", "2pm", "2:30pm"
        let normalizedTime = timeInput;
        const ampmMatch = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(normalizedTime);
        if (ampmMatch) {
          let h = parseInt(ampmMatch[1], 10);
          const m = ampmMatch[2] || '00';
          const period = ampmMatch[3].toLowerCase();
          if (period === 'pm' && h < 12) h += 12;
          if (period === 'am' && h === 12) h = 0;
          normalizedTime = `${String(h).padStart(2, '0')}:${m}`;
        }
        const timeMatch = /^(\d{1,2}):(\d{2})$/.exec(normalizedTime);
        if (!timeMatch) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.time_hint') };
        }
        input = normalizedTime;

        // Double-check slot availability (prevent race condition)
        const dateStr = ctx.session.session_data.date as string;
        const isTableRes = ctx.session.session_data._is_table_reservation === true;
        const valSeatingResourceId = ctx.session.session_data.seating_resource_id as string | null;

        if (isTableRes && valSeatingResourceId) {
          // Same-day tables: book_table_atomic accepts past times, so refuse them here
          const local = await resolveBusinessLocalNow(ctx);
          if (local && dateStr === local.date && timeToMinutes(input) <= local.minutes) {
            return { valid: false, errorMessage: 'That time has already passed today. Pick a later time.' };
          }
        }

        // Only a time the list would offer now: open hours, not booked, and the
        // booking function's overlap rules (#919). Authoritative concurrency stays
        // in book_slot_atomic / book_table_atomic; this is UX-level.
        const timeCheck = await checkTimeOpen(ctx, dateStr, input);
        if (timeCheck === 'taken') {
          return {
            valid: false,
            errorMessage: isTableRes && valSeatingResourceId
              ? 'That time is already reserved for this table. Try a different time.'
              : getFlowCopy(ctx.copyLang, 'booking.time_taken'),
          };
        }
        if (timeCheck === 'not_offered') {
          return { valid: false, errorMessage: "That time isn't available. Please pick a time from the list." };
        }

        ctx.intelligence.resetAbuse(ctx.from);
        return { valid: true, data: { time: input } };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        delete d._time_list_page; // the next time list starts on its first page (#1730)
        if (d._time_action === 'change_date') {
          delete d.date;
          delete d.time; // a time kept after it was taken (#919) is not for the new date
          delete d._time_action;
          return 'select_date';
        }
        if (d._time_action === 'cancel') {
          delete d._time_action;
          return null; // end session cleanly
        }
        // New time after the last one was taken: show the summary again to confirm (#919)
        if (d._slot_taken_return) return 'confirmation';
        return 'select_addons';
      },
    },

    // ── Select Add-ons ──
    {
      id: 'select_addons',
      async skipIf(ctx: FlowContext) {
        if (!ctx.business) return true;
        // Table reservations are a flat per-reservation deposit and book_table_atomic
        // stores no add-ons, so offering them would show items that are never saved
        // or charged. Clear any add-on state carried over from an earlier selection.
        if (ctx.session.session_data._is_table_reservation === true) {
          delete ctx.session.session_data._available_addons;
          delete ctx.session.session_data._selected_addons;
          return true;
        }
        const serviceId = ctx.session.session_data.service_id as string | undefined;
        const { data: addons } = await ctx.supabase
          .from('service_addons')
          .select('id, name, price, is_required')
          .eq('business_id', ctx.business.id)
          .eq('is_active', true)
          .or(serviceId ? `service_id.eq.${sanitizeFilterValue(serviceId)},service_id.is.null` : 'service_id.is.null')
          .order('sort_order');
        if (!addons || addons.length === 0) return true;
        ctx.session.session_data._available_addons = addons;
        // Auto-select required add-ons
        const required = addons.filter(a => a.is_required);
        if (required.length > 0) {
          ctx.session.session_data._selected_addons = required.map(a => ({ id: a.id, name: a.name, price: a.price }));
        }
        // If all are required, skip the step
        if (required.length === addons.length) return true;
        return false;
      },
      nextAfterPrompt(ctx: FlowContext) {
        return ctx.session.session_data._is_table_reservation === true ? 'select_quantity' : undefined;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        // "Back" re-shows this prompt without running skipIf. A table never gets
        // add-ons, so clear any carried-over state and show party size instead.
        if (ctx.session.session_data._is_table_reservation === true) {
          delete ctx.session.session_data._available_addons;
          delete ctx.session.session_data._selected_addons;
          return schedulingFlow.steps.find(step => step.id === 'select_quantity')!.prompt(ctx);
        }
        const addons = (ctx.session.session_data._available_addons as Array<{ id: string; name: string; price: number; is_required: boolean }> | undefined) ?? [];
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const optional = addons.filter(a => !a.is_required);
        const items = optional.map(a => buildListItem({
          name: a.name,
          detail: formatCurrency(a.price, cc),
          postbackText: a.id,
        }));
        items.push({ title: getFlowCopy(ctx.copyLang, 'booking.no_addons'), postbackText: 'skip_addons' });
        return [{
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'booking.addons_title'),
          body: getFlowCopy(ctx.copyLang, 'booking.addons_body'),
          buttonLabel: getFlowCopy(ctx.copyLang, 'booking.view_addons'),
          items: bookingListRows(ctx, '_addon_list_page', items),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        // Reached for a table only via a 'require' override after "back": move on, never loop.
        if (ctx.session.session_data._is_table_reservation === true) return { valid: true };
        const page = await bookingPageSelection(input, ctx, '_addon_list_page', this.prompt);
        if (page) return page;
        if (input === 'skip_addons') return { valid: true };
        const addons = ctx.session.session_data._available_addons as Array<{ id: string; name: string; price: number }>;
        const found = addons?.find(a => a.id === input);
        if (!found) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.addon_hint') };
        const existing = (ctx.session.session_data._selected_addons as Array<{ id: string; name: string; price: number }>) || [];
        if (!existing.find(a => a.id === found.id)) {
          ctx.session.session_data._selected_addons = [...existing, { id: found.id, name: found.name, price: found.price }];
        }
        return { valid: true };
      },
      async next(ctx: FlowContext) {
        delete ctx.session.session_data._addon_list_page;
        return 'apply_promo';
      },
    },

    // ── Apply Promo Code ──
    {
      id: 'apply_promo',
      async skipIf(ctx: FlowContext) {
        if (clearTablePromoState(ctx)) return true;
        if (!ctx.business) return true;
        // Skip if service is free
        const price = ctx.session.session_data.service_price as number || 0;
        if (price <= 0) return true;
        // Skip if no active promo codes apply to this service
        const { data: promos } = await ctx.supabase
          .from('promo_codes')
          .select('id, applicable_services, applicable_flow_types')
          .eq('business_id', ctx.business.id)
          .eq('is_active', true)
          .limit(20);

        if (!promos || promos.length === 0) return true;

        const serviceId = ctx.session.session_data.service_id as string;
        const hasApplicablePromo = promos.some(p => {
          const services = (p.applicable_services as string[]) || [];
          const flows = (p.applicable_flow_types as string[]) || [];
          if (services.length === 0 && flows.length === 0) return true;
          if (flows.length > 0 && !flows.includes('scheduling')) return false;
          if (services.length > 0 && serviceId && !services.includes(serviceId)) return false;
          return true;
        });
        return !hasApplicablePromo;
      },
      nextAfterPrompt(ctx: FlowContext) {
        return ctx.session.session_data._is_table_reservation === true ? 'select_quantity' : undefined;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        // Direct/resumed entry uses the existing party-size prompt, never a promo offer.
        if (clearTablePromoState(ctx)) {
          return schedulingFlow.steps.find(step => step.id === 'select_quantity')!.prompt(ctx);
        }
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'booking.promo_ask'),
          buttons: [
            { id: 'promo_yes', title: getFlowCopy(ctx.copyLang, 'booking.promo_yes') },
            { id: 'promo_no', title: getFlowCopy(ctx.copyLang, 'booking.promo_no') },
          ],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (clearTablePromoState(ctx)) return { valid: true };
        if (input === 'promo_no') {
          clearBookingPromo(ctx.session.session_data);
          return { valid: true };
        }
        if (input === 'promo_yes') {
          clearBookingPromo(ctx.session.session_data);
          return { valid: true, data: { _promo_entering: true } };
        }
        if (isPromoTap(ctx)) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'invalidSelection') };
        // User typed a code directly
        const code = input.toUpperCase().trim();
        if (code.length < 3 && !isPromoDeclineCode(code)) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_short') };

        const { data: promo, error } = await findCheckoutPromo(ctx, code);

        if (!promo && !error && isPromoDeclineCode(code)) {
          clearBookingPromo(ctx.session.session_data);
          return { valid: true };
        }
        if (!promo) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_invalid') };
        const eligibility = validatePromoForCheckout(promo, {
          businessId: ctx.business!.id, flow: 'scheduling',
          itemIds: [ctx.session.session_data.service_id as string],
          subtotal: (ctx.session.session_data.service_price as number) || 0,
        });
        if (!eligibility.ok) return { valid: false, errorMessage: eligibility.reason };
        if (promo.max_uses && promo.current_uses >= promo.max_uses) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_limit') };
        if (promo.valid_until && new Date(promo.valid_until) < new Date()) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_expired') };

        // Check if this customer already used this promo code
        const promoPhone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
        const { count: priorPromoUses } = await ctx.supabase
          .from('bookings')
          .select('id', { count: 'exact', head: true })
          .eq('business_id', ctx.business!.id)
          .eq('guest_phone', promoPhone)
          .not('status', 'eq', 'cancelled')
          .eq('promo_code_id', promo.id);
        if ((priorPromoUses || 0) > 0) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_used') };
        }

        const servicePrice = (ctx.session.session_data.service_price as number) || 0;
        if (promo.min_order_amount && servicePrice < promo.min_order_amount) {
          return { valid: false, errorMessage: `Minimum amount for this code is ${formatCurrency(promo.min_order_amount, (ctx.business?.country_code || 'NG') as CountryCode)}.` };
        }

        const discount = eligibility.discount;

        delete ctx.session.session_data._promo_entering;
        return { valid: true, data: { _promo_code: code, _promo_id: promo.id, _promo_discount: discount } };
      },
      async next(ctx: FlowContext) {
        if (clearTablePromoState(ctx)) return 'select_quantity';
        if (ctx.session.session_data._promo_entering) return 'enter_promo_code';
        // Confirm promo applied
        if (ctx.session.session_data._promo_code) {
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          const discount = ctx.session.session_data._promo_discount as number;
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(`✅ Promo code *${ctx.session.session_data._promo_code}* verified!\n🏷️ ${formatCurrency(discount, cc)} discount will be applied at checkout.`) });
        }
        return 'select_quantity';
      },
    },

    // ── Enter Promo Code (text input) ──
    {
      id: 'enter_promo_code',
      nextAfterPrompt(ctx: FlowContext) {
        return ctx.session.session_data._is_table_reservation === true ? 'select_quantity' : undefined;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        // Direct/resumed entry uses the existing party-size prompt, never a promo offer.
        if (clearTablePromoState(ctx)) {
          return schedulingFlow.steps.find(step => step.id === 'select_quantity')!.prompt(ctx);
        }
        return promoEntryPrompt(ctx);
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (clearTablePromoState(ctx)) return { valid: true };
        if (resolvePromoEntryPostback(ctx.session, input, ctx.mediaType) === 'continue') {
          clearBookingPromo(ctx.session.session_data);
          return { valid: true };
        }
        if (isPromoTap(ctx) || isPromoEntryPostback(input)) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'invalidSelection') };
        const code = input.toUpperCase().trim();
        if (code.length < 3 && !isPromoDeclineCode(code)) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_short') };

        const { data: promo, error } = await findCheckoutPromo(ctx, code);

        if (!promo && !error && isPromoDeclineCode(code)) {
          clearBookingPromo(ctx.session.session_data);
          return { valid: true };
        }
        if (!promo) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_invalid') };
        const eligibility = validatePromoForCheckout(promo, {
          businessId: ctx.business!.id, flow: 'scheduling',
          itemIds: [ctx.session.session_data.service_id as string],
          subtotal: (ctx.session.session_data.service_price as number) || 0,
        });
        if (!eligibility.ok) return { valid: false, errorMessage: eligibility.reason };
        if (promo.max_uses && promo.current_uses >= promo.max_uses) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_limit') };
        if (promo.valid_until && new Date(promo.valid_until) < new Date()) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_expired') };

        // Check if this customer already used this promo code
        const promoPhone2 = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
        const { count: priorPromoUses2 } = await ctx.supabase
          .from('bookings')
          .select('id', { count: 'exact', head: true })
          .eq('business_id', ctx.business!.id)
          .eq('guest_phone', promoPhone2)
          .not('status', 'eq', 'cancelled')
          .eq('promo_code_id', promo.id);
        if ((priorPromoUses2 || 0) > 0) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_used') };
        }

        const servicePrice = (ctx.session.session_data.service_price as number) || 0;
        if (promo.min_order_amount && servicePrice < promo.min_order_amount) {
          return { valid: false, errorMessage: `Minimum amount for this code is ${formatCurrency(promo.min_order_amount, (ctx.business?.country_code || 'NG') as CountryCode)}.` };
        }

        const discount = eligibility.discount;

        delete ctx.session.session_data._promo_entering;
        delete ctx.session.session_data._checkout_promo_entry;
        return { valid: true, data: { _promo_code: code, _promo_id: promo.id, _promo_discount: discount } };
      },
      async next(ctx: FlowContext) {
        if (clearTablePromoState(ctx)) return 'select_quantity';
        // Confirm promo applied
        if (ctx.session.session_data._promo_code) {
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          const discount = ctx.session.session_data._promo_discount as number;
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(`✅ Promo code *${ctx.session.session_data._promo_code}* verified!\n🏷️ ${formatCurrency(discount, cc)} discount will be applied at checkout.`) });
        }
        return 'select_quantity';
      },
      async skipIf(ctx: FlowContext) {
        // Returning here from quantity must allow replacing or declining a prior code.
        return clearTablePromoState(ctx);
      },
    },

    // ── Select Quantity ──
    {
      id: 'select_quantity',
      nextAfterPrompt(ctx: FlowContext) {
        if (!ctx.session.session_data._seating_reselect_time) return undefined;
        delete ctx.session.session_data._seating_reselect_time;
        return 'select_time';
      },
      async skipIf(ctx: FlowContext) {
        // ── Table reservations: enforce resource min/max BEFORE generic skips ──
        // Service/business skip_quantity and class state must not bypass table party-size selection.
        if (ctx.session.session_data._is_table_reservation) {
          const tableMin = (ctx.session.session_data._seating_min_party as number) || 1;
          const tableMax = await availableTablePartySize(ctx);
          const existingSize = ctx.session.session_data.party_size as number | undefined;
          // Only skip if valid party_size already set AND within table bounds
          if (existingSize && existingSize >= tableMin && existingSize <= tableMax) return true;
          // For min=max (fixed-size table), auto-set
          if (tableMin === tableMax) {
            ctx.session.session_data.party_size = tableMin;
            return true;
          }
          // Must prompt — do not allow generic skips to force party_size=1
          return false;
        }

        // Skip if smart intent already extracted quantity
        if (ctx.session.session_data.party_size) return true;

        // Skip for drop-off services (always 1)
        const svcMeta = ctx.session.session_data._service_metadata as Record<string, unknown> | undefined;
        if (svcMeta?.is_dropoff) {
          ctx.session.session_data.party_size = 1;
          return true;
        }

        // Skip if service has "ask quantity" disabled
        if (svcMeta?.skip_quantity === true) {
          ctx.session.session_data.party_size = 1;
          return true;
        }

        // Skip if business disabled quantity selection globally
        const bizMeta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        if (bizMeta.skip_quantity === true) {
          ctx.session.session_data.party_size = 1;
          return true;
        }

        // For class bookings, check remaining capacity of the selected session
        const isClass = ctx.session.session_data._service_is_class;
        if (isClass) {
          const sessionId = ctx.session.session_data._class_session_id as string | undefined;
          if (sessionId) {
            const { data: session } = await ctx.supabase
              .from('class_sessions')
              .select('capacity')
              .eq('id', sessionId)
              .eq('service_id', ctx.session.session_data.service_id as string)
              .single();
            // SUM(party_size) to match book_slot_atomic authority
            const { data: capacityRows } = await ctx.supabase
              .from('bookings')
              .select('party_size')
              .eq('class_session_id', sessionId)
              .in('status', ['confirmed', 'pending', 'in_progress']);
            const occupied = (capacityRows || []).reduce((sum, r) => sum + (r.party_size || 1), 0);
            const remaining = (session?.capacity || 1) - occupied;
            if (remaining <= 1) {
              ctx.session.session_data.party_size = 1;
              return true;
            }
            // Store remaining for prompt/validation
            ctx.session.session_data._class_remaining_spots = remaining;
          }
          return false;
        }

        // Skip if max capacity is 1 or not set (single-person service)
        const maxCap = ctx.session.session_data._service_max_capacity as number | null | undefined;
        if (!maxCap || maxCap <= 1) {
          ctx.session.session_data.party_size = 1;
          return true;
        }

        return false;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        // Table reservation FIRST — takes priority over stale class state
        const isTableReservation = ctx.session.session_data._is_table_reservation === true;
        if (isTableReservation) {
          const maxCap = await availableTablePartySize(ctx);
          const minCap = (ctx.session.session_data._seating_min_party as number) || 1;
          if (maxCap < minCap) {
            ctx.session.session_data._seating_reselect_time = true;
            const picker = schedulingFlow.steps.find(step => step.id === 'select_time')!;
            return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'booking.time_taken') }, ...await picker.prompt(ctx)];
          }
          const candidates = new Set<number>();
          candidates.add(minCap);
          if (maxCap !== minCap) candidates.add(maxCap);
          const mid = Math.round((minCap + maxCap) / 2);
          if (mid > minCap && mid < maxCap) candidates.add(mid);
          if (candidates.size < 3 && minCap + 1 < maxCap) candidates.add(minCap + 1);
          const sorted = Array.from(candidates).sort((a, b) => a - b).slice(0, 3);
          const buttons = sorted.map(n => ({
            id: String(n),
            title: `${n} guest${n > 1 ? 's' : ''}`,
          }));
          const rangeLabel = minCap === maxCap ? `${minCap}` : `${minCap}-${maxCap}`;
          // Date and time given up front skip select_date/select_time: show the seat's photos here (#892 D3)
          return [...await seatingGalleryMessages(ctx), {
            type: 'buttons',
            body: `How many guests will be dining?\n\nType a number (${rangeLabel}).`,
            buttons,
          }];
        }

        const isClass = ctx.session.session_data._service_is_class;

        // Class booking: use "spots" terminology and respect remaining capacity
        if (isClass) {
          const remaining = (ctx.session.session_data._class_remaining_spots as number) || 1;
          const maxSpots = Math.min(remaining, 10);
          const buttons = maxSpots <= 3
            ? [
                { id: '1', title: '1 spot' },
                ...(maxSpots >= 2 ? [{ id: '2', title: '2 spots' }] : []),
              ]
            : [
                { id: '1', title: '1 spot' },
                { id: '2', title: '2 spots' },
                ...(maxSpots >= 4 ? [{ id: '4', title: '4 spots' }] : [{ id: String(maxSpots), title: `${maxSpots} spots` }]),
              ];
          return [{
            type: 'buttons',
            body: `How many spots would you like to book?\n\n${remaining} spot${remaining === 1 ? '' : 's'} available. Type a number (1-${maxSpots}).`,
            buttons,
          }];
        }

        // Normal service: use category-appropriate or neutral terminology
        const category = ctx.business?.category || 'restaurant';
        const labels = getCategoryLabels(category);
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const maxQty = (meta.max_party_size as number) || getMaxQuantity(category);
        const qtyLabel = labels.quantityLabel || 'people';
        const singularLabel = qtyLabel === 'guests' ? 'guest' : (qtyLabel === 'people' ? 'person' : '');
        const buttons = maxQty <= 3
          ? [
              { id: '1', title: `1 ${singularLabel}`.trim() },
              { id: '2', title: `2 ${qtyLabel}` },
            ]
          : [
              { id: '1', title: `1 ${singularLabel}`.trim() },
              { id: '2', title: `2 ${qtyLabel}` },
              { id: '4', title: `4 ${qtyLabel}` },
            ];
        return [{
          type: 'buttons',
          body: `How many ${qtyLabel} is this booking for?\n\nOr type a number (1-${maxQty}).`,
          buttons,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const isClass = ctx.session.session_data._service_is_class;
        const isTableReservation = ctx.session.session_data._is_table_reservation === true;
        const remaining = (ctx.session.session_data._class_remaining_spots as number) || undefined;
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;

        let maxQty: number;
        let minQty = 1;
        if (isTableReservation) {
          maxQty = await availableTablePartySize(ctx);
          minQty = (ctx.session.session_data._seating_min_party as number) || 1;
          if (maxQty < minQty) return { valid: true, data: { _seating_reselect_time: true } };
        } else if (isClass) {
          maxQty = Math.min(remaining || 10, 10);
        } else {
          maxQty = (meta.max_party_size as number) || getMaxQuantity(ctx.business?.category || 'restaurant');
        }

        let size = parseInt(input, 10);
        // Try natural language extraction if bare parseInt failed ("for 3 guests", "table for 4", "we are 5")
        if (isNaN(size) && !/^\d+$/.test(input.trim())) {
          const { extractEntitiesOnly } = await import('@/lib/bot/smart-intent');
          const entities = extractEntitiesOnly(input);
          if (entities.quantity) size = entities.quantity;
        }
        if (isNaN(size) || size < minQty || size > maxQty) {
          const unit = isTableReservation ? 'guests' : (isClass ? 'spots' : 'guests');
          return { valid: false, errorMessage: `Please enter a number between ${minQty} and ${maxQty} ${unit}.` };
        }
        ctx.intelligence.resetAbuse(ctx.from);
        return { valid: true, data: { party_size: size } };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._seating_reselect_time) {
          delete ctx.session.session_data._seating_reselect_time;
          return 'select_time';
        }
        return 'select_table_package';
      },
    },

    // ── Choose a package (tables with bottle packages, M557, Owner decision 2026-11-23) ──
    {
      id: 'select_table_package',
      async skipIf(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (d._is_table_reservation !== true) return true;
        const offer = tableOffer(d);
        if (offer.packages.length > 0) return false;
        // No packages: nothing to choose. A minimum spend paid in full is still the
        // amount to show; tables without an offer keep their values untouched.
        d._seating_package_id = null;
        if (offer.hasOffer) d.service_price = d.service_deposit = tablePayableNow(offer);
        return true;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const offer = tableOffer(d);
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        // WhatsApp lists have 10 rows: up to 9 packages (M557) plus "No package".
        const items = offer.packages.slice(0, 9).map(p => buildListItem({
          name: p.name,
          detail: [formatCurrency(p.price, cc), p.includes].filter(Boolean).join(' · '),
          postbackText: `tpkg:${p.id}`,
        }));
        items.push({
          title: 'No package',
          description: offer.minimumSpend !== null ? `Minimum spend ${formatCurrency(offer.minimumSpend, cc)}` : 'Just the table',
          postbackText: 'tpkg:none',
        });
        const payNote = tablePaysInFull(offer)
          ? 'You pay for your choice in full when you book.'
          : offer.deposit > 0
            ? `You pay a ${formatCurrency(offer.deposit, cc)} deposit now and the rest at the venue.`
            : 'You pay at the venue.';
        return [{
          type: 'list',
          title: 'Choose a package',
          body: `Choose a package for ${(d.seating_resource_name as string) || 'your table'}.\n\n${payNote}`,
          buttonLabel: 'View packages',
          items,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const d = ctx.session.session_data;
        const offer = tableOffer(d);
        const text = input.trim();
        let packageId: string | null | undefined;
        if (text === 'tpkg:none' || /^(no package|none|no)$/i.test(text)) packageId = null;
        else if (text.startsWith('tpkg:')) packageId = offer.packages.find(p => p.id === text.slice(5))?.id;
        else packageId = offer.packages.find(p => p.name.toLowerCase() === text.toLowerCase())?.id;
        if (packageId === undefined) {
          return { valid: false, errorMessage: 'Please tap one of the packages above, or "No package".' };
        }
        const amount = tablePayableNow(tableOffer({ ...d, _seating_package_id: packageId }));
        return { valid: true, data: { _seating_package_id: packageId, service_price: amount, service_deposit: amount } };
      },
      async next() { return 'collect_guest_names'; },
    },

    // ── Collect Guest Names (group bookings) ──
    {
      id: 'collect_guest_names',
      async skipIf(ctx: FlowContext) {
        const partySize = ctx.session.session_data.party_size as number;
        if (!partySize || partySize <= 1) return true;
        return false;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const partySize = ctx.session.session_data.party_size as number;
        const category = ctx.business?.category || 'restaurant';
        const labels = getCategoryLabels(category);
        return [{
          type: 'buttons',
          body: `Please enter the names of all ${partySize} ${labels.quantityLabel}, separated by commas.\n\nExample: John, Mary, Sarah`,
          buttons: [{ id: 'skip', title: getFlowCopy(ctx.copyLang, 'booking.skip_names') }],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const text = input.trim();

        // Allow skip via button or text
        if (/^skip$/i.test(text)) {
          return { valid: true, data: { guest_list: [] } };
        }

        // Parse names from multiple formats (WhatsApp users type all kinds of lists)
        let names: string[];
        if (text.includes('\n')) {
          // Newline separated
          names = text.split('\n').map(n => n.trim()).filter(Boolean);
        } else if (text.includes(',')) {
          // Comma separated: "John, Mary, Sarah"
          names = text.split(',').map(n => n.trim()).filter(Boolean);
        } else if (/\d+[.)]\s/.test(text)) {
          // Numbered list: "1. John 2. Mary" or "1) John 2) Mary"
          names = text.split(/\d+[.)]\s*/).map(n => n.trim()).filter(Boolean);
        } else if (text.toLowerCase().includes(' and ')) {
          // "John and Mary and Sarah"
          names = text.split(/\s+and\s+/i).map(n => n.trim()).filter(Boolean);
        } else if (text.includes(' - ') || text.startsWith('-')) {
          // "- John - Mary" or "John - Mary - Sarah"
          names = text.split(/\s*-\s*/).map(n => n.trim()).filter(Boolean);
        } else {
          // Single name
          names = [text];
        }

        // Remove empty entries
        names = names.filter(n => n.length > 0);

        if (names.length === 0) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.guest_names_hint') };
        }

        // Accept whatever count the user provides — don't block on mismatch
        const guestList = names.map(name => ({ name }));
        return { valid: true, data: { guest_list: guestList } };
      },
      async next(ctx: FlowContext) {
        // Special requests are asked only for table and section reservations
        // (Owner 2026-11-28). Other bookings go straight past the step, so a
        // flow-editor "Require" override on it cannot ask them either.
        if (ctx.session.session_data._is_table_reservation !== true) {
          ctx.session.session_data.special_requests = '';
          return stepAfterGuestDetails(ctx);
        }
        return 'special_requests';
      },
    },

    // ── Special Requests ──
    {
      id: 'special_requests',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const customOptions = (meta.special_request_options as Array<{ id: string; title: string }>) || [];

        if (customOptions.length > 0) {
          // Business has configured their own options — show as buttons
          return [{
            type: 'buttons',
            body: getFlowCopy(ctx.copyLang, 'booking.special_requests'),
            buttons: [
              { id: 'req_none', title: getFlowCopy(ctx.copyLang, 'booking.no_requests') },
              ...customOptions.slice(0, 2).map(o => ({ id: `req_${o.id}`, title: truncTitle(o.title) })),
            ],
          }];
        }

        // No custom options — just ask as free text
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'booking.special_requests_long'),
          buttons: [
            { id: 'req_none', title: getFlowCopy(ctx.copyLang, 'booking.no_requests') },
          ],
        }];
      },
      async skipIf(ctx: FlowContext) {
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        // Only table and section reservations are asked (Owner 2026-11-28).
        if (ctx.session.session_data._is_table_reservation !== true) {
          ctx.session.session_data.special_requests = '';
          return true;
        }
        // Skip if business explicitly disabled special requests
        if (meta.special_requests_enabled === false) {
          ctx.session.session_data.special_requests = '';
          return true;
        }
        // Skip by default — business must opt-in via require_special_requests: true
        // This reduces unnecessary steps for most bookings
        if (meta.require_special_requests !== true && meta.special_requests_enabled !== true) {
          ctx.session.session_data.special_requests = '';
          return true;
        }
        return false;
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'req_none') {
          return { valid: true, data: { special_requests: '' } };
        }

        // Check if input matches a custom option button ID
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const customOptions = (meta.special_request_options as Array<{ id: string; title: string }>) || [];
        const matched = customOptions.find(o => input === `req_${o.id}`);
        if (matched) {
          return { valid: true, data: { special_requests: matched.title } };
        }

        // Free text input
        return { valid: true, data: { special_requests: input } };
      },
      async next(ctx: FlowContext) { return stepAfterGuestDetails(ctx); },
    },

    // ── Pre-Booking Questions (business-defined, self-looping) ──
    // Only the questions that apply to this booking's type are asked (#1180).
    {
      id: 'pre_booking_questions',
      async skipIf(ctx: FlowContext) {
        const questions = applicableBookingQuestions(ctx);
        if (questions.length === 0) return true;
        // Skip if all questions already answered
        const idx = (ctx.session.session_data._pbq_index as number) || 0;
        return idx >= questions.length;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const questions = applicableBookingQuestions(ctx);
        const idx = (ctx.session.session_data._pbq_index as number) || 0;
        if (idx >= questions.length) return [];
        const q = questions[idx];
        const progress = questions.length > 1 ? ` (${idx + 1}/${questions.length})` : '';
        const body = `📋 ${q.question}${progress}`;
        // Optional questions get a Skip button; typing "skip" still works.
        // A button body is capped at 1024 characters, so a very long question
        // keeps the plain-text hint instead.
        if (!isRequiredPreBookingQuestion(q) && body.length > 1024) {
          return [{ type: 'text', text: `${body}\n\n_Type *skip* to skip this question_` }];
        }
        if (!isRequiredPreBookingQuestion(q)) {
          return [{
            type: 'buttons',
            body,
            buttons: [{ id: PBQ_SKIP_ID, title: getFlowCopy(ctx.copyLang, 'booking.skip') }],
          }];
        }
        return [{ type: 'text', text: body }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const questions = applicableBookingQuestions(ctx);
        const idx = (ctx.session.session_data._pbq_index as number) || 0;
        if (idx >= questions.length) return { valid: true, data: {} };
        const q = questions[idx];
        const answer = input.trim();
        const isSkip = answer === PBQ_SKIP_ID || answer.toLowerCase() === 'skip';
        if ((!answer || isSkip) && isRequiredPreBookingQuestion(q)) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.answer_question') };
        }
        // Store answer (a skipped question stores nothing)
        const answers = (ctx.session.session_data._pbq_answers as Record<string, string>) || {};
        if (!isSkip) {
          answers[q.id] = answer;
        }
        // _pbq_asked: at least one question was asked in this booking, even if all
        // were skipped. A reschedule then replaces the saved answers (#1180 F10c).
        return { valid: true, data: { _pbq_answers: answers, _pbq_index: idx + 1, _pbq_asked: true } };
      },
      async next(ctx: FlowContext) {
        const idx = (ctx.session.session_data._pbq_index as number) || 0;
        // More questions? Loop back to same step
        if (idx < applicableBookingQuestions(ctx).length) return 'pre_booking_questions';
        return 'intake_form';
      },
    },

    // ── Client intake form, required before the booking is confirmed (#963) ──
    // The client answers on a private link; the booking (and any payment) only
    // starts once the answers are in. Re-showing the step keeps the same link
    // (a client may still have it open); a new link is issued only on request or
    // when the old one expired.
    {
      id: 'intake_form',
      async skipIf(ctx: FlowContext) {
        return !(await beforeBookingIntakeConfig(ctx));
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const cfg = await beforeBookingIntakeConfig(ctx);
        const d = ctx.session.session_data;
        if (!cfg || !ctx.business) {
          // Nothing to ask (e.g. "back" after the form is done); the next message moves on.
          return [{ type: 'text', text: d._intake_done_key ? '✅ We already have your answers. Send any message to continue.' : '✅ All set. Send any message to continue.' }];
        }
        const existing = d._intake_key === cfg.key ? (d._intake_id as string | undefined) : undefined;
        const buttons = [
          { id: 'intake_done', title: "I've filled it" },
          { id: 'intake_new_link', title: 'Send a new link' },
        ];
        const state = existing && !d._intake_force_new ? await intakeState(ctx.supabase, ctx.business.id, existing) : 'missing';
        // Answers already in (a re-prompt before "I've filled it"): record them, never open a second intake.
        if (state === 'submitted') {
          d._intake_done_key = cfg.key;
          return [{ type: 'text', text: '✅ We already have your answers. Send any message to continue.' }];
        }
        // Pending, or unreadable right now: keep the link the client may have open.
        if (state === 'pending' || state === 'unknown') {
          return [{ type: 'buttons', body: 'Your form link is in the message above. When you have sent the form, tap "I\'ve filled it".', buttons }];
        }
        const opened = await openBeforeBookingIntake(ctx.supabase, {
          businessId: ctx.business.id, serviceId: d.service_id as string, formId: cfg.formId,
          phone: ctx.from, existingIntakeId: existing ?? null,
        });
        delete d._intake_force_new;
        if (!opened) {
          return [{ type: 'buttons', body: '⚠️ We could not create your form link just now.\n👉 Tap "Send a new link" to try again.', buttons }];
        }
        d._intake_id = opened.intakeId;
        d._intake_key = cfg.key;
        return [{
          type: 'buttons',
          body: beforeBookingMessage(ctx.business.name, opened.url),
          buttons,
          // The link is a private secret: never send it to the translation model.
          _localization: { protectedValues: [opened.url, ctx.business.name] },
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const d = ctx.session.session_data;
        // The step no longer applies (answers recorded, plan lapsed, form switched off,
        // or a read error): move on. A glitch never blocks the booking (Owner decision 2026-11-10).
        if (!(await beforeBookingIntakeConfig(ctx))) return { valid: true, data: {} };
        const answer = input.trim().toLowerCase();
        const id = d._intake_id as string | undefined;
        if (!id || !ctx.business) return { valid: false, errorMessage: '', persistSessionDataOnFailure: true };
        const state = await intakeState(ctx.supabase, ctx.business.id, id);
        if (state === 'submitted') {
          // Any reply once the answers are in moves on (also a late "Send a new link").
          return { valid: true, data: { _intake_done_key: d._intake_key } };
        }
        if (answer === 'intake_new_link' || answer === 'send a new link' || answer === 'new link') {
          d._intake_force_new = true;
          return { valid: false, errorMessage: '', persistSessionDataOnFailure: true };
        }
        if (state === 'expired' || state === 'missing') {
          d._intake_force_new = true;
          return { valid: false, errorMessage: 'That link has expired, so here is a new one.', persistSessionDataOnFailure: true };
        }
        if (state === 'unknown') {
          return { valid: false, errorMessage: 'We could not check your form just now. Please tap "I\'ve filled it" again in a moment.' };
        }
        return { valid: false, errorMessage: 'We have not received your answers yet. Please open the link, send the form, then tap "I\'ve filled it".' };
      },
      async next() { return 'select_delivery'; },
    },

    // ── Select Delivery/Pickup for drop-off services ──
    {
      id: 'select_delivery',
      async skipIf(ctx: FlowContext) {
        const svcMeta = ctx.session.session_data._service_metadata as Record<string, unknown> | undefined;
        if (!svcMeta?.is_dropoff) return true; // only for drop-off services

        // Check if business has delivery zones
        const { data: zones } = await ctx.supabase
          .from('delivery_zones')
          .select('id')
          .eq('business_id', ctx.business!.id)
          .eq('is_active', true)
          .limit(1);

        if (!zones || zones.length === 0) return true; // no zones configured
        return false;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const { data: zones } = await ctx.supabase
          .from('delivery_zones')
          .select('id, name, price, is_pickup')
          .eq('business_id', ctx.business!.id)
          .eq('is_active', true)
          .order('sort_order');

        if (!zones || zones.length === 0) return [];

        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        return [{
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'booking.delivery_title'),
          body: getFlowCopy(ctx.copyLang, 'booking.delivery_body'),
          buttonLabel: getFlowCopy(ctx.copyLang, 'booking.delivery_choose'),
          items: zones.map(z => ({
            title: truncTitle(z.name, 24),
            description: z.price > 0 ? `${formatCurrency(z.price, cc)} pickup fee` : 'Free',
            postbackText: z.id,
          })),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const { data: zone } = await ctx.supabase
          .from('delivery_zones')
          .select('id, name, price')
          .eq('id', input)
          .eq('business_id', ctx.business!.id)
          .maybeSingle();

        if (!zone) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.delivery_select_hint') };

        return {
          valid: true,
          data: {
            _delivery_zone_id: zone.id,
            _delivery_zone_name: zone.name,
            _delivery_zone_price: zone.price,
          },
        };
      },
      async next() { return 'collect_venue'; },
    },

    // ── Collect Venue (per-service toggle) ──
    {
      id: 'collect_venue',
      async skipIf(ctx: FlowContext) {
        // Only show if service has collect_venue enabled in metadata
        const serviceId = ctx.session.session_data.service_id as string | undefined;
        if (!serviceId || !ctx.business) return true;
        const { data: svc } = await ctx.supabase
          .from('services')
          .select('metadata')
          .eq('id', serviceId)
          .maybeSingle();
        const meta = (svc?.metadata || {}) as Record<string, unknown>;
        return !meta.collect_venue;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'booking.address_prompt') }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input.trim().length < 5) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.invalid_address') };
        return { valid: true, data: { venue_address: input.trim() } };
      },
      async next() { return 'select_end_date'; },
    },

    // ── Select End Date (multi-day bookings) ──
    {
      id: 'select_end_date',
      async skipIf(ctx: FlowContext) {
        const serviceId = ctx.session.session_data.service_id as string | undefined;
        if (!serviceId || !ctx.business) return true;
        const { data: svc } = await ctx.supabase
          .from('services')
          .select('metadata')
          .eq('id', serviceId)
          .maybeSingle();
        const meta = (svc?.metadata || {}) as Record<string, unknown>;
        return !meta.multi_day;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const startDate = ctx.session.session_data.date as string;
        const locale = getLocale((ctx.business?.country_code || 'NG') as CountryCode);
        const dates: Array<{ title: string; postbackText: string }> = [];
        // Show up to 7 days after start date
        for (let i = 1; i <= 7; i++) {
          const d = new Date(startDate + 'T00:00');
          d.setDate(d.getDate() + i);
          const label = d.toLocaleDateString(locale, { weekday: 'short', day: 'numeric', month: 'short' });
          dates.push({ title: label, postbackText: d.toISOString().split('T')[0] });
        }
        dates.push({ title: getFlowCopy(ctx.copyLang, 'booking.single_day_only'), postbackText: 'single_day' });
        return [{
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'booking.end_date_title'),
          body: getFlowCopy(ctx.copyLang, 'booking.end_date_body'),
          buttonLabel: getFlowCopy(ctx.copyLang, 'booking.choose_end_date'),
          items: dates,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'single_day') return { valid: true };
        if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.end_date_invalid') };
        const startDate = new Date((ctx.session.session_data.date as string) + 'T00:00');
        const endDate = new Date(input + 'T00:00');
        if (endDate <= startDate) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.end_date_before_start') };
        return { valid: true, data: { end_date: input } };
      },
      async next() { return 'book_for_other'; },
    },

    // ── Book For Other ──
    {
      id: 'book_for_other',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'booking.book_for_who'),
          buttons: [
            { id: 'for_myself', title: getFlowCopy(ctx.copyLang, 'booking.myself') },
            { id: 'for_other', title: getFlowCopy(ctx.copyLang, 'booking.someone_else') },
          ],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const answer = matchBookForAnswer(input);
        if (answer === 'myself') {
          return { valid: true, data: { book_for_other: false } };
        }
        if (answer === 'other') {
          return { valid: true, data: { book_for_other: true } };
        }
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.book_for_hint') };
      },
      async next(ctx: FlowContext) {
        return ctx.session.session_data.book_for_other ? 'collect_other_name' : 'confirmation';
      },
      async skipIf(ctx: FlowContext) {
        // Skip unless business explicitly enables book-for-other
        return !ctx.business?.metadata?.booking_allow_book_for_other;
      },
    },

    // ── Collect Other Name ──
    {
      id: 'collect_other_name',
      async prompt(): Promise<PromptMessage[]> {
        return [{ type: 'text', text: "👤 What's the guest's name?" }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (!input.trim() || input.trim().length < 2) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.invalid_name') };
        }
        return { valid: true, data: { other_name: input.trim() } };
      },
      async next() { return 'confirmation'; },
    },

    // ── Confirmation ──
    {
      id: 'confirmation',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        clearTablePromoState(ctx);
        const labels = getCategoryLabels(ctx.business?.category || 'restaurant');
        const dateLabel = new Date((d.date as string) + 'T00:00').toLocaleDateString(getLocale((ctx.business?.country_code || 'NG') as CountryCode), {
          weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
        });

        const lines = [
          `📋 *${entityTitle(labels)} Summary*`,
          '',
          `${labels.confirmationEmoji} ${ctx.business?.name || 'Business'}`,
        ];
        // Table reservations show the table the customer chose (service_name is only
        // set from the table after booking, and may hold a stale keyword-matched service).
        if (d._is_table_reservation === true && d.seating_resource_name) {
          lines.push(`🪑 ${d.seating_resource_name as string}`);
          lines.push(...tableOfferLines(tableOffer(d), (ctx.business?.country_code || 'NG') as CountryCode));
        } else if (d.service_name) lines.push(`📌 ${d.service_name as string}`);
        if (d._location_name) lines.push(`📍 Location: ${d._location_name as string}`);
        if (d.staff_name) lines.push(`👤 With: ${d.staff_name as string}`);

        const svcMeta = d._service_metadata as Record<string, unknown> | undefined;
        const isDropoff = svcMeta?.is_dropoff === true;

        if (isDropoff) {
          // Drop-off service: show turnaround, not date/time
          const turnaround = svcMeta?.turnaround_days as number | undefined;
          if (turnaround) {
            lines.push(`⏱️ Ready in ${turnaround} day${turnaround > 1 ? 's' : ''}`);
          }
        } else {
          // Regular appointment: show date and time
          const endDateStr = d.end_date as string | undefined;
          if (endDateStr) {
            const endLabel = new Date(endDateStr + 'T00:00').toLocaleDateString(getLocale((ctx.business?.country_code || 'NG') as CountryCode), { weekday: 'short', day: 'numeric', month: 'short' });
            lines.push(`📅 ${dateLabel} — ${endLabel}`);
          } else {
            lines.push(`📅 ${dateLabel}`);
          }
          const confirmBizMeta = (ctx.business?.metadata || {}) as Record<string, unknown>;
          const confirmUse12hr = confirmBizMeta.time_format !== '24hr';
          lines.push(`🕐 ${formatTime(d.time as string, confirmUse12hr)}`);
        }

        // Only show quantity if > 1 or not a drop-off
        if (!isDropoff || (d.party_size as number) > 1) {
          lines.push(`👥 ${d.party_size as number} ${labels.quantityLabel}`);
        }

        // Show guest list if provided
        const guestList = d.guest_list as Array<{ name: string }> | undefined;
        if (guestList && guestList.length > 0) {
          lines.push('👥 Guests:');
          for (const g of guestList) {
            lines.push(`  • ${g.name}`);
          }
        }

        // Show delivery/pickup option
        const deliveryName = d._delivery_zone_name as string | undefined;
        const deliveryPrice = (d._delivery_zone_price as number) || 0;
        if (deliveryName) {
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          lines.push(`🚚 ${deliveryName}${deliveryPrice > 0 ? ` (${formatCurrency(deliveryPrice, cc)})` : ' (Free)'}`);
        }

        // Show price in confirmation
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        let servicePrice = (d.service_price as number || 0) + deliveryPrice;
        let deposit = d.service_deposit as number || 0;
        if (!d._is_table_reservation) {
          try {
            const quote = await quoteBookingTax(ctx.supabase, {
              businessId: ctx.business!.id,
              serviceId: d._is_appointment ? null : (d.service_id as string) || null,
              appointmentId: d._is_appointment ? (d.service_id as string) || null : null,
              partySize: Number(d.party_size ?? 1), addons: (d._selected_addons as unknown[]) ?? [],
              promoCodeId: (d._promo_id as string) || null,
              expectedTerms: schedulingExpectedTerms604(d, ctx.business?.country_code || 'NG'), botClaim: true,
              packageRedemption: !!d._package_enrollment_id,
            });
            d._tax_snapshot = quote.tax_snapshot; d._tax_booking_total = quote.total; d._tax_booking_deposit = quote.deposit;
            servicePrice = quote.total; deposit = quote.deposit;
            if (quote.tax_snapshot) lines.push(`Before tax: ${formatCurrency(quote.tax_snapshot.netAmount / 100, cc)}`, `Tax: ${formatCurrency(quote.tax_snapshot.taxAmount / 100, cc)}`);
          } catch (error) {
            logger.warn('[SCHEDULING] Authoritative tax preview unavailable', safeLogErrorContext(error));
            return [{ type: 'text', text: 'Your booking details changed or could not be checked. Please review the service again before confirming.' }];
          }
        }
        if (servicePrice > 0) {
          if (deposit > 0 && deposit < servicePrice) {
            lines.push(`💰 Total: ${formatCurrency(servicePrice, cc)} (Deposit: ${formatCurrency(deposit, cc)})`);
          } else {
            lines.push(`💰 ${formatCurrency(servicePrice, cc)}`);
          }
        }
        // Show add-ons
        const selectedAddons = d._selected_addons as Array<{ name: string; price: number }> | undefined;
        if (selectedAddons && selectedAddons.length > 0) {
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          lines.push(`➕ Add-ons: ${selectedAddons.map(a => `${a.name} (${formatCurrency(a.price, cc)})`).join(', ')}`);
        }
        if (!d._is_table_reservation && d._promo_discount && d._promo_code) {
          const cc2 = (ctx.business?.country_code || 'NG') as CountryCode;
          lines.push(`🎟️ Promo (${d._promo_code}): -${formatCurrency(d._promo_discount as number, cc2)}`);
        }
        if (d.venue_address) lines.push(`📍 ${d.venue_address as string}`);
        if (d.special_requests) lines.push(`📝 ${d.special_requests as string}`);
        if (d.book_for_other && d.other_name) lines.push(`👤 For: ${d.other_name as string}`);

        // Inline T&C when terms are required for paid bookings (#554 R2)
        const confirmMeta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const payableAmount = servicePrice > 0 ? servicePrice : deposit;
        const requireTerms = payableAmount > 0 && confirmMeta.require_terms_before_payment !== false;
        if (requireTerms) {
          const termsUrl = getBusinessTermsUrl(ctx.business);
          lines.push('', `📎 Terms: ${termsUrl}`);
        }

        // Combine summary + buttons in one message to prevent WhatsApp reordering
        return [
          {
            type: 'buttons',
            body: lines.join('\n') + '\n\n' + getFlowCopy(ctx.copyLang, 'booking.confirm_question'),
            buttons: [
              { id: 'confirm', title: requireTerms ? getFlowCopy(ctx.copyLang, 'payment.accept_confirm') : getFlowCopy(ctx.copyLang, 'booking.confirm_btn') },
              { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
            ],
          },
        ];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const response = input.toLowerCase();
        if ((response === 'cancel' || response === 'go_back') || response === 'no') {
          // #1791: back on the summary after the booking was created (Back from payment): cancel that pending booking
          // with the payment step's guarded cancel before next() clears its reference; a booking payment confirmed is kept.
          if (ctx.session.session_data.booking_id) {
            const createBooking = schedulingFlow.steps.find(s => s.id === 'create_booking')!;
            return createBooking.validate('cancel_booking', ctx);
          }
          return { valid: true, data: { _action: 'cancel' } };
        }
        if (response === 'confirm' || response === 'yes') {
          // Accept terms only when this confirmation actually presented them.
          const data = ctx.session.session_data;
          const servicePrice = (data.service_price as number || 0) + (data._delivery_zone_price as number || 0);
          const deposit = data.service_deposit as number || 0;
          const payableAmount = servicePrice > 0 ? servicePrice : deposit;
          const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
          const requireTerms = payableAmount > 0 && meta.require_terms_before_payment !== false;
          return { valid: true, data: { _action: 'confirm',
            ...(!data._is_table_reservation ? { _604_confirmation: {
              service_id: data.service_id ?? null, date: data.date,
              time: String(data.time ?? '').length === 5 ? String(data.time) + ':00' : data.time,
              party_size: Number(data.party_size ?? 1),
              terms: schedulingExpectedTerms604(data, ctx.business?.country_code || 'NG'),
            } } : {}),
            ...(requireTerms ? { _terms_accepted: true } : {}) } };
        }
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.confirm_hint') };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        const backFromTakenTime = d._slot_taken_return === true;
        delete d._slot_taken_return;
        // Back to the menu with a fresh session, as the menu button does (repeatSessionData): no cancel flag, or a
        // later class or date pick would end the flow, and no old booking or payment to reuse (#1791)
        if (d._action === 'cancel') { const keep = repeatSessionData(d); for (const key of Object.keys(d)) if (!(key in keep)) delete d[key]; return 'select_capability'; }
        // Cancel after payment already confirmed the booking: payment confirmation owns the reply (as create_booking)
        if (d._action === 'already_confirmed') return null;
        // New time after the last was taken (#919): name, referral and email were already given
        if (backFromTakenTime) return 'create_booking';
        return 'collect_name';
      },
    },

    // ── Collect Name ──
    {
      id: 'collect_name',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'booking.collect_name') }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const parts = input.trim().split(/\s+/);
        if (!parts[0] || parts[0].length < 2) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.invalid_name') };
        }
        return {
          valid: true,
          data: { first_name: parts[0], last_name: parts.slice(1).join(' ') || '' },
        };
      },
      async next() { return 'ask_referral_code'; },
      async skipIf(ctx: FlowContext) {
        // Skip if user already exists
        if (ctx.session.user_id) {
          const user = await findUserByPhone(ctx.supabase, ctx.from);
          if (user?.first_name) {
            ctx.session.session_data.first_name = user.first_name;
            ctx.session.session_data.last_name = user.last_name;
            return true;
          }
        }
        return false;
      },
    },

    // ── Ask Referral Code (skipIf checks referral capability below) ──
    {
      id: 'ask_referral_code',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'booking.referral_ask'),
          buttons: [
            { id: 'enter_code', title: getFlowCopy(ctx.copyLang, 'booking.enter_code') },
            { id: 'skip', title: getFlowCopy(ctx.copyLang, 'booking.skip') },
          ],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'enter_code') return { valid: true, data: { _referral_action: 'enter' } };
        if (input === 'skip' || input.toLowerCase() === 'skip') return { valid: true, data: { _referral_action: 'skip' } };
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.tap_option') };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._referral_action === 'enter') return 'enter_referral_code';
        return 'collect_email';
      },
      async skipIf(ctx: FlowContext) {
        if (!ctx.business) return true;
        // Skip if service/appointment is free
        const price = ctx.session.session_data.service_price as number || 0;
        if (price <= 0) return true;
        // Skip if business doesn't have referral capability
        const caps = await getEnabledCapabilities(ctx.supabase, ctx.business.id, ctx.business.category);
        if (!caps.includes('referral')) return true;
        // Skip if user already has a converted referral for this business
        const phone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
        const { data: existing } = await ctx.supabase
          .from('referrals')
          .select('id')
          .eq('business_id', ctx.business.id)
          .eq('referee_phone', phone)
          .eq('status', 'converted')
          .limit(1)
          .maybeSingle();
        if (existing) return true;
        return false;
      },
    },

    // ── Enter Referral Code ──
    {
      id: 'enter_referral_code',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'booking.referral_enter') }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const code = input.trim();
        if (code.toLowerCase() === 'skip') {
          return { valid: true };
        }
        if (!ctx.business) return { valid: true };

        const { data: referral } = await ctx.supabase
          .from('referrals')
          .select('id, referrer_phone')
          .eq('business_id', ctx.business.id)
          .eq('referral_code', code)
          .eq('status', 'pending')
          .maybeSingle();

        if (!referral) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.referral_invalid') };
        }

        // Prevent self-referral
        const normalizedFrom = ctx.from.startsWith('+') ? ctx.from : '+' + ctx.from;
        if (referral.referrer_phone === normalizedFrom || referral.referrer_phone === ctx.from) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.referral_self') };
        }

        return {
          valid: true,
          data: { referral_id: referral.id, referrer_phone: referral.referrer_phone },
        };
      },
      async next() { return 'collect_email'; },
    },

    // ── Collect Email ──
    {
      id: 'collect_email',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'booking.collect_email'),
          buttons: [{ id: 'skip_email', title: getFlowCopy(ctx.copyLang, 'booking.skip') }],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const email = input.trim().toLowerCase();
        if (email === 'skip' || email === 'skip_email') {
          // Drop an email carried from another business's session (reuse refused it).
          return { valid: true, data: { email: null, customer_email: null } };
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || isReservedEmailDomain(email)) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.invalid_email') };
        }
        const businessId = ctx.business?.id || ctx.session.business_id;
        if (businessId && (!ctx.business?.id || !ctx.session.business_id || ctx.business.id === ctx.session.business_id)) {
          const d = ctx.session.session_data;
          await persistStoreCustomerEmail(ctx.supabase, businessId, ctx.from, email,
            `${d.first_name || ''} ${d.last_name || ''}`.trim() || null);
        }
        return { valid: true, data: { email } };
      },
      async next() { return 'create_booking'; },
      async skipIf(ctx: FlowContext) {
        return reuseStoreCustomerEmail(ctx);
      },
    },

    // ── Create Booking (processing step) ──
    {
      id: 'create_booking',
      nextAfterPrompt(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (d._tax_reconfirm) { delete d._tax_reconfirm; return 'confirmation'; }
        // The time was just taken: the time (or date) list was sent, wait for a new pick (#919)
        if (d._slot_taken_return) return d.date ? 'select_time' : 'select_date';
        // Saved-card offer presented (separate step handles the button taps)
        if (d._saved_method_id && !d._skip_saved_card && !d.payment_reference && !d.bank_transfer_reference) {
          return 'saved_card_prompt';
        }
        // Hosted or bank payment initialized
        if (d.payment_reference || d.bank_transfer_reference) {
          return 'payment';
        }
        return undefined;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        clearTablePromoState(ctx);
        // A new time after a taken one must be picked and confirmed first (#919).
        // confirmation.next clears the flag; reaching here with it set (e.g. "back") never claims.
        if (d._slot_taken_return) return await reshowPickerAfterTakenTime(ctx);

        // ── Reschedule existing booking via atomic RPC ──
        if (d._reschedule_booking_id) {
          const rescheduleId = d._reschedule_booking_id as string;

          const { data: rescheduleResult, error: rescheduleRpcError } = await ctx.supabase
            .rpc('reschedule_booking_atomic', {
              p_booking_id: rescheduleId,
              p_business_id: ctx.business!.id,
              p_new_date: d.date as string,
              p_new_time: d.time as string,
              p_new_party_size: (d.party_size as number) || null,
            });

          if (rescheduleRpcError || !rescheduleResult?.rescheduled) {
            const reason = rescheduleResult?.reason || 'unknown';
            if (reason === 'slot_full' || reason === 'buffer_conflict') {
              return [{ type: 'text', text: await ctx.t('Sorry, that time slot is no longer available. Send *Hi* to pick a different time.') }];
            }
            logger.withContext({ op: 'scheduling.reschedule-rpc', reason }).error('[SCHEDULING] Atomic reschedule failed');
            return [{ type: 'text', text: '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.' }];
          }

          // #963: a pending after-booking form link now lasts until the new start.
          await syncIntakeExpiry(ctx.supabase, ctx.business!.id, rescheduleId);

          // #1180 F10c: questions asked during this reschedule replace the saved
          // answers as a whole set (a skipped question ends up with no answer).
          // Nothing asked → the old answers stay. Written only after the new time
          // is saved; a failed write keeps the new time and the old answers (F10g).
          if (d._pbq_asked === true) {
            const asked = applicableBookingQuestions(ctx);
            const given = (d._pbq_answers as Record<string, string> | undefined) || {};
            const replacement: Record<string, string> = {};
            for (const q of asked) {
              if (typeof given[q.id] === 'string' && given[q.id].trim()) replacement[q.id] = given[q.id];
            }
            try {
              await mergeBookingMetadata(ctx.supabase, rescheduleId, { custom_answers: replacement });
            } catch (err) {
              logger.withContext({ op: 'scheduling.reschedule-answers', ...safeLogErrorContext(err) }).error('[SCHEDULING] Saving rescheduled booking answers failed');
            }
          }

          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          const dateLabel = new Date((d.date as string) + 'T00:00').toLocaleDateString(getLocale(cc), {
            weekday: 'long', day: 'numeric', month: 'long',
          });

          const labels = getCategoryLabels(ctx.business?.category || 'restaurant');
          const partyCount = (d.party_size as number) || 1;
          return [{
            type: 'text',
            text: `✅ *Booking Rescheduled!*\n\n📅 ${dateLabel} at ${d.time as string}\n👥 ${partyCount} ${labels.quantityLabel}\n\nSee you then!`,
          }];
        }

        // Ensure user exists
        let userId = ctx.session.user_id;
        if (!userId) {
          userId = await createWhatsAppUser(
            ctx.supabase,
            ctx.from,
            (d.first_name as string) || '',
            (d.last_name as string) || '',
            (d.email as string) || undefined,
          );
          if (userId) {
            ctx.session.user_id = userId;
            await ctx.supabase
              .from('bot_sessions')
              .update({ user_id: userId })
              .eq('id', ctx.session.id);
          }
        }

        if (!userId) {
          return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.account_create_failed') }];
        }

        // Get payment amount
        const serviceDeposit = (d.service_deposit as number) || 0;
        const servicePrice = (d.service_price as number) || 0;
        let servicePriceIsVariable = d._service_price_is_variable === true;
        let serviceIsClass = false;
        const partySize = (d.party_size as number) || 1;

        // Apply promo discount to the service price before calculating deposit
        const promoDiscount = d._is_table_reservation ? 0 : ((d._promo_discount as number) || 0);
        const finalServicePrice = Math.max(0, servicePrice - promoDiscount);

        // ── Package session check: cover base service price if eligible ──
        // Packages only apply to service bookings, NOT appointment bookings
        // (service_packages.service_ids references the services table; appointments are a separate table)
        let packageEnrollmentId: string | null = null;
        const isAppointmentBooking = d._is_appointment === true;
        if (!isAppointmentBooking && finalServicePrice > 0 && ctx.business?.id) {
          try {
            const customerPhone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
            const phoneN = ctx.from.startsWith('+') ? ctx.from.slice(1) : ctx.from;
            const serviceId = (d.service_id as string) || null;

            const { data: enrollments } = await ctx.supabase
              .from('package_enrollments')
              .select('id, package_id, sessions_total, sessions_used, expires_at, is_active, service_packages!inner(id, service_ids, is_active)')
              .eq('business_id', ctx.business.id)
              .eq('is_active', true)
              .or(`customer_phone.eq.${sanitizeFilterValue(customerPhone)},customer_phone.eq.${sanitizeFilterValue(phoneN)}`)
              .order('purchased_at', { ascending: true });

            if (enrollments && enrollments.length > 0) {
              for (const enrollment of enrollments) {
                if (enrollment.sessions_used >= enrollment.sessions_total) continue;
                if (enrollment.expires_at && new Date(enrollment.expires_at) < new Date()) continue;
                const pkg = enrollment.service_packages as unknown as { id: string; service_ids: string[] | null; is_active: boolean };
                if (!pkg?.is_active) continue;
                if (serviceId && pkg.service_ids && pkg.service_ids.length > 0 && !pkg.service_ids.includes(serviceId)) continue;
                packageEnrollmentId = enrollment.id;
                break;
              }
            }
          } catch {
            // Package lookup failed — proceed with normal payment (non-fatal)
          }
        }

        // #1792 (S7a): "is this a class" and "price varies" come from the booked service's own row — the same source
        // the server quote reads — whatever path filled in the service (picker, keyword, rebook). Only a service
        // booking reads it: appointments (service_id holds the appointment id), table reservations, package bookings
        // and bookings with no service run exactly as before on the session values.
        if (d.service_id && !isAppointmentBooking && !d._is_table_reservation && !packageEnrollmentId && ctx.business?.id) {
          const { data: serviceRow, error: serviceRowErr } = await ctx.supabase
            .from('services')
            .select('is_class, price_is_variable')
            .eq('id', d.service_id as string)
            .eq('business_id', ctx.business.id)
            .maybeSingle();
          if (serviceRowErr || !serviceRow) {
            logger.withContext({ op: 'scheduling.service-terms', businessId: ctx.business.id, serviceId: d.service_id as string, ...(serviceRowErr ? safeLogErrorContext(serviceRowErr) : {}) })
              .error('[SCHEDULING] Could not read the booked service before payment');
            return [{ type: 'text', text: await ctx.t('Your booking terms could not be verified. Please contact the business before retrying payment.') }];
          }
          serviceIsClass = serviceRow.is_class === true;
          servicePriceIsVariable = serviceRow.price_is_variable === true;
        }

        // For restaurants: check business deposit_per_guest
        let depositPerGuest = 0;
        if (ctx.business) {
          const { data: biz, error: bizDepositErr } = await ctx.supabase
            .from('businesses')
            .select('deposit_per_guest')
            .eq('id', ctx.business.id)
            .single();
          if (bizDepositErr) {
            logger.withContext({ op: 'scheduling.deposit-per-guest', ...safeLogErrorContext(bizDepositErr) }).error('[SCHEDULING] Failed to fetch deposit_per_guest');
          }
          depositPerGuest = biz?.deposit_per_guest || 0;
        }

        // Determine prepay mode: 'full' = charge full price, 'deposit_only' = only explicit deposits, 'free' = no upfront charge, 'auto' = category-based
        const bizMeta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const prepayMode = (bizMeta.prepay_mode as string) || 'auto';

        // Category-based fallback for auto mode
        const prepayCategories = new Set([
          'barber', 'spa', 'salon', 'tattoo', 'gym', 'clinic', 'dental',
          'veterinary', 'consultant', 'tutor', 'photographer', 'car_wash',
          'laundry', 'coworking',
        ]);
        const isPrepay = prepayMode === 'full' || (prepayMode === 'auto' && prepayCategories.has(ctx.business?.category || ''));

        let totalDeposit: number;

        if (d._is_table_reservation) {
          // ── Table reservation: FLAT deposit per reservation (Owner decision 2026-10-27) ──
          // Not multiplied by party_size. The resource deposit IS the total payable.
          // M557: with a minimum spend or packages, the amount to pay now (package price
          // or minimum spend in full); book_table_atomic re-checks it against the table.
          const offer = tableOffer(d);
          const flatDeposit = offer.hasOffer ? tablePayableNow(offer) : ((d._seating_deposit as number) ?? serviceDeposit ?? 0);
          if (prepayMode === 'free' && flatDeposit > 0) {
            // Commercial-policy conflict: business set free prepay but resource has deposit.
            // Fail closed — do not create a booking with inconsistent payment state.
            return [{ type: 'text', text: await ctx.t('This table requires a deposit but the business has free-prepay enabled. Please contact the business directly.') }];
          }
          totalDeposit = flatDeposit;
        } else if (packageEnrollmentId) {
          // Package covers this booking — no upfront charge (matches canonical non-package free behavior)
          totalDeposit = 0;
        } else if (prepayMode === 'free') {
          totalDeposit = 0;
        } else if (serviceDeposit > 0) {
          // Explicit deposit set on the service. #376: stale fixed-price
          // configuration must never initialize a payment above transaction total.
          // #1792: a class deposit is per spot (Owner Q2), capped at the total for a fixed price, uncapped when the
          // price varies — the same rule as private.scheduling_604_quote. Other services: one deposit per booking.
          const requestedDeposit = serviceIsClass ? serviceDeposit * partySize : serviceDeposit;
          const depositAuthority = resolveRuntimeDeposit({
            requestedDeposit,
            transactionTotal: finalServicePrice * partySize,
            priceIsVariable: servicePriceIsVariable,
          });
          totalDeposit = depositAuthority.amount;
          if (depositAuthority.corrected) {
            logger.warn('[SCHEDULING] Corrected invalid service deposit before payment initialization', {
              businessId: ctx.business?.id,
              serviceId: d.service_id,
              requestedDeposit,
              transactionTotal: finalServicePrice * partySize,
              correctedDeposit: totalDeposit,
              reason: depositAuthority.reason,
            });
          }
        } else if (depositPerGuest > 0) {
          // Per-guest deposit (restaurants) is a separate business-level authority.
          totalDeposit = depositPerGuest * partySize;
        } else if (isPrepay && finalServicePrice > 0) {
          // Service-based businesses: charge full service price (after promo discount)
          totalDeposit = finalServicePrice * partySize;
        } else {
          totalDeposit = 0;
        }

        // Booking total is transaction authority, not merely the upfront deposit.
        // Table reservations: total = flat deposit (not multiplied by partySize).
        // Variable-price: total must be at least the known upfront amount.
        const addonTotal604 = ((d._selected_addons as Array<{ price: number }> | undefined) ?? [])
          .reduce((sum, addon) => sum + Number(addon.price), 0);
        const baseTransactionTotal = d._is_table_reservation ? totalDeposit : finalServicePrice * partySize + addonTotal604;
        if (!d._is_table_reservation && !packageEnrollmentId && prepayMode !== 'free'
            && serviceDeposit === 0 && depositPerGuest === 0 && isPrepay) {
          totalDeposit = baseTransactionTotal;
        }
        let bookingTotalAmount = d._is_table_reservation
          ? totalDeposit
          : (servicePriceIsVariable
            ? Math.max(baseTransactionTotal, totalDeposit)
            : (servicePrice > 0 || serviceDeposit > 0 ? baseTransactionTotal : totalDeposit));

        if (!d._is_table_reservation && !packageEnrollmentId && d._tax_snapshot) {
          bookingTotalAmount = Number(d._tax_booking_total); totalDeposit = Number(d._tax_booking_deposit);
        }
        // ── T&C cancel check (before gate) ──
        if (d._terms_cancelled) {
          return [{ type: 'text', text: '👍 No problem! Your booking has been cancelled. Send *Hi* to start over.' }];
        }

        // ── T&C gate (before creating record) ──
        if (!d._terms_accepted && totalDeposit > 0 && ctx.business?.metadata?.require_terms_before_payment !== false) {
          d._pending_deposit = totalDeposit;
          await ctx.supabase.from('bot_sessions')
            .update({ session_data: d })
            .eq('id', ctx.session.id);
          { const meta = (ctx.business?.metadata || {}) as Record<string, unknown>; return getTermsPrompt(ctx.business?.name || 'Business', meta.terms_text as string | undefined, ctx.business?.slug, meta.terms_url as string | undefined); }
        }

        // ── Tier limit check for bookings ──
        if (ctx.business && !(d.booking_id && d.reference_code)) {
          const tierResult = await checkTierLimit(
            ctx.supabase,
            ctx.business.id,
            'bookings',
            ctx.business.subscription_tier,
          );
          if (!tierResult.allowed) {
            return [{ type: 'text', text: await ctx.t('⚠️ This account has reached its monthly limit.\n💬 Please contact the business owner.') }];
          }
          if (tierResult.softBlock) {
            createNotification(ctx.supabase, {
              businessId: ctx.business.id,
              type: 'tier_limit_warning',
              channel: 'in_app',
              subject: 'Booking limit approaching',
              body: `You've used ${tierResult.current}/${tierResult.limit} bookings this month. Upgrade for more.`,
            }).catch(err => logger.withContext({ op: 'scheduling.tier-limit-notify', ...safeLogErrorContext(err) }).error('[SCHEDULING] Failed to create tier limit notification'));
          }
        }

        const insertPayload: Record<string, unknown> = {
          business_id: ctx.business!.id,
          user_id: userId,
          service_id: (d.service_id as string) || null,
          staff_id: (d.staff_id as string) || null,
          staff_name: (d.staff_name as string) || null,
          date: d.date as string,
          time: d.time as string,
          party_size: partySize,
          flow_type: 'scheduling',
          channel: 'whatsapp',
          deposit_amount: totalDeposit,
          deposit_status: totalDeposit > 0 ? 'pending' : 'none',
          status: totalDeposit > 0 ? 'pending' : (d._auto_approve !== false ? 'confirmed' : 'pending'),
          special_requests: (d.special_requests as string) || null,
          venue_address: (d.venue_address as string) || null,
          end_date: (d.end_date as string) || null,
          addons_snapshot: d._selected_addons || null,
          promo_code_id: d._is_table_reservation ? null : ((d._promo_id as string) || null),
          guest_name: d.book_for_other ? (d.other_name as string) : `${d.first_name || ''} ${d.last_name || ''}`.trim(),
          guest_phone: ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`,
          guest_email: (d.email as string) || null,
          total_amount: bookingTotalAmount,
          quantity: partySize,
          location_id: (d.location_id as string) || null,
        };

        // If booking already exists (e.g. retry_payment), skip the RPC and reuse existing booking
        const isNewBooking = !(d.booking_id && d.reference_code);
        let booking: { id: string; reference_code: string } = undefined!;
        if (!isNewBooking) {
          // Reuse existing booking — just proceed to payment initiation (MANAGE_EXISTING)
          booking = { id: d.booking_id as string, reference_code: d.reference_code as string };
        } else {
          // CAP-001 Point C: Verify CURRENT capability before CREATE_NEW booking
          const { requireCurrentCapability } = await import('./shared/capability-guard');
          const activeCap = (d.active_capability as string) || (d._is_table_reservation ? 'table_reservation' : (d._is_appointment ? 'appointment' : 'scheduling'));
          const capGuard = await requireCurrentCapability(ctx.supabase, {
            session: { id: ctx.session.id, version: ctx.session.version, session_data: ctx.session.session_data },
            businessId: ctx.business!.id,
            capability: activeCap as import('@/lib/capabilities/types').CapabilityId,
            action: 'create_new',
          });
          if (!capGuard.allowed) { if (capGuard.recoveryStatus === 'stale') return [];
            return [{ type: 'text' as const, text: await ctx.t(capGuard.customerMessage) }];
          }

          const svcMetaBooking = d._service_metadata as Record<string, unknown> | undefined;
          const maxCapacity = svcMetaBooking?.is_dropoff ? 9999 : ((d._service_max_capacity as number) || 1);
          const isAppointment = d._is_appointment === true;
          const guestName = d.book_for_other ? (d.other_name as string) : `${d.first_name || ''} ${d.last_name || ''}`.trim();
          const guestPhone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;

          if (d._is_table_reservation) {
            // ── Table reservation: use dedicated book_table_atomic RPC ──
            const tableTerms = tableOffer(d);
            const { data: tableResult, error: tableError } = await ctx.supabase
              .rpc('book_table_atomic' as string, {
                p_bot_session_id: ctx.session.id,
                p_business_id: ctx.business!.id,
                p_user_id: userId,
                p_seating_resource_id: (d.seating_resource_id as string),
                p_date: d.date as string,
                p_time: d.time as string,
                p_party_size: partySize,
                p_duration_minutes: (d._seating_duration as number) || 90,
                p_guest_name: guestName,
                p_guest_phone: guestPhone,
                p_guest_email: (d.email as string) || null,
                p_special_requests: (d.special_requests as string) || null,
                p_deposit_amount: totalDeposit,
                p_deposit_status: totalDeposit > 0 ? 'pending' : 'none',
                p_status: totalDeposit > 0 ? 'pending' : 'confirmed',
                p_total_amount: bookingTotalAmount,
                // Always pass expected values so RPC validates against current DB state.
                // Includes zero — a stale-zero→positive change must be caught.
                p_expected_deposit: (d._seating_deposit as number) ?? 0,
                p_expected_duration: (d._seating_duration as number) ?? null,
                // M557: the offer the customer was shown, checked against the table.
                p_package_id: tableTerms.selectedPackage?.id ?? null,
                p_expected_payable: totalDeposit,
                p_expected_minimum_spend: tableTerms.minimumSpend,
                p_expected_package_price: tableTerms.selectedPackage?.price ?? null,
              })
              .single() as { data: { booking_id: string; reference_code: string; slot_available: boolean } | null; error: unknown };

            if (tableError || !tableResult) {
              const pgError = tableError as { code?: string; message?: string } | null;
              if (pgError?.message?.includes('unsupported_tax_purchase')) return [{ type: 'text', text: 'This purchase needs an itemized invoice from the business so tax can be shown correctly. Please contact the business to continue.' }];
              if (pgError?.message?.includes('party_too_small') || pgError?.message?.includes('party_too_large')) {
                return [{ type: 'text', text: await ctx.t(`Sorry, that table doesn't accommodate a party of ${partySize}. Send *Hi* to start over.`) }];
              }
              if (pgError?.message?.includes('deposit_changed') || pgError?.message?.includes('duration_changed') || pgError?.message?.includes('package_unavailable')) {
                return [{ type: 'text', text: await ctx.t('The reservation terms have been updated. Send *Hi* to start over with the current pricing.') }];
              }
              if (pgError?.message?.includes('day_unavailable') || pgError?.message?.includes('before_opening') || pgError?.message?.includes('after_closing') || pgError?.message?.includes('past_midnight')) {
                // Outside the opening hours (e.g. they changed after the time list was sent):
                // show the open times again instead of ending the chat.
                const backToTimes = await backToTimeList(ctx, await ctx.t('That time is no longer available for this table. Please choose another time.'));
                if (backToTimes) return backToTimes;
                return [{ type: 'text', text: await ctx.t('That time is no longer available for this table. Send *Hi* to pick a different time.') }];
              }
              logger.withContext({ op: 'scheduling.create-table-reservation', ...safeLogErrorContext(tableError) }).error('[SCHEDULING] Failed to create table reservation');
              return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];
            }

            if (!tableResult.slot_available) {
              const backToTimes = await backToTimeList(ctx);
              if (backToTimes) return backToTimes;
              return [{ type: 'text', text: await ctx.t('Sorry, that table is already reserved for this time. Send *Hi* to pick a different time or table.') }];
            }

            booking = { id: tableResult.booking_id, reference_code: tableResult.reference_code };
            d.booking_id = tableResult.booking_id;
            d.reference_code = tableResult.reference_code;
            d.service_name = d.seating_resource_name; // For confirmation message
          } else if (packageEnrollmentId) {
            // ── Atomic package booking: booking + claim in ONE PostgreSQL transaction ──
            // "Any available" on a service that requires staff: one try per staff member (anyStaffCandidates)
            const pkgStaff = await anyStaffCandidates(ctx);
            // The terms the customer confirmed: for "Any available" always no staff member, so they
            // match the confirmation claim (_604_confirmation) and, on a retry, the request already
            // stored with the booking, while p_staff_id names the staff member being tried.
            const pkgTerms = schedulingExpectedTerms604(pkgStaff ? { ...d, staff_id: null } : d, ctx.business?.country_code || 'NG');
            const { data: pkgResult, error: pkgError } = await claimAnyStaff(ctx, pkgStaff, async () => await ctx.supabase
              .rpc('book_with_package_authoritative_604' as string, {
                p_business_id: ctx.business!.id,
                p_user_id: userId,
                p_service_id: isAppointment ? null : ((d.service_id as string) || null),
                p_staff_id: (d.staff_id as string) || null,
                p_date: d.date as string,
                p_time: d.time as string,
                p_party_size: partySize,
                p_max_capacity: maxCapacity,
                p_flow_type: 'scheduling',
                p_deposit_amount: totalDeposit,
                p_deposit_status: totalDeposit > 0 ? 'pending' : 'none',
                p_status: totalDeposit > 0 ? 'pending' : (d._auto_approve !== false ? 'confirmed' : 'pending'),
                p_guest_name: guestName,
                p_guest_phone: guestPhone,
                p_guest_email: (d.email as string) || null,
                p_special_requests: (d.special_requests as string) || null,
                p_venue_address: (d.venue_address as string) || null,
                p_end_date: (d.end_date as string) || null,
                p_addons_snapshot: d._selected_addons || null,
                p_promo_code_id: (d._promo_id as string) || null,
                p_total_amount: bookingTotalAmount,
                p_staff_name: (d.staff_name as string) || null,
                p_location_id: (d.location_id as string) || null,
                p_appointment_id: isAppointment ? ((d.service_id as string) || null) : null,
                p_buffer_minutes: (d._service_buffer_minutes as number) || 0,
                p_duration: (d.service_duration as number) || 30,
                p_bot_session_id: ctx.session.id,
                p_class_session_id: (d._class_session_id as string) || null,
                p_enrollment_id: packageEnrollmentId,
                p_expected_terms: pkgTerms,
              }), r => !r.error && r.data?.success !== true && r.data?.reason === 'slot_full',
              r => !r.error && r.data?.success === true);

            if (pkgError || !pkgResult?.success) {
              const reason = pkgResult?.reason || 'unknown';
              if (reason === 'slot_full') {
                const backToTimes = await backToTimeList(ctx);
                if (backToTimes) return backToTimes;
                return [{ type: 'text', text: await ctx.t('Sorry, that slot was just taken. Send *Hi* to pick a different time.') }];
              }
              logger.error('[SCHEDULING] Package booking failed', { op: 'package-booking', reason });
              return [{ type: 'text', text: await ctx.t('Sorry, your package session could not be reserved. Please try again or contact the business.') }];
            }

            booking = { id: pkgResult.booking_id, reference_code: pkgResult.reference_code };
            d._package_enrollment_id = packageEnrollmentId;
            d._package_covered = true;
          } else {
            // ── Standard non-package booking ──
            // "Any available" on a service that requires staff: one try per staff member (anyStaffCandidates)
            const slotStaff = await anyStaffCandidates(ctx);
            // The terms the customer confirmed: for "Any available" always no staff member, so they
            // match the confirmation claim (_604_confirmation) and, on a retry, the request already
            // stored with the booking, while p_staff_id names the staff member being tried.
            const slotTerms = schedulingExpectedTerms604(slotStaff ? { ...d, staff_id: null } : d, ctx.business?.country_code || 'NG');
            const { data: slotResult, error: slotError } = await claimAnyStaff(ctx, slotStaff, async () => (await ctx.supabase
              .rpc('book_slot_authoritative_604' as string, {
                p_business_id: ctx.business!.id,
                p_user_id: userId,
                p_service_id: isAppointment ? null : ((d.service_id as string) || null),
                p_staff_id: (d.staff_id as string) || null,
                p_date: d.date as string,
                p_time: d.time as string,
                p_party_size: partySize,
                p_max_capacity: maxCapacity,
                p_flow_type: 'scheduling',
                p_deposit_amount: totalDeposit,
                p_deposit_status: totalDeposit > 0 ? 'pending' : 'none',
                p_status: totalDeposit > 0 ? 'pending' : (d._auto_approve !== false ? 'confirmed' : 'pending'),
                p_guest_name: guestName,
                p_guest_phone: guestPhone,
                p_guest_email: (d.email as string) || null,
                p_special_requests: (d.special_requests as string) || null,
                p_venue_address: (d.venue_address as string) || null,
                p_end_date: (d.end_date as string) || null,
                p_addons_snapshot: d._selected_addons || null,
                p_promo_code_id: (d._promo_id as string) || null,
                p_total_amount: bookingTotalAmount,
                p_staff_name: (d.staff_name as string) || null,
                p_location_id: (d.location_id as string) || null,
                p_appointment_id: isAppointment ? ((d.service_id as string) || null) : null,
                p_buffer_minutes: (d._service_buffer_minutes as number) || 0,
                p_duration: (d.service_duration as number) || 30,
                p_bot_session_id: ctx.session.id,
                p_class_session_id: (d._class_session_id as string) || null,
                p_expected_terms: slotTerms,
              })
              .single()) as { data: { booking_id: string; reference_code: string; slot_available: boolean } | null; error: unknown },
              r => !r.error && !!r.data && r.data.slot_available === false,
              r => !r.error && r.data?.slot_available === true);

            if (slotError || !slotResult) {
              if (isTaxTermsChanged(slotError)) {
                d._tax_reconfirm = true; delete d._terms_accepted;
                return [{ type: 'text', text: 'Your booking price or tax details changed. Please review and confirm the updated summary.' }];
              }
              // Check if this is a duplicate from the same session (UNIQUE constraint on bot_session_id)
              const pgError = slotError as { code?: string; message?: string } | null;
              if (pgError?.code === '23505' && pgError?.message?.includes('bot_session_id')) {
                const { data: existing } = await ctx.supabase
                  .from('bookings')
                  .select('id, reference_code, status, user_id, guest_phone, service_id, appointment_id, staff_id, date, time, party_size, class_session_id')
                  .eq('bot_session_id', ctx.session.id)
                  .eq('business_id', ctx.business!.id)
                  .eq('user_id', userId)
                  .in('status', ['pending', 'confirmed', 'in_progress'])
                  .maybeSingle();
                // A reused session ID alone is insufficient proof of an identical
                // booking. Verify the immutable booking selection before reusing.
                const sameBooking = existing
                  && existing.user_id === userId
                  && existing.guest_phone === guestPhone
                  && existing.date === d.date
                  && existing.time === d.time
                  && existing.party_size === partySize
                  && existing.service_id === (isAppointment ? null : ((d.service_id as string) || null))
                  && existing.appointment_id === (isAppointment ? ((d.service_id as string) || null) : null)
                  && existing.staff_id === ((d.staff_id as string) || null)
                  && existing.class_session_id === ((d._class_session_id as string) || null);
                if (sameBooking && existing) {
                  // Reuse existing booking — idempotent recovery
                  booking = { id: existing.id, reference_code: existing.reference_code };
                  d.booking_id = existing.id;
                  d.reference_code = existing.reference_code;
                } else {
                  // 23505 but booking not found in expected state — fail closed
                  logger.withContext({ op: 'scheduling.create-booking-23505', ...safeLogErrorContext(slotError) }).error('[SCHEDULING] Duplicate constraint but no matching booking found');
                  return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];
                }
              } else {
                logger.withContext({ op: 'scheduling.create-booking', ...safeLogErrorContext(slotError) }).error('[SCHEDULING] Failed to create booking');
                return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];
              }
            }

            // slotResult may be null when 23505 recovery set booking directly
            if (slotResult) {
              if (!slotResult.slot_available) {
                const isClassBooking = d._service_is_class === true;
                if (isClassBooking) {
                  const caps = await getEnabledCapabilities(ctx.supabase, ctx.business!.id);
                  if (caps.includes('waitlist')) {
                    return [{
                      type: 'buttons',
                      body: getFlowCopy(ctx.copyLang, 'booking.class_full_waitlist'),
                      buttons: [
                        { id: 'wl_join', title: getFlowCopy(ctx.copyLang, 'booking.join_waitlist') },
                        { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.no_thanks') },
                      ],
                    }];
                  }
                  return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'booking.class_full') }];
                }
                const backToTimes = await backToTimeList(ctx);
                if (backToTimes) return backToTimes;
                return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'booking.slot_taken') }];
              }

              booking = { id: slotResult.booking_id, reference_code: slotResult.reference_code };
            }
          }

          delete d._slot_taken_count;

          // Save pre-booking question answers if any — MERGE into existing metadata
          // (table reservations store duration_minutes; must not be erased)
          const pbqAnswers = d._pbq_answers as Record<string, string> | undefined;
          if (pbqAnswers && Object.keys(pbqAnswers).length > 0) {
            const { data: currentBooking } = await ctx.supabase
              .from('bookings')
              .select('metadata')
              .eq('id', booking.id)
              .single();
            const existingMeta = (currentBooking?.metadata as Record<string, unknown>) || {};
            await ctx.supabase
              .from('bookings')
              .update({ metadata: { ...existingMeta, custom_answers: pbqAnswers } })
              .eq('id', booking.id);
          }
        }

        if (isNewBooking) {
          // M518 owns promo reservation and exactly-once finalization.

          // Convert referral if applied
          if (d.referral_id) {
            const refPhone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
            await ctx.supabase
              .from('referrals')
              .update({
                status: 'converted',
                referee_phone: refPhone,
                updated_at: new Date().toISOString(),
              })
              .eq('id', d.referral_id as string);
          }
        }

        // Use persisted authority on create, response-loss recovery and payment retry.
        let confirmedBooking = false;
        if (!d._is_table_reservation) {
          const { data: committed, error: committedError } = await ctx.supabase.from('bookings')
            .select('id, status, total_amount, deposit_amount, service_id, appointment_id, party_size, date, time, class_session_id, staff_id, tax_snapshot')
            .eq('id', booking.id).eq('business_id', ctx.business!.id)
            .eq('user_id', userId).eq('bot_session_id', ctx.session.id)
            .in('status', ['pending', 'confirmed', 'in_progress']).single();
          const sameSelection = committed
            && committed.service_id === (isAppointmentBooking ? null : (d.service_id || null))
            && committed.appointment_id === (isAppointmentBooking ? (d.service_id || null) : null)
            && committed.party_size === partySize && committed.date === d.date
            && String(committed.time).slice(0, 5) === String(d.time).slice(0, 5)
            && committed.class_session_id === (d._class_session_id || null)
            && committed.staff_id === (d.staff_id || null);
          const committedTotal = Number(committed?.total_amount);
          const committedDeposit = Number(committed?.deposit_amount);
          if (committedError || !sameSelection || !isSafePurchaseAmount(committedTotal) || !isSafePurchaseAmount(committedDeposit) || committedTotal < committedDeposit) {
            return [{ type: 'text', text: await ctx.t('Your booking terms could not be verified. Please contact the business before retrying payment.') }];
          }
          totalDeposit = committedDeposit;
          bookingTotalAmount = committedTotal;
          d._tax_snapshot = committed.tax_snapshot ?? null;
          confirmedBooking = committed.status === 'confirmed';
        }
        // M557: a table with a minimum spend or packages pays the amount the database
        // committed. A reused booking (payment retry) must still match the package and
        // amount chosen now, or the customer could pay one amount for another booking.
        if (d._is_table_reservation && tableOffer(d).hasOffer) {
          const { data: committed, error: committedError } = await ctx.supabase.from('bookings')
            .select('deposit_amount, total_amount, metadata')
            .eq('id', booking.id).eq('business_id', ctx.business!.id).eq('bot_session_id', ctx.session.id)
            .in('status', ['pending', 'confirmed', 'in_progress']).single();
          const committedPackageId = ((committed?.metadata as { table_offer?: { package?: { id?: string } | null } } | null)?.table_offer?.package?.id) ?? null;
          if (committedError || !committed || Number(committed.deposit_amount) !== totalDeposit
              || committedPackageId !== (tableOffer(d).selectedPackage?.id ?? null)) {
            return [{ type: 'text', text: await ctx.t('Your booking terms could not be verified. Please contact the business before retrying payment.') }];
          }
          bookingTotalAmount = Number(committed.total_amount);
        }
        d.booking_id = booking.id;
        d.reference_code = booking.reference_code;
        d.deposit_amount = totalDeposit;
        // Before-booking intake (#963): attach the answered form to this booking.
        // The key must belong to the service being booked: a client may answer service A's
        // form, go back and book service B.
        if (d._intake_id && d._intake_done_key && d._intake_done_key === d._intake_key
            && String(d._intake_key).startsWith(`${d.service_id}:`) && ctx.business) {
          await linkIntakeToBooking(ctx.supabase, ctx.business.id, d._intake_id as string, booking.id, d.service_id as string);
        }
        // Store canonical transaction total (not merely the upfront deposit).
        d.total_amount = bookingTotalAmount;

        // Store guest list if provided (group bookings)
        if (isNewBooking && Array.isArray(d.guest_list) && (d.guest_list as Array<{name: string}>).length > 0) {
          await ctx.supabase
            .from('bookings')
            .update({ guest_list: d.guest_list })
            .eq('id', booking.id);
        }

        if (isNewBooking) {
          // Await immediate customer rule messages before completion follow-ups.
          if (ctx.business) {
            const ruleCtx = {
              customer_phone: ctx.from,
              customer_name: `${d.first_name || ''} ${d.last_name || ''}`.trim() || undefined,
              business_name: ctx.business.name,
              service_name: (d.service_name as string) || undefined,
              reference_code: booking.reference_code,
              reference_id: booking.id,
              total_amount: bookingTotalAmount,
              date: d.date as string,
              time: d.time as string,
              party_size: d.party_size as number,
            };
            const sendMsg = async (to: string, txt: string) => {
              await ctx.sender.sendText({ to, text: txt });
            };
            await evaluateRules(ctx.supabase, ctx.business.id, 'booking_created', ruleCtx, sendMsg)
              .catch(err => logger.withContext({ op: 'scheduling.booking-rule', ...safeLogErrorContext(err) }).error('[SCHEDULING] booking_created rule error'));
            triggerSequences(ctx.supabase, ctx.business.id, 'after_booking', ctx.from, ruleCtx)
              .catch(err => logger.withContext({ op: 'scheduling.after-booking-sequence', ...safeLogErrorContext(err) }).error('[SCHEDULING] after_booking sequence error'));
          }

          // Reserve booking slot (overbooking prevention)
          if (ctx.business) {
            try {
              await ctx.supabase.rpc('reserve_booking_slot', {
                p_business_id: ctx.business.id,
                p_date: d.date as string,
                p_start_time: d.time as string,
                p_end_time: d.time as string, // end_time is auto-calculated
                p_staff_id: (d.staff_id as string) || null,
              });
            } catch (err) {
              logger.withContext({ op: 'scheduling.reserve-slot', ...safeLogErrorContext(err) }).error('[SCHEDULING] reserve_booking_slot error (non-fatal)');
            }
          }

          // Upsert customer profile
          await ctx.supabase.rpc('upsert_customer_profile', {
            p_business_id: ctx.business!.id,
            p_phone: ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`,
            p_name: insertPayload.guest_name as string || null,
            p_booking_amount: totalDeposit > 0 ? 0 : totalDeposit, // Defer monetary spend to Stage 2 for paid bookings
            p_is_booking: true,
          });
        }

        await ctx.supabase
          .from('bot_sessions')
          .update({ session_data: d })
          .eq('id', ctx.session.id);

        const labels = getCategoryLabels(ctx.business?.category || 'restaurant');
        const dateLabel = new Date((d.date as string) + 'T00:00').toLocaleDateString(getLocale((ctx.business?.country_code || 'NG') as CountryCode), {
          weekday: 'long', day: 'numeric', month: 'long',
        });

        if (totalDeposit > 0) {
          // Check for saved payment method — one-tap payment (via provider-neutral adapter)
          const savedMethods = ctx.business ? await savedPaymentAdapter.getSavedMethods(ctx.supabase, ctx.business.id, ctx.from) : [];
          const savedDisplay = savedMethods.length > 0 ? savedMethods[0] : null;

          if (savedDisplay && !d._skip_saved_card) {
            // Offer one-tap payment with saved card
            d._saved_method_id = savedDisplay.id;
            d._pending_deposit = totalDeposit;
            d.booking_id = booking.id;
            d.reference_code = booking.reference_code;
            await ctx.supabase.from('bot_sessions')
              .update({ session_data: d })
              .eq('id', ctx.session.id);

            // F15: with a payment fee, the fee and total to pay go above the question, which names the
            // total the card will be charged; the charge refuses any other total (F17). With none
            // the offer is unchanged.
            const { previewSavedCardTotal } = await import('./shared/saved-card-flow');
            const { total: savedTotal, lines: savedFeeLines } = await previewSavedCardTotal(
              ctx, totalDeposit, { transactionCategory: 'scheduling', entity: { bookingId: booking.id } });
            await ctx.supabase.from('bot_sessions')
              .update({ session_data: d })
              .eq('id', ctx.session.id);
            const savedQuestion = `💳 Pay ${formatCurrency(savedTotal, (ctx.business?.country_code || 'NG') as CountryCode)} with your saved card?\n\n${savedDisplay.displayLabel}`;

            return [
              {
                type: 'buttons',
                body: savedFeeLines.length > 0 ? `${savedFeeLines.join('\n')}\n\n${savedQuestion}` : savedQuestion,
                buttons: [
                  { id: 'pay_saved', title: `Pay with ${savedDisplay.last4 || 'card'}` },
                  { id: 'pay_new', title: getFlowCopy(ctx.copyLang, 'payment.use_different_card') },
                  { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
                ],
              },
            ];
          }

          // No saved card — standard payment link
          const paymentResult = await initializePayment(ctx.supabase, {
            bookingId: booking.id,
            userId,
            amount: totalDeposit,
            referenceCode: booking.reference_code,
            businessName: ctx.business?.name || 'Business',
            phone: ctx.from,
            userEmail: (d.email as string) || undefined,
            countryCode: (ctx.business?.country_code || 'NG') as CountryCode,
            gatewayOverride: ctx.business?.payment_gateway || null,
            businessId: ctx.business?.id,
            inboundChannelId: ctx.session.session_data._inbound_channel_id as string | undefined,
            confirmationOrigin: 'whatsapp' as const,
            transactionCategory: 'scheduling',
          });

          // Check if business qualifies for direct bank transfer option
          const cc2 = (ctx.business?.country_code || 'NG') as CountryCode;
          const { qualifies: _btQualifies, bankAccount, platformSettings: ps } = await checkBankTransferEligibility(ctx.supabase, {
            businessId: ctx.business!.id,
            countryCode: cc2,
            subscriptionTier: ctx.business?.subscription_tier || 'free',
            amount: totalDeposit,
          });

          if (paymentResult) {
            d.payment_reference = paymentResult.reference;

            if (bankAccount) {
              const transferRef = await createPendingTransfer(ctx.supabase, {
                businessId: ctx.business!.id,
                entityId: { booking_id: booking.id },
                customerPhone: ctx.from,
                customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
                amount: totalDeposit,
                countryCode: cc2,
                transferExpiryHours: ps.transfer_expiry_hours,
              });
              if (!transferRef) return [{ type: 'text' as const, text: await ctx.t('⚠️ Unable to create bank transfer.\n👉 Please try again or use the online payment link.') }];
              d.bank_transfer_reference = transferRef;
              d.bank_transfer_offered = true;
              d.bank_transfer_amount = totalDeposit;

              await ctx.supabase
                .from('bot_sessions')
                .update({ session_data: d })
                .eq('id', ctx.session.id);

              // Dual-option payment message: online + bank transfer
              const dualPaymentLines = [
                `📋 *${labels.receiptTitle}!*`,
                '',
                `${labels.confirmationEmoji} ${ctx.business?.name}`,
                d._location_name ? `📍 ${d._location_name as string}` : '',
                d.staff_name ? `👤 With: ${d.staff_name as string}` : '',
                `📅 ${dateLabel}`,
                `🕐 ${d.time as string}`,
                `👥 ${partySize} ${labels.quantityLabel}`,
                ...(d._is_table_reservation ? tableOfferLines(tableOffer(d), (ctx.business?.country_code || 'NG') as CountryCode) : []),
                `🔑 Ref: *${booking.reference_code}*`,
                '',
                // F15: with the fees (none today) the sale line reads "Price", and the fees and total
                // to pay sit under the online option only: a bank transfer never carries them.
                customerFeePriceInstead(`💳 *${isPrepay || tablePaysInFull(tableOffer(d)) ? 'Payment' : 'Deposit'} Required: ${formatCurrency(totalDeposit, cc2)}*`, ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc2)),
                '',
                getFlowCopy(ctx.copyLang, 'payment.pay_online'),
                ...customerFeeOnlineLines(ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc2)),
                paymentResult.url,
                '',
                getFlowCopy(ctx.copyLang, 'payment.bank_transfer_title'),
                formatBankTransferBlock(bankAccount, formatCurrency(totalDeposit, cc2), transferRef),
              ].filter(Boolean);

              // #268: Consolidated into 1 message
              return [{
                type: 'buttons',
                body: dualPaymentLines.join('\n'),
                buttons: [
                  { id: d.payment_reference ? `i_paid_ref:${d.payment_reference}` : 'i_paid_online', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid_online') },
                  { id: 'sent_transfer', title: getFlowCopy(ctx.copyLang, 'payment.ive_sent_transfer') },
                  { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
                ],
              }];
            }

            // Standard payment flow (no bank transfer option)
            await ctx.supabase
              .from('bot_sessions')
              .update({ session_data: d })
              .eq('id', ctx.session.id);

            // #268: Consolidated into 1 message
            return [{
              type: 'buttons',
              body: [
                `📋 *${labels.receiptTitle}!*`,
                '',
                `${labels.confirmationEmoji} ${ctx.business?.name}`,
                d._location_name ? `📍 ${d._location_name as string}` : '',
                d.staff_name ? `👤 With: ${d.staff_name as string}` : '',
                `📅 ${dateLabel}`,
                `🕐 ${d.time as string}`,
                `👥 ${partySize} ${labels.quantityLabel}`,
                ...(d._is_table_reservation ? tableOfferLines(tableOffer(d), (ctx.business?.country_code || 'NG') as CountryCode) : []),
                `🔑 Ref: *${booking.reference_code}*`,
                '',
                // F15: with the fees, the price, fees and total to pay replace the sale line (none today).
                ...customerFeeLinesInstead(`💳 *${isPrepay || tablePaysInFull(tableOffer(d)) ? 'Payment' : 'Deposit'}: ${formatCurrency(totalDeposit, (ctx.business?.country_code || 'NG') as CountryCode)}*`, ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, (ctx.business?.country_code || 'NG') as CountryCode)),
                '',
                getFlowCopy(ctx.copyLang, 'payment.pay_here'),
                paymentResult.url,
                '',
                getFlowCopy(ctx.copyLang, 'payment.auto_confirm'),
              ].filter(Boolean).join('\n'),
              buttons: [
                { id: d.payment_reference ? `i_paid_ref:${d.payment_reference}` : 'i_paid', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid') },
                { id: 'retry_payment', title: getFlowCopy(ctx.copyLang, 'payment.get_new_link') },
                { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
              ],
            }];
          }

          // Payment gateway failed — but bank transfer may still be available
          if (bankAccount) {
            const transferRef = await createPendingTransfer(ctx.supabase, {
              businessId: ctx.business!.id,
              entityId: { booking_id: booking.id },
              customerPhone: ctx.from,
              customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
              amount: totalDeposit,
              countryCode: cc2,
              transferExpiryHours: ps.transfer_expiry_hours,
            });
            if (!transferRef) return [{ type: 'text' as const, text: await ctx.t('⚠️ Unable to create bank transfer.\n👉 Please try again or use the online payment link.') }];
            d.bank_transfer_reference = transferRef;
            d.bank_transfer_offered = true;
            d.bank_transfer_amount = totalDeposit;

            await ctx.supabase
              .from('bot_sessions')
              .update({ session_data: d })
              .eq('id', ctx.session.id);

            const bankOnlyLines = [
              getFlowCopy(ctx.copyLang, 'payment.bank_transfer_header'),
              '',
              `${labels.confirmationEmoji} ${ctx.business?.name}`,
              d._location_name ? `📍 ${d._location_name as string}` : '',
              d.staff_name ? `👤 With: ${d.staff_name as string}` : '',
              `📅 ${dateLabel}`,
              `🕐 ${d.time as string}`,
              `👥 ${partySize} ${labels.quantityLabel}`,
              ...(d._is_table_reservation ? tableOfferLines(tableOffer(d), cc2) : []),
              `💰 ${formatCurrency(totalDeposit, cc2)}`,
              `🔑 Ref: *${booking.reference_code}*`,
              '',
              getFlowCopy(ctx.copyLang, 'payment.transfer_to'),
              formatBankTransferBlock(bankAccount, formatCurrency(totalDeposit, cc2), transferRef),
            ].filter(Boolean);

            return [
              {
                type: 'text',
                text: bankOnlyLines.join('\n'),
              },
              {
                type: 'buttons',
                body: getFlowCopy(ctx.copyLang, 'payment.tap_after_transfer'),
                buttons: [...BANK_ONLY_BUTTONS],
              },
            ];
          }

          // Payment initialization failed — don't confirm without payment
          return [
            {
              type: 'buttons',
              body: getFlowCopy(ctx.copyLang, 'payment.setup_failed_saved'),
              buttons: [
                { id: 'retry_payment', title: getFlowCopy(ctx.copyLang, 'payment.try_again') },
                { id: 'chat_with_biz', title: getFlowCopy(ctx.copyLang, 'payment.chat_business') },
                { id: 'cancel_booking', title: getFlowCopy(ctx.copyLang, 'payment.cancel_booking') },
              ],
            },
          ];
        }

        // Custom template for standalone bots
        let message: string;
        if (ctx.session.business_id) {
          const templates = await ctx.standalone.getBotTemplates(ctx.session.business_id);
          const tierInfo = await ctx.standalone.checkTierLimits(ctx.session.business_id);
          const customerName = d.book_for_other
            ? (d.other_name as string)
            : `${d.first_name || ''} ${d.last_name || ''}`.trim() || '';
          message = ctx.standalone.fillTemplate(templates.confirmation, {
            restaurant_name: ctx.business?.name || '',
            business_name: ctx.business?.name || '',
            customer_name: customerName,
            staff_name: (d.staff_name as string) || '',
            date: dateLabel,
            time: (d.time as string) || '',
            party_size: partySize,
            quantity: partySize,
            reference_code: booking.reference_code,
            service_name: (d.service_name as string) || '',
          });
          // Add staff info if not in template but staff was assigned
          if (d.staff_name && !message.includes(d.staff_name as string)) {
            message = message.replace(/(\n.*Ref:)/, `\n👤 With: ${d.staff_name as string}$1`);
          }
          if (!tierInfo.isWhitelabel) {
            message += '\n\n_Powered by Waaiio_';
          }
        } else {
          message = getConfirmationMessage({
            emoji: labels.confirmationEmoji,
            businessName: ctx.business?.name || 'Business',
            dateLabel,
            time: (d.time as string) || '',
            quantity: partySize,
            quantityLabel: labels.quantityLabel,
            referenceCode: booking.reference_code,
            subscriptionTier: ctx.business?.subscription_tier,
            isWhitelabel: ctx.business?.is_whitelabel,
          });
        }

        // M557: the confirmation names the package and minimum spend (empty without an offer).
        const offerLines = d._is_table_reservation ? tableOfferLines(tableOffer(d), (ctx.business?.country_code || 'NG') as CountryCode) : [];
        if (offerLines.length > 0) {
          // Above the reference line so the footer stays last; a custom template without one
          // gets them above its "Powered by" footer, or at the end.
          const refAt = message.indexOf('\n🔑');
          const footerAt = message.indexOf('\n\n_Powered by');
          message = refAt >= 0
            ? `${message.slice(0, refAt)}\n${offerLines.join('\n')}${message.slice(refAt)}`
            : footerAt >= 0
              ? `${message.slice(0, footerAt)}\n\n${offerLines.join('\n')}${message.slice(footerAt)}`
              : `${message}\n\n${offerLines.join('\n')}`;
        }

        // Create notification
        if (ctx.business) {
          await createNotification(ctx.supabase, {
            businessId: ctx.business.id,
            bookingId: booking.id,
            type: 'booking_confirmation',
            channel: 'whatsapp',
            body: `Booking at ${ctx.business.name} on ${dateLabel} at ${d.time} confirmed. Ref: ${booking.reference_code}`,
          });

          // Notify business owner (email always, WhatsApp for dedicated numbers)
          const customerName = d.book_for_other
            ? (d.other_name as string)
            : `${d.first_name || ''} ${d.last_name || ''}`.trim() || 'Customer';
          notifyOwnerNewBooking({
            supabase: ctx.supabase,
            sender: ctx.sender,
            businessId: ctx.business.id,
            businessName: ctx.business.name,
            countryCode: (ctx.business.country_code || 'NG') as CountryCode,
            referenceCode: booking.reference_code,
            customerName,
            date: dateLabel,
            time: (d.time as string) || '',
            quantity: partySize,
            quantityLabel: labels.quantityLabel,
            amount: totalDeposit > 0 ? totalDeposit : undefined,
            preBookingAnswers: preBookingAnswerLines(
              d._pbq_answers,
              (ctx.business.metadata as Record<string, unknown> | null)?.pre_booking_questions,
            ),
          }).catch(err => logger.withContext({ op: 'scheduling.owner-notify', ...safeLogErrorContext(err) }).error('[SCHEDULING] Owner notification error'));

          // Notify assigned staff member
          if (d.staff_id) {
            import('./shared/notify-staff').then(({ notifyStaffNewBooking }) => {
              notifyStaffNewBooking({
                supabase: ctx.supabase,
                sender: ctx.sender,
                businessId: ctx.business!.id,
                businessName: ctx.business!.name,
                staffId: d.staff_id as string,
                customerName,
                serviceName: (d.service_name as string) || '',
                date: dateLabel,
                time: (d.time as string) || '',
                referenceCode: booking.reference_code,
                countryCode: (ctx.business!.country_code || 'NG') as CountryCode,
                amount: totalDeposit > 0 ? totalDeposit : undefined,
              }).catch(err => logger.withContext({ op: 'scheduling.staff-notify', ...safeLogErrorContext(err) }).error('[SCHEDULING] Staff notify error'));
            }).catch(err => logger.withContext({ op: 'scheduling.staff-notify-import', ...safeLogErrorContext(err) }).error('[SCHEDULING] Staff notify import error'));
          }

          // Post-completion: loyalty, feedback, referral, auto-receipt
          await handlePostCompletion({
            supabase: ctx.supabase,
            businessId: ctx.business.id,
            customerPhone: ctx.from,
            customerName: d.book_for_other ? (d.other_name as string) : `${d.first_name || ''} ${d.last_name || ''}`.trim() || null,
            serviceType: 'booking',
            referenceId: booking.id,
            sender: ctx.sender,
            amountPaid: totalDeposit,
            serviceName: d.service_name as string,
            referenceCode: booking.reference_code,
          }).catch(err => logger.withContext({ op: 'scheduling.post-completion', ...safeLogErrorContext(err) }).error('[SCHEDULING] Post-completion error'));
        }

        // Sync to Google Calendar (non-blocking)
        if (ctx.business) {
          import('@/lib/integrations/google-calendar').then(({ syncBookingToCalendar }) => {
            syncBookingToCalendar(ctx.supabase, ctx.business!.id, {
              id: booking.id,
              service_name: (d.service_name as string) || 'Appointment',
              customer_name: d.book_for_other ? (d.other_name as string) : `${d.first_name || ''} ${d.last_name || ''}`.trim() || 'Customer',
              customer_phone: ctx.from,
              booking_date: (d.date as string) || '',
              booking_time: (d.time as string) || '',
              duration_minutes: d.service_duration as number | undefined,
              reference_code: booking.reference_code,
            }).catch(err => logger.withContext({ op: 'scheduling.calendar-sync', ...safeLogErrorContext(err) }).error('[SCHEDULING] Calendar sync error'));
          }).catch(err => logger.withContext({ op: 'scheduling.google-calendar-import', ...safeLogErrorContext(err) }).error('[SCHEDULING] Failed to import google-calendar module'));
        }

        // Add calendar links for date+time bookings (not drop-off services)
        const svcMeta = d._service_metadata as Record<string, unknown> | undefined;
        const isDropoff = svcMeta?.is_dropoff === true;
        const calendarLinks = (!isDropoff && d.date && d.time) ? getCalendarLinksText({
          businessName: ctx.business?.name || 'Business',
          businessAddress: undefined,
          serviceName: (d.service_name as string) || undefined,
          referenceCode: booking.reference_code,
          date: d.date as string,
          time: d.time as string,
          durationMinutes: (d.service_duration as number) || 60,
        }) : '';

        // After-booking intake (#963): only for a confirmed booking (pending ones wait for
        // approval). It goes before the next-steps menu, which must stay last.
        const intake = await deliverAfterBookingIntake(ctx.supabase, booking.id, { prepareOnly: true });
        const intakeBlock = intake.status === 'prepared' ? '\n\n' + intake.text : '';
        // Read the table booking too: only durable confirmed state may trigger
        // follow-ups, never pending approval or stale session configuration.
        if (d._is_table_reservation) {
          const { data: tableBooking, error: statusError } = await ctx.supabase.from('bookings')
            .select('status').eq('id', booking.id).eq('business_id', ctx.business!.id)
            .eq('bot_session_id', ctx.session.id).single();
          confirmedBooking = !statusError && tableBooking?.status === 'confirmed';
        }
        const finalizeIntake = intake.status === 'prepared' ? intake.finalize : undefined;
        const completion = confirmedBooking ? await prepareFreeCompletion(ctx, {
          completionKey: `booking:${booking.id}`, kind: 'appointment', afterSend: finalizeIntake,
        }) : undefined;
        return [{
          type: 'text',
          text: message + calendarLinks + intakeBlock,
          _afterSend: completion ?? finalizeIntake,
          ...(intake.status === 'prepared'
            ? {
                _localization: { protectedValues: [intake.url, ctx.business?.name || ''].filter(Boolean) },
              }
            : {}),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (ctx.session.session_data._slot_taken_return) {
          const { stepId, step } = pickerAfterTakenTime(ctx);
          if (step) {
            const result = await step.validate(input, ctx);
            return result.valid ? { ...result, data: { ...(result.data || {}), _slot_taken_picker: stepId } } : result;
          }
        }
        if (input === 'accept_terms') {
          return { valid: true, data: { _terms_accepted: true } };
        }
        if (input === 'cancel_terms') {
          return { valid: true, data: { _terms_cancelled: true } };
        }
        if (input === 'retry_payment') {
          return { valid: true, data: { _retry_payment: true } };
        }
        if (input === 'chat_with_biz') {
          return { valid: true, data: { _chat_with_biz: true } };
        }
        // "Join Waitlist" on the class-full offer: the same key select_date sets (#1778)
        if (input === 'wl_join') {
          return { valid: true, data: { _join_waitlist: true } };
        }
        if (input === 'cancel_booking' || input === 'go_back') {
          // #1779 (Owner 2027-01-01): "No thanks" on the class-full waitlist offer comes here with no booking made.
          // Straight to the business menu, with no "Booking cancelled" line: nothing was booked.
          if (input === 'go_back' && !ctx.session.session_data.booking_id) {
            return { valid: true, data: { _action: 'cancel' } };
          }
          // Cancel only if booking is still pending/unpaid — CAS-style guard
          // prevents overwriting a booking that Payment Authority already confirmed.
          const d = ctx.session.session_data;
          let bookingCancelledNow = false;
          if (d.booking_id) {
            const { data: cancelResult, error: cancelError } = await ctx.supabase
              .from('bookings')
              .update({ status: 'cancelled' })
              .eq('id', d.booking_id as string)
              .in('status', ['pending'])
              .select('id');
            bookingCancelledNow = (cancelResult?.length ?? 0) > 0;

            if (!cancelResult?.length) {
              // Booking is no longer pending — payment may have confirmed it
              // maybeSingle: a booking that no longer exists reads as null with no error (single() would report it as
              // an error and strand the customer on "try again")
              const { data: bk, error: readError } = await ctx.supabase.from('bookings')
                .select('status, deposit_status').eq('id', d.booking_id as string).maybeSingle();
              if (bk?.deposit_status === 'paid' || bk?.status === 'confirmed') {
                // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
                return { valid: true, data: { _action: 'already_confirmed' } };
              }
              // #1791: report "cancelled" only when the booking now reads cancelled (a repeat tap) or no longer exists.
              // Otherwise (the update or re-read failed, or it is still pending or in any other status) say so and stay
              // on this step with the booking kept, so Cancel can be tried again.
              if (cancelError || readError || (bk && bk.status !== 'cancelled')) {
                return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'nav.cancel_retry') };
              }
            }
          }
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('❌ Booking cancelled.\n👉 Send *Hi* to start over.') });
          // Rules "Booking Cancelled" + Sequences "After Cancellation" (Owner Q3): only when the
          // guarded update above really cancelled it, so a repeat tap fires nothing.
          if (bookingCancelledNow && ctx.business?.id) {
            const { fireCustomerBookingCancelled } = await import('@/lib/bot/automation/booking-cancel-automation');
            await fireCustomerBookingCancelled(ctx.supabase, ctx.business.id, ctx.business.name || '', d.booking_id as string, true,
              async (to, text) => { await ctx.sender.sendText({ to, text }); });
          }
          return { valid: true, data: { _action: 'cancel' } };
        }
        return { valid: true };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        // "back" landed here while a new time is still to be picked (#919): the
        // picker step validated the reply above and decides the next step
        if (d._slot_taken_return) {
          const pickerId = d._slot_taken_picker as string | undefined;
          delete d._slot_taken_picker;
          const step = pickerId ? schedulingFlow.steps.find(s => s.id === pickerId) : undefined;
          return step ? step.next(ctx) : (d.date ? 'select_time' : 'select_date');
        }
        // Cancelled booking: back to the menu with a fresh session, as the menu button does. Keeping the cancelled
        // booking_id/reference_code would make the next booking reuse it (isNewBooking below); no cancel flag either (#1791)
        if (d._action === 'cancel') { const keep = repeatSessionData(d); for (const key of Object.keys(d)) if (!(key in keep)) delete d[key]; return 'select_capability'; }
        // Class full → "Join Waitlist" (#1778), as select_date.next does
        if (d._join_waitlist) return 'waitlist_join';
        // After accepting/cancelling terms via fallback T&C gate, re-enter to proceed.
        // _terms_loop_consumed prevents infinite loop (matches ticketing/payment/ordering/reservation).
        if (d._terms_accepted || d._terms_cancelled) {
          if (!d._terms_loop_consumed) {
            d._terms_loop_consumed = true;
            return 'create_booking';
          }
        }
        // Retry payment — re-enter create_booking
        if (d._retry_payment) {
          delete d._retry_payment;
          return 'create_booking';
        }
        // Chat with business — hand off to chat flow
        if (d._chat_with_biz) {
          // CAS-007: Verify chat capability before routing
          const chatCaps = (d.capabilities as string[]) || [];
          if (!chatCaps.includes('chat')) {
            return null; // chat not available — end flow normally
          }
          await ctx.supabase.from('bot_sessions')
            .update({ current_step: 'chat_start', session_data: { ...d, active_capability: 'chat' } })
            .eq('id', ctx.session.id);
          return 'chat_start';
        }
        return null;
      },
    },

    // ── Saved Card Prompt ──
    {
      id: 'saved_card_prompt',
      async prompt(): Promise<PromptMessage[]> {
        // Prompt already sent during create_booking step
        return [];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const d = ctx.session.session_data;
        const action = input.toLowerCase().trim();

        if (action === 'pay_saved') {
          // Check if saved card has a PIN — require verification (via provider-neutral adapter)
          const methodId = d._saved_method_id as string;
          if (!methodId) {
            return { valid: true, data: { _skip_saved_card: true } };
          }

          const pinStatus = await savedPaymentAdapter.requiresPin(ctx.supabase, methodId, ctx.business!.id, ctx.from);

          if (pinStatus.required) {
            if (pinStatus.locked) {
              await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('🔒 This card is locked due to too many wrong PIN attempts. Type *remove card* to delete it and save again.') });
              return { valid: true, data: { _skip_saved_card: true } };
            }
            // Move to PIN verification step
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('🔒 Enter your *4-digit Waaiio PIN* (not your bank/ATM PIN) to confirm payment.\n\nFor privacy, you can delete your PIN message from this chat after sending it.') });
            return { valid: true, data: { _awaiting_card_pin: true, _saved_method_id: methodId } };
          }

          // No PIN (legacy saved card) — charge directly via adapter
          const amount = d._pending_deposit as number;
          const bookingId = d.booking_id as string;
          const refCode = d.reference_code as string;
          const phone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
          const email = (d.email as string) || `${phone.replace('+', '')}@${process.env.FALLBACK_EMAIL_DOMAIN || 'whatsapp.waaiio.com'}`;

          // #382 / #219: Do not charge a WhatsApp-origin saved card unless the
          // exact inbound channel is available for post-payment confirmation.
          const { resolveAuthoritativeCurrency, getSavedCardInboundChannel, savedCardShownTotal } = await import('./shared/saved-card-flow');
          const inboundChannelId = getSavedCardInboundChannel(ctx);
          if (!inboundChannelId) {
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.process_error') };
          }

          // #373: Resolve currency authoritatively from DB — no module-global cache dependency
          const currency = await resolveAuthoritativeCurrency(ctx.supabase, ctx.business?.country_code || 'NG');
          if (!currency) {
            return { valid: true, data: { _skip_saved_card: true, _saved_card_error: 'currency_resolution_failed' } };
          }

          const result: ChargeOutcome = await savedPaymentAdapter.chargeSavedMethod(ctx.supabase, {
            methodId,
            customerPhone: ctx.from,
            amount,
            currency,
            email,
            reference: `${refCode}-saved`,
            businessId: ctx.business!.id,
            bookingId,
            transactionCategory: 'scheduling',
            inboundChannelId,
            confirmationOrigin: 'whatsapp',
            // F17: the total the offer showed; the charge refuses a different one.
            expectedTotal: savedCardShownTotal(ctx),
          });

          if (result.status === 'charged' || result.status === 'already_charged') {
            return { valid: true, data: { _saved_card_paid: true, _saved_card_payment_id: result.paymentId, _action: 'payment_confirmed' } };
          }
          if (result.status === 'indeterminate') {
            return { valid: true, data: { _saved_card_indeterminate: true, _saved_card_payment_id: result.paymentId } };
          }
          return { valid: true, data: { _skip_saved_card: true, _saved_card_error: 'message' in result ? result.message : 'Card charge failed' } };
        }

        // Handle PIN verification for saved card (via provider-neutral adapter)
        if (d._awaiting_card_pin && /^\d{4}$/.test(action)) {
          const methodId = d._saved_method_id as string;
          const pinResult = await savedPaymentAdapter.verifyPin(ctx.supabase, methodId, ctx.business!.id, ctx.from, action);

          if (!pinResult.valid) {
            if (pinResult.locked) {
              await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('🔒 Too many wrong attempts. Card locked for 30 minutes. Type *remove card* to delete and re-save.') });
              return { valid: true, data: { _skip_saved_card: true, _awaiting_card_pin: false } };
            }
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t(`⚠️ Wrong PIN. ${pinResult.attemptsRemaining} attempt${pinResult.attemptsRemaining !== 1 ? 's' : ''} remaining.\n🔐 Try again:`) });
            return { valid: false };
          }

          // PIN correct — charge via adapter
          const amount = d._pending_deposit as number;
          const bookingId = d.booking_id as string;
          const refCode = d.reference_code as string;
          const phone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
          const email = (d.email as string) || `${phone.replace('+', '')}@${process.env.FALLBACK_EMAIL_DOMAIN || 'whatsapp.waaiio.com'}`;

          // #382 / #219 hard stop after PIN verification but before any provider side effect.
          const { resolveAuthoritativeCurrency: resolveAuthCurr, getSavedCardInboundChannel: getInboundChannel, savedCardShownTotal } = await import('./shared/saved-card-flow');
          const inboundChannelId = getInboundChannel(ctx);
          if (!inboundChannelId) {
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.process_error') };
          }

          // #373: Resolve currency authoritatively from DB — no module-global cache dependency
          const currency = await resolveAuthCurr(ctx.supabase, ctx.business?.country_code || 'NG');
          if (!currency) {
            // Fail closed: PIN was correct but currency cannot be resolved (transient).
            // Keep _awaiting_card_pin=true — session state is already correct.
            // Executor re-prompts with PIN prompt. User enters PIN again on retry
            // (no attempt penalty: correct PIN resets pin_attempts to 0).
            // No persistSessionDataOnFailure needed — no session mutation.
            return {
              valid: false,
              errorMessage: getFlowCopy(ctx.copyLang, 'payment.currency_error'),
            };
          }

          const result: ChargeOutcome = await savedPaymentAdapter.chargeSavedMethod(ctx.supabase, {
            methodId, customerPhone: ctx.from, amount,
            currency,
            email, reference: `${refCode}-saved`,
            businessId: ctx.business!.id, bookingId,
            transactionCategory: 'scheduling',
            inboundChannelId,
            confirmationOrigin: 'whatsapp',
            // F17: the total the offer showed; the charge refuses a different one.
            expectedTotal: savedCardShownTotal(ctx),
          });

          if (result.status === 'charged' || result.status === 'already_charged') {
            return { valid: true, data: { _saved_card_paid: true, _saved_card_payment_id: result.paymentId, _action: 'payment_confirmed', _awaiting_card_pin: false } };
          }
          if (result.status === 'indeterminate') {
            return { valid: true, data: { _saved_card_indeterminate: true, _saved_card_payment_id: result.paymentId, _awaiting_card_pin: false } };
          }
          return { valid: true, data: { _skip_saved_card: true, _saved_card_error: 'message' in result ? result.message : 'Card charge failed', _awaiting_card_pin: false } };
        }

        // If awaiting PIN but input isn't 4 digits
        if (d._awaiting_card_pin) {
          if (action === 'cancel' || action === 'go_back') {
            return { valid: true, data: { _skip_saved_card: true, _awaiting_card_pin: false } };
          }
          // Allow switching to a different card without cancelling the transaction
          if (action === 'pay_new') {
            return { valid: true, data: { _skip_saved_card: true, _awaiting_card_pin: false } };
          }
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('Please enter your *4-digit Waaiio PIN* or type *cancel*:') });
          return { valid: false };
        }

        if (action === 'pay_new') {
          return { valid: true, data: { _skip_saved_card: true } };
        }

        if (action === 'cancel' || action === 'cancel_booking' || action === 'go_back') {
          // #1791: the same guarded cancel as Cancel at the payment step (create_booking), so the pending booking is
          // cancelled before next() clears its reference, and a booking that payment already confirmed is left alone.
          const createBooking = schedulingFlow.steps.find(s => s.id === 'create_booking')!;
          return createBooking.validate('cancel_booking', ctx);
        }

        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.select_option') };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        // #1791: fresh session on Cancel (no cancelled booking, payment reference or cancel flag left to reuse)
        if (d._action === 'cancel') { const keep = repeatSessionData(d); for (const key of Object.keys(d)) if (!(key in keep)) delete d[key]; return 'select_capability'; }
        // Cancel tapped after payment already confirmed the booking: payment confirmation owns the reply (as create_booking)
        if (d._action === 'already_confirmed') return null;
        // Stay on step while awaiting saved-card PIN — do not fall through to create_booking
        if (d._awaiting_card_pin) return 'saved_card_prompt';
        if (d._saved_card_paid) {
          // Route saved-card success through canonical Payment Authority.
          const paymentId = d._saved_card_payment_id as string;
          if (paymentId) {
            const { reconcilePayment } = await import('@/lib/payments/reconcile');
            const result = await reconcilePayment(ctx.supabase, paymentId, 'saved_card');

            // Interpret lifecycle — do NOT end flow if Stage 2/3 incomplete
            const lifecycle = result.lifecycle;
            const isComplete = lifecycle?.status === 'completed'
              || lifecycle?.status === 'already_completed'
              || lifecycle?.status === 'not_deliverable';

            if (!isComplete) {
              // Stage 2/3 processing/retryable — keep session recoverable.
              // Preserve saved-card reference for I've Paid reconciliation.
              const savedRef = `${d.reference_code as string}-saved`;
              d.payment_reference = savedRef;
              await ctx.sender.sendText({
                to: ctx.from,
                text: '✅ Card charged! Your booking is being processed.\n\nYou\'ll get a confirmation shortly. If not, tap *I\'ve Paid* to check.',
              });
              return 'payment';
            }
          }
          // Authority completed Stage 2+3 — end flow.
          return null;
        }
        if (d._saved_card_indeterminate) {
          // Provider may have charged — preserve the saved-card reference so
          // "I've Paid" in await_booking_payment can reconcile the SAME payment.
          const savedRef = `${d.reference_code as string}-saved`;
          d.payment_reference = savedRef;
          await ctx.sender.sendText({
            to: ctx.from,
            text: '⏳ Payment is being verified. You\'ll get a confirmation shortly.\n\nIf not, tap *I\'ve Paid* to check again.',
          });
          return 'payment';
        }
        // Saved card failed or user chose new card — go to regular payment
        return 'create_booking'; // Re-enter create_booking which will skip saved card this time
      },
    },

    // ── Payment Check ──
    {
      id: 'payment',
      acceptsMedia: true, // Allow image uploads as payment proof for bank transfers
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const pRef = d.payment_reference as string | undefined;
        if (d.bank_transfer_offered) {
          return [await bankTransferPaymentPrompt(d, ctx.copyLang, ctx.t)];
        }
        const buttons: Array<{ id: string; title: string }> = [
          { id: pRef ? `i_paid_ref:${pRef}` : 'i_paid', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid') },
        ];
        if (!d._payment_retry_blocked) {
          buttons.push({ id: 'retry_payment', title: getFlowCopy(ctx.copyLang, 'payment.get_new_link') });
        }
        buttons.push({ id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') });
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'payment.already_paid_hint'),
          buttons,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'retry_payment') {
          const ref = ctx.session.session_data.payment_reference as string;
          if (!ref) {
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.already_paid_hint') };
          }
          // #375: If session has a saved-card payment ID, use centralized recovery first
          const scPaymentId = ctx.session.session_data._saved_card_payment_id as string | undefined;
          if (scPaymentId) {
            const { recoverSavedCardPaymentForFlow, mapSavedCardRecoveryToValidation } = await import('@/lib/payments/bot-recovery');
            const scResult = await recoverSavedCardPaymentForFlow(ctx.supabase, scPaymentId);
            const mapped = mapSavedCardRecoveryToValidation(scResult, ctx.session.session_data);
            if (mapped) return mapped;
            // not_applicable → fall through to ordinary recovery
          }
          const { verifyAndReconcilePayment } = await import('@/lib/payments/bot-recovery');
          const recovery = await verifyAndReconcilePayment(ctx.supabase, ref);
          if (recovery.outcome === 'not_paid') {
            ctx.session.session_data._payment_retry_blocked = undefined;
            return { valid: true, data: { _retry_payment: true } };
          }
          if (recovery.outcome === 'completed' || recovery.outcome === 'not_deliverable') {
            // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
            return { valid: true, data: { _action: 'payment_confirmed' } };
          }
          ctx.session.session_data._payment_retry_blocked = true;
          return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.still_verifying') };
        }
        const text = input.toLowerCase();
        const d = ctx.session.session_data;

        if ((text === 'cancel' || text === 'go_back')) {
          const bookingId = d.booking_id as string;
          if (bookingId) {
            // CAS guard: only cancel if booking is still pending/unpaid.
            const { data: cancelResult, error: cancelErr } = await ctx.supabase
              .from('bookings')
              .update({ status: 'cancelled', cancelled_at: new Date().toISOString(), cancelled_by: 'diner' })
              .eq('id', bookingId)
              .in('status', ['pending'])
              .select('id');

            if (cancelErr) {
              // DB error — do not claim cancellation or cancel transfers
              await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⚠️ Something went wrong.\n👉 Please try again.') });
              return { valid: false, errorMessage: '' };
            }

            if (!cancelResult?.length) {
              // Booking is no longer pending — payment may have confirmed it
              const { data: bk, error: readErr } = await ctx.supabase.from('bookings')
                .select('status, deposit_status').eq('id', bookingId).single();
              if (readErr) {
                await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⚠️ Something went wrong.\n👉 Please try again.') });
                return { valid: false, errorMessage: '' };
              }
              if (bk?.deposit_status === 'paid' || bk?.status === 'confirmed') {
                // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
                return { valid: true, data: { _action: 'already_confirmed' } };
              }
            }
          }
          // Also cancel the pending_transfer if one exists
          if (d.bank_transfer_reference) {
            await ctx.supabase
              .from('pending_transfers')
              .update({ status: 'cancelled' })
              .eq('reference_code', d.bank_transfer_reference as string);
          }
          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`❌ Booking at *${ctx.business?.name || 'business'}* has been cancelled.\n\nSend *Hi* to start over.`),
          });
          return { valid: true, data: { _action: 'cancel' } };
        }

        // ── Bank transfer proof: image uploaded — OCR pre-verification ──
        if (ctx.mediaType === 'image' && ctx.mediaUrl && d.bank_transfer_reference) {
          const transferRef = d.bank_transfer_reference as string;
          const expectedAmount = d.bank_transfer_amount as number;
          const btCC = (ctx.business?.country_code || 'NG') as CountryCode;
          const currency = getCurrencyCode(btCC);

          // Run OCR on the receipt
          const ocr = await analyzeReceipt(ctx.mediaUrl, expectedAmount, transferRef, currency);
          const ocrMatches = receiptMatchesExpected(ocr, expectedAmount, transferRef);

          // #736 Finding 2: Route through atomic submit_transfer_proof RPC
          const proofResult = await submitTransferProof(ctx.supabase, {
            referenceCode: transferRef, businessId: ctx.business!.id,
            proofType: 'screenshot', proofImageUrl: ctx.mediaUrl, proofText: null,
            ocrResult: ocr.confidence > 0 ? { amount: ocr.amount, reference: ocr.reference,
              sender_name: ocr.senderName, bank_name: ocr.bankName, date: ocr.date,
              confidence: ocr.confidence, fields_match: ocrMatches } : null,
            verifiedByOcr: ocrMatches,
          });
          if (!proofResult.submitted) {
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⏰ This transfer has expired.\n👉 Please start a new booking.') });
            return { valid: true, data: { _action: 'transfer_expired' } };
          }

          // Notify business owner about the transfer proof
          if (ctx.business) {
            const custName = `${d.first_name || ''} ${d.last_name || ''}`.trim() || 'Customer';
            const ocrStatus = aiReceiptCheckLine(ocrMatches);

            notifyOwnerNewPayment({
              supabase: ctx.supabase,
              sender: ctx.sender,
              businessId: ctx.business.id,
              businessName: ctx.business.name,
              countryCode: btCC,
              referenceCode: transferRef,
              customerName: custName,
              amount: expectedAmount,
              categoryName: `${d.service_name as string} (Bank Transfer)`,
            }).catch(err => logger.withContext({ op: 'scheduling.transfer-notify', ...safeLogErrorContext(err) }).error('[SCHEDULING] Transfer notify error'));

            createNotification(ctx.supabase, {
              businessId: ctx.business.id,
              bookingId: d.booking_id as string,
              type: 'transfer_proof_received',
              channel: 'whatsapp',
              body: `Transfer proof received from ${custName} for ${formatCurrency(expectedAmount, btCC)}. Ref: ${transferRef}. ${ocrStatus}\n\nConfirm in Dashboard → Pending Transfers.`,
            }).catch(err => logger.withContext({ op: 'scheduling.transfer-notification', ...safeLogErrorContext(err) }).error('[SCHEDULING] Transfer notification error'));
          }

          const ocrHint = ocrMatches
            ? `\n\n🤖 _Receipt details match your payment reference. The business will confirm shortly._`
            : '';

          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`✅ Payment proof received. *${ctx.business?.name || 'The business'}* will review and confirm shortly.\n\nRef: *${transferRef}*${ocrHint}\n\nYou'll get a confirmation message once verified. Send *Hi* to continue using other services.`),
          });
          return { valid: true, data: { _action: 'transfer_proof_sent' } };
        }

        // ── "I've Sent Transfer" button ──
        if (text === 'sent_transfer' || text === "i've sent transfer" || text === 'i_sent_transfer') {
          if (!d.bank_transfer_reference) {
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.no_bank_ref') };
          }
          return awaitTransferProof(d);
        }

        // ── Text proof after tapping "I've Sent Transfer" ──
        // #736 Finding 2: Route typed proof through atomic RPC (same as screenshot)
        if (d._awaiting_transfer_proof && text && !isIvePaidInput(text)) {
          const textProofResult = await submitTransferProof(ctx.supabase, {
            referenceCode: d.bank_transfer_reference as string, businessId: ctx.business!.id,
            proofType: 'text', proofImageUrl: null, proofText: input.trim(),
            ocrResult: null, verifiedByOcr: false,
          });
          if (!textProofResult.submitted) {
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⏰ This transfer has expired.\n👉 Please start a new booking.') });
            return { valid: true, data: { _action: 'transfer_expired' } };
          }

          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`✅ Transfer reference received. *${ctx.business?.name || 'The business'}* will review and confirm shortly.\n\nRef: *${d.bank_transfer_reference}*\n\nYou'll get a confirmation message once verified. Send *Hi* to continue using other services.`),
          });
          return { valid: true, data: { _action: 'transfer_proof_sent' } };
        }

        const ivePaidResult = parseIvePaidInput(text);
        if (ivePaidResult.recognized) {
          const ref = ctx.session.session_data.payment_reference as string;

          // #219: If locator doesn't match active session reference, route through
          // recoverByPaymentReference — do NOT substitute the active session's reference.
          if (ivePaidResult.paymentRef && ref && ivePaidResult.paymentRef !== ref) {
            const { recoverByPaymentReference } = await import('@/lib/payments/stale-payment-recovery');
            const { data: recBiz } = await ctx.supabase.from('businesses')
              .select('country_code').eq('id', ctx.session.business_id).single();
            const cc = (recBiz?.country_code || 'NG') as import('@/lib/constants').CountryCode;
            const recoveryResult = await recoverByPaymentReference(
              { supabase: ctx.supabase, businessId: ctx.session.business_id!, userId: ctx.session.user_id || null, phone: ctx.from, countryCode: cc },
              ivePaidResult.paymentRef,
            );
            await ctx.sender.sendText({ to: ctx.from, text: recoveryResult.message });
            // #219: Keep active session at current step — do not end Payment B because of old Payment A button
            return { valid: false };
          }

          // Transfer-only payment: nothing online to verify, so ask for the receipt.
          if (!ref && d.bank_transfer_reference) return awaitTransferProof(d);
          if (!ref) return { valid: true, data: { _action: 'cancel' } };

          // #375: If session has a saved-card payment ID, try centralized recovery first
          // (gateway_reference lookup fails for sc_pending_ references).
          const scPaymentId2 = ctx.session.session_data._saved_card_payment_id as string | undefined;
          if (scPaymentId2) {
            const { recoverSavedCardPaymentForFlow, mapSavedCardRecoveryToValidation } = await import('@/lib/payments/bot-recovery');
            const scResult = await recoverSavedCardPaymentForFlow(ctx.supabase, scPaymentId2);
            const mapped = mapSavedCardRecoveryToValidation(scResult, d);
            if (mapped) return mapped;
            // not_applicable → fall through to ordinary recovery
          }

          // Converge through canonical Payment Authority — same path as webhooks.
          // Authority handles: provider verification, booking confirmation, platform
          // fee, ticket state, customer confirmation (Stage 3).
          const { verifyAndReconcilePayment } = await import('@/lib/payments/bot-recovery');
          const recovery = await verifyAndReconcilePayment(ctx.supabase, ref);

          if (recovery.outcome === 'completed' || recovery.outcome === 'not_deliverable') {
            // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
            return { valid: true, data: { _action: 'payment_confirmed' } };
          }

          if (recovery.outcome === 'processing' || recovery.outcome === 'retryable') {
            d._payment_retry_blocked = true;
            await ctx.sender.sendText({
              to: ctx.from,
              text: await ctx.t('✅ Payment received! Your booking is being processed.\n\nYou\'ll get a confirmation shortly. If not, tap *I\'ve Paid* again.'),
            });
            return { valid: true, data: { _action: 'payment_processing' } };
          }

          if (recovery.outcome === 'not_paid') {
            d._payment_retry_blocked = undefined;
            return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.not_received') };
          }

          if (recovery.outcome === 'provider_error') {
            d._payment_retry_blocked = true;
            return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.verify_failed') };
          }

          d._payment_retry_blocked = true;
          return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'error.generic_retry') };
        }

        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.ive_paid_hint') };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (d._retry_payment) {
          delete d._retry_payment;
          return 'create_booking';
        }
        // Keep session active for processing/retryable lifecycle
        if (d._action === 'payment_processing') {
          return 'payment';
        }
        return null;
      },
    },
  ],
};
