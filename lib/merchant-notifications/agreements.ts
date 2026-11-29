import type { createServiceClient } from '@/lib/supabase/service';
import { EnrollmentError, sharedChannel } from './enrollment';
import { MERCHANT_ALERT_NOTICE_VERSION } from './types';

type Database = ReturnType<typeof createServiceClient>;

/** #1193 W8 and W13 (proposed wording approved with the F section). */
export const BOT_NUMBER_ERROR = "This is a WhatsApp bot number. Alerts can't be sent to it. Use your personal number or a staff member's number.";
export const ALERTS_UNAVAILABLE = "WhatsApp alerts aren't available for your business right now. You'll keep getting alerts by email.";

export interface AlertPrice { cost_minor: number; currency: string; config_version_id: string; gate_on: boolean }

/** The live per-alert price, resolved in SQL exactly as billing resolves it (F5, S4). */
export async function readAlertPrice(db: Database, businessId: string): Promise<AlertPrice | null> {
  const { data, error } = await db.rpc('svc_merchant_alert_price', { p_business_id: businessId });
  if (error) throw error;
  return data?.available ? (data as AlertPrice) : null;
}

/**
 * Q2 = A: the owner's number counts as proven when it is the phone on their sign-in account
 * and Waaiio confirmed it (auth phone_confirmed_at, set by the WhatsApp sign-in code). Never
 * user_metadata or profiles.phone, which the user can edit.
 */
export async function ownerPhoneProven(db: Database, userId: string, address: string): Promise<boolean> {
  const { data, error } = await db.auth.admin.getUserById(userId);
  if (error || !data?.user?.phone || !data.user.phone_confirmed_at) return false;
  return data.user.phone.replace(/\D/g, '') === address.replace(/\D/g, '');
}

/**
 * Records a tick (W2 own number, W2b another number) after the route's ownership check.
 * The server refuses: no tick, a bot number (W8), no shared Waaiio number (W13), and a price
 * that is not the live price (the merchant must see and agree to the exact price, S9).
 */
export async function recordAlertAgreement(db: Database, input: {
  businessId: string; userId: string; address: string; kind: 'own' | 'other';
  agreed: unknown; priceMinor: unknown; currency: unknown; ownerProven?: boolean;
}): Promise<Record<string, unknown>> {
  if (input.agreed !== true) throw new EnrollmentError('Tick the box to agree to the alert price first.');
  if (!Number.isSafeInteger(input.priceMinor) || (input.priceMinor as number) < 0 || typeof input.currency !== 'string' || !/^[A-Z]{3}$/.test(input.currency)) {
    throw new EnrollmentError('The alert price is missing. Reload the page and try again.');
  }
  const channel = await sharedChannel(db, input.businessId);
  if (!channel) throw new EnrollmentError(ALERTS_UNAVAILABLE, 503);
  const { data, error } = await db.rpc('svc_record_merchant_alert_agreement', {
    p_business_id: input.businessId, p_user_id: input.userId, p_address: input.address, p_kind: input.kind,
    p_notice_version: MERCHANT_ALERT_NOTICE_VERSION, p_price_minor: input.priceMinor, p_currency: input.currency,
    p_channel_id: channel.id, p_owner_proven: input.kind === 'own' && input.ownerProven === true,
  });
  if (error) throw error;
  if (data?.recorded === true) return data as Record<string, unknown>;
  switch (data?.reason) {
    case 'bot_number': throw new EnrollmentError(BOT_NUMBER_ERROR);
    case 'price_changed': throw new EnrollmentError('The alert price has changed. Check the new price and tick again.', 409);
    case 'channel_unavailable': case 'price_unavailable': throw new EnrollmentError(ALERTS_UNAVAILABLE, 503);
    case 'not_owner': throw new EnrollmentError('Only the business owner can do this.', 403);
    default: throw new EnrollmentError('WhatsApp alerts could not be switched on. Please try again.', 503);
  }
}

export { formatAlertPrice } from './types';
