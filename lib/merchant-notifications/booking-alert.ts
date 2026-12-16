import type { SupabaseClient } from '@supabase/supabase-js';
import { getEntityBalance } from '@/lib/payments/entity-balance';
import { BOOKING_ALERT_TEMPLATE } from './types';
import { customerFirstName, oneLine, shopNameForHeading, type TemplateDefinition } from './order-alert';

/**
 * Rich confirmed-booking alert (Owner approved 2026-12-15: customer first name, service, date and
 * time, payment status). A Meta UTILITY template on the shared Waaiio number, like the order alert.
 * When it is not approved on that account, or the booking cannot be read, the deliverer sends the
 * v1 alert instead. Cancelled and rescheduled alerts are a separate, later change (Owner 2026-12-15).
 */
export { BOOKING_ALERT_TEMPLATE };
export const BOOKING_ALERT_TEMPLATE_LANGUAGE = 'en';

const BODY = [
  '📅 *Booking confirmed for {{1}}*',
  '',
  'Booking {{2}} for {{3}}.',
  '',
  '💇 Service: {{4}}',
  '🕒 When: {{5}}',
  '💰 Payment: {{6}}',
  '',
  'Please open your Waaiio dashboard to see or manage this booking.',
].join('\n');

/** The longest value each variable can carry (enforced below), used for the 1024-character check. */
export const BOOKING_ALERT_PARAM_MAX = [60, 20, 40, 80, 40, 40] as const;

/** The exact definition to submit to Meta (only with the Owner's OK; nothing in the app creates it). */
export const BOOKING_ALERT_TEMPLATE_DEFINITION: TemplateDefinition = {
  name: BOOKING_ALERT_TEMPLATE,
  category: 'UTILITY',
  language: BOOKING_ALERT_TEMPLATE_LANGUAGE,
  components: [
    { type: 'BODY', text: BODY, example: { body_text: [['TestBiz', 'WA-BK-6643', 'Ada', 'Haircut', 'Tue 16 Dec, 2:00 PM', 'deposit paid, balance due']] } },
    { type: 'FOOTER', text: 'Reply STOP to stop these alerts' },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'View bookings', url: 'https://www.waaiio.com/dashboard/reservations' }] },
  ],
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * "Tue 16 Dec, 2:00 PM". bookings.date and bookings.time are already the shop's local date and
 * clock time, so they are formatted as they are, with no timezone conversion.
 */
export function whenWords(date: unknown, time: unknown): string {
  const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(date ?? ''));
  if (!d) return 'see your dashboard';
  const day = new Date(Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3])));
  if (Number.isNaN(day.getTime()) || day.getUTCDate() !== Number(d[3])) return 'see your dashboard';
  const dateText = `${WEEKDAYS[day.getUTCDay()]} ${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]}`;
  const t = /^(\d{1,2}):(\d{2})/.exec(String(time ?? ''));
  if (!t || Number(t[1]) > 23 || Number(t[2]) > 59) return dateText;
  const hour = Number(t[1]);
  return `${dateText}, ${hour % 12 || 12}:${t[2]} ${hour < 12 ? 'AM' : 'PM'}`;
}

interface BookingRow {
  id: string; reference_code: string | null; date: string | null; time: string | null;
  service_id: string | null; appointment_id: string | null; user_id: string | null; guest_name: string | null; flow_type: string | null;
  total_amount: number | null; deposit_amount: number | null; deposit_status: string | null;
}

/**
 * Same words as the order alert where they apply; "see your dashboard" when the price is unknown.
 * `netPaid` is the canonical #381 balance figure (successful payments minus refunds), never the
 * configured deposit, so a booking whose balance was paid later reads "paid ✅".
 */
export function bookingPaymentWords(
  b: Pick<BookingRow, 'total_amount' | 'deposit_amount' | 'deposit_status'>, netPaid: number, hasPaymentHistory: boolean,
  packageCovered = false,
): string {
  // A package session covers the booking: it keeps its price but has no payment of its own, and
  // nothing is left to pay (Owner 2026-12-04, as the admin's "Covered by package").
  if (packageCovered && !hasPaymentHistory) return 'paid ✅';
  // Compare in minor units: summed payments can land just below the total in floating point.
  const minor = (v: number) => Math.round(v * 100);
  const total = Number(b.total_amount) || 0;
  const deposit = Number(b.deposit_amount) || 0;
  // A deposit the shop confirmed by hand counts only when there is no payment history at all:
  // once payments exist, their net (after refunds) is the truth, because a partial refund leaves
  // deposit_status 'paid' (M609).
  const paid = hasPaymentHistory ? netPaid : (b.deposit_status === 'paid' ? deposit : 0);
  if (total > 0) {
    if (minor(paid) >= minor(total)) return 'paid ✅';
    return paid > 0 ? 'deposit paid, balance due' : 'not paid yet';
  }
  if (paid > 0) return 'paid ✅';
  return deposit > 0 ? 'not paid yet' : 'see your dashboard';
}

/**
 * The six booking-template values for a delivery, read before the dispatch fence. Every read is
 * scoped to the alert's business. Returns null (so the v1 alert is sent) when anything is missing.
 */
export async function loadBookingAlertParams(
  db: SupabaseClient, businessId: string, bookingId: string, businessName: string,
): Promise<string[] | null> {
  try {
    const { data: booking, error } = await db.from('bookings')
      .select('id,reference_code,date,time,service_id,appointment_id,user_id,guest_name,total_amount,deposit_amount,deposit_status,flow_type')
      .eq('id', bookingId).eq('business_id', businessId).maybeSingle();
    if (error || !booking) return null;
    const b = booking as BookingRow;
    // Table reservations have no service or appointment: they keep the v1 alert.
    if (b.flow_type === 'table_reservation') return null;
    const none = Promise.resolve({ data: null, error: null });
    const [serviceRes, balance, historyRes, packageRes, profileRes] = await Promise.all([
      // Appointment bookings keep their catalog entry in appointment_id (service_id is null).
      b.service_id ? db.from('services').select('name,metadata').eq('id', b.service_id).eq('business_id', businessId).maybeSingle()
        : b.appointment_id ? db.from('appointments').select('name,metadata').eq('id', b.appointment_id).eq('business_id', businessId).maybeSingle()
        : none,
      // The booking is already business-checked; payments.business_id is null on older rows.
      getEntityBalance(db, { bookingId: b.id, totalAmount: Number(b.total_amount) || 0 }),
      db.from('payments').select('id').eq('booking_id', b.id).eq('status', 'success').limit(1),
      db.from('package_redemptions').select('id').eq('booking_id', b.id).eq('business_id', businessId).eq('status', 'active').limit(1),
      b.user_id ? db.from('profiles').select('first_name').eq('id', b.user_id).maybeSingle() : none,
    ]);
    if (serviceRes.error || !balance || historyRes.error || packageRes.error || profileRes.error) return null;
    const item = serviceRes.data as { name?: string; metadata?: Record<string, unknown> | null } | null;
    // Drop-off services skip date and time in the bot and store today + 00:00 as placeholders
    // (scheduling.flow select_date/select_time), so there is no agreed time to show.
    const firstName = (profileRes.data as { first_name?: string } | null)?.first_name || b.guest_name;
    const values = [
      shopNameForHeading(businessName),
      oneLine(b.reference_code, BOOKING_ALERT_PARAM_MAX[1]),
      customerFirstName(firstName),
      oneLine(item?.name, BOOKING_ALERT_PARAM_MAX[3]) || 'see your dashboard',
      item?.metadata?.is_dropoff ? 'see your dashboard' : whenWords(b.date, b.time),
      bookingPaymentWords(b, balance.netPaid, (historyRes.data ?? []).length > 0, (packageRes.data ?? []).length > 0),
    ];
    return values.every(v => v.length > 0) ? values : null;
  } catch {
    return null;
  }
}
