/**
 * Fixed field lists for the read-only admin staff routes (admin redesign S12d).
 * Shared by app/api/admin/bookings/route.ts and the schema test
 * (lib/__tests__/admin-staff-read-columns.pg.test.ts). Never `*`.
 */
export const ADMIN_BOOKING_FIELDS =
  'id,business_id,user_id,service_id,date,time,party_size,status,flow_type,total_amount,deposit_amount,deposit_status,guest_name,guest_phone,staff_name,reference_code,channel,notes,special_requests,created_at,updated_at';
export const ADMIN_STAY_FIELDS =
  'id,business_id,user_id,check_in,check_out,nights,guests,status,total_amount,deposit_amount,deposit_status,guest_name,guest_phone,reference_code,channel,notes,special_requests,created_at,updated_at';
export const ADMIN_BUSINESS_LOOKUP_FIELDS = 'id,name,category,country_code';
export const ADMIN_PROFILE_LOOKUP_FIELDS = 'id,first_name,last_name,email';
export const ADMIN_SERVICE_LOOKUP_FIELDS = 'id,name';
export const ADMIN_COUNTRY_LOOKUP_FIELDS = 'code,currency_code';

/**
 * Accounts for support and operations (F29; Owner D3 "Yes, as listed"):
 * the list and panel fields only. No payout mode, payout limit, channel,
 * custom fee, payment channels, suspension, city or owner sign-in email.
 */
export const ADMIN_ACCOUNT_FIELDS =
  'id,name,slug,bot_code,category,flow_type,country_code,subscription_tier,status,phone,email,verification_level,verification_status,created_at';
/** Per-currency totals for one account: payments (collections, refunds, and each fee's currency). */
export const ADMIN_ACCOUNT_PAYMENT_TOTAL_FIELDS = 'id,amount,refund_amount,currency,status';
/** Per-currency totals for one account: Waaiio and provider fees (fee rows not refunded). */
export const ADMIN_ACCOUNT_FEE_TOTAL_FIELDS = 'id,payment_id,fee_total,gateway_fee';
