import { randomBytes } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getLimitTier } from '@/lib/capabilities/policy';
import { isWithinBusinessHours, type BusinessHours } from '@/lib/bot/business-hours';

/**
 * Waaiio Pay tables (#1757 slice 2a), server-side helpers shared by the table routes.
 */

/**
 * Waaiio Pay tables stay switched off until the Owner switches them on (server-side switch, off by
 * default, the same pattern as WAAIIO_WEB_BANK_ENABLED). Every table route checks it first.
 */
export const tablePayEnabled = () => process.env.WAAIIO_PAY_TABLES_ENABLED === 'true';

/** How long after a table bill is settled the bill route's `?bill=<id>` still shows it ("just settled"). */
export const SETTLED_BILL_WINDOW_MS = 15 * 60_000;

/** What a guest sees for a replaced code or a switched-off table (F10, F11). */
export const TABLE_CODE_GONE = 'This table code is no longer in use. Please ask staff for help.';

/** A table QR token: 144 random bits, URL-safe (S9). M723 checks ^[A-Za-z0-9_-]{22,64}$. */
export function newTableToken(): string {
  return randomBytes(18).toString('base64url');
}

export function isTableToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{22,64}$/.test(value);
}

export interface TableCode {
  businessId: string;
  resourceId: string;
  tableName: string;
  /** The code is the table's current one (not replaced). */
  codeActive: boolean;
  /** The table is switched on (F11). */
  tableOn: boolean;
}

/** The table a QR token points to, or null when no code has that token. */
export async function resolveTableCode(service: SupabaseClient, token: string): Promise<TableCode | null> {
  const { data: code, error } = await service.from('table_codes')
    .select('business_id, seating_resource_id, is_active').eq('token', token).maybeSingle();
  if (error || !code) return null;
  const { data: table } = await service.from('seating_resources')
    .select('id, name, is_active').eq('id', code.seating_resource_id).eq('business_id', code.business_id).maybeSingle();
  if (!table) return null;
  return {
    businessId: code.business_id as string,
    resourceId: table.id as string,
    tableName: table.name as string,
    codeActive: code.is_active === true,
    tableOn: table.is_active !== false,
  };
}

/**
 * Premium, or the 14-day trial (which uses Premium limits), may create table codes and take new table
 * orders (OD7, F30, S8: a tier check, no new capability). Fails closed.
 */
export async function hasTablePlan(service: SupabaseClient, businessId: string): Promise<boolean> {
  const { data, error } = await service.from('businesses')
    .select('subscription_tier, feature_trial_ends_at').eq('id', businessId).maybeSingle();
  if (error || !data) return false;
  return getLimitTier(data.subscription_tier as string | null, data.feature_trial_ends_at as string | null) === 'business';
}

const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

/**
 * Q27 B (Owner, 2027-01-01): when the shop has set business hours, no table order is taken outside
 * them. Owner, 2027-01-02: the saved hours count only while the shop has auto-reply switched on, the
 * same rule the bot uses (bot.service.ts auto-reply checks). The Settings card saves a default week
 * even with auto-reply off, so hours saved with auto-reply off do not close table ordering.
 * A shop with auto-reply off, or no hours set, stays open. A failed read does not close the shop
 * (the web shop has no hours check today; this only adds one where hours are in use).
 */
export async function tableClosedNow(service: SupabaseClient, businessId: string, timezone: string | null): Promise<boolean> {
  const { data, error } = await service.from('whatsapp_config')
    .select('business_hours, auto_reply_enabled').eq('business_id', businessId).maybeSingle();
  if (error || !data) return false;
  if (data.auto_reply_enabled !== true) return false;
  const hours = data.business_hours as BusinessHours | null;
  if (!hours || typeof hours !== 'object') return false;
  const set = WEEKDAYS.some(day => {
    const d = hours[day];
    return !!d && typeof d === 'object';
  });
  if (!set) return false;
  return !isWithinBusinessHours(hours, hours.timezone || timezone || undefined);
}
