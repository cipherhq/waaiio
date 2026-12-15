export const MERCHANT_NOTIFICATION_EVENTS = ['sale', 'payment', 'appointment', 'booking'] as const;
export type MerchantNotificationEvent = typeof MERCHANT_NOTIFICATION_EVENTS[number];
export type MerchantNotificationChannel = 'whatsapp' | 'email';
export const MERCHANT_NOTIFICATION_CONSENT_VERSION = 'merchant-alerts-v1';
export const MERCHANT_NOTIFICATION_TEMPLATE = 'name_waaiio_merchant_alert_v1';
export const MERCHANT_NOTIFICATION_TEMPLATE_LANGUAGE = 'en';
/** Rich new-order alert (Owner approved 2026-12-10); definition in ./order-alert. */
export const ORDER_ALERT_TEMPLATE = 'waaiio_order_alert_v1';
/** Rich confirmed-booking alert (Owner approved 2026-12-15); definition in ./booking-alert. */
export const BOOKING_ALERT_TEMPLATE = 'waaiio_booking_alert_v1';
/** Every template a merchant alert can be sent with (charged-alert counts must include all). */
export const MERCHANT_ALERT_TEMPLATE_NAMES = [MERCHANT_NOTIFICATION_TEMPLATE, ORDER_ALERT_TEMPLATE, BOOKING_ALERT_TEMPLATE] as const;
export function isMerchantNotificationsEnabled(): boolean {
  return process.env.MERCHANT_NOTIFICATIONS_ENABLED === 'true';
}
export interface MerchantNotificationRecipient {
  id: string; business_id: string; label: string;
  channel: MerchantNotificationChannel; address: string;
  events: MerchantNotificationEvent[]; enabled: boolean;
  verified_at: string | null; revoked_at: string | null; created_at: string;
  whatsapp_channel_id: string | null; consent_version: string | null; stopped_at?: string | null;
}
export interface MerchantNotificationDelivery {
  id: string; business_id: string; recipient_id: string;
  channel: MerchantNotificationChannel; address: string;
  whatsapp_channel_id: string | null; event: MerchantNotificationEvent;
  source_table: string; source_id: string; claim_token: string;
  payload: { title: string; reference: string; detail: string };
}
/** #1193: version of the cost notice and agreement wording (W1/W2/W2b) a merchant ticked. */
export const MERCHANT_ALERT_NOTICE_VERSION = 'merchant-alerts-paid-v1';

/** "₦13.00": the exact configured value in the business currency, never minor units (#1193 W1). */
export function formatAlertPrice(minor: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency, currencyDisplay: 'narrowSymbol', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(minor / 100);
  } catch {
    return `${currency} ${(minor / 100).toFixed(2)}`;
  }
}
