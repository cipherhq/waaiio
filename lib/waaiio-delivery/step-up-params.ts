/**
 * M603: the exact parameters an admin step-up is bound to for Waaiio Delivery changes. The admin app sends these
 * objects to /api/admin/step-up/prepare (hashed there as sha256(stableStringify(params))); the server route passes
 * the same normalised values to the database, which builds the same text and refuses a mismatch as step_up_invalid
 * (private.wd_create_tariff / wd_set_setting / wd_set_city_area / wd_publish_terms).
 *
 * Dependency-free: imported by the Next.js routes and by the Vite admin app.
 * Numbers the database prints as numeric text (distances, coordinates) are fixed-decimal strings here.
 */

/** SQL btrim(text): ASCII spaces only. */
export function trimSpaces(value: string): string {
  return value.replace(/^ +| +$/g, '');
}

export interface TariffInput {
  base_fee_minor: number;
  per_km_minor: number;
  minimum_fee_minor: number;
  maximum_fee_minor: number | null;
  max_distance_km: number;
  rounding_step_minor: number;
  rider_share_bps: number;
  min_rider_pay_minor: number;
}

/** Values as the route sends them to private.wd_create_tariff (distance as one-decimal text). */
export function tariffDbValues(t: TariffInput) {
  return {
    base_fee_minor: t.base_fee_minor, per_km_minor: t.per_km_minor, minimum_fee_minor: t.minimum_fee_minor,
    maximum_fee_minor: t.maximum_fee_minor, max_distance_km: Number(t.max_distance_km).toFixed(1),
    rounding_step_minor: t.rounding_step_minor, rider_share_bps: t.rider_share_bps,
    min_rider_pay_minor: t.min_rider_pay_minor,
  };
}

/** A recorded Owner OK reference, as the database keeps it (empty = none). */
export const ownerOk = (ref: string | null | undefined): string | null => {
  const v = trimSpaces(ref ?? '');
  return v === '' ? null : v;
};

/**
 * Action 'delivery_tariff_create', target = city id. A longer maximum distance than the current version (OL5)
 * needs `ownerOkRef`; the database refuses it otherwise (tariff_refused: owner_ok_required).
 */
export function tariffStepUpParams(t: TariffInput, reason: string, ownerOkRef: string | null = null): Record<string, unknown> {
  return { ...tariffDbValues(t), owner_ok_ref: ownerOk(ownerOkRef), reason: trimSpaces(reason) };
}

/** Action 'delivery_setting_change', target = setting key. `value` is a JSON number or boolean. */
export function settingStepUpParams(value: number | boolean, reason: string, ownerOkRef: string | null): Record<string, unknown> {
  return { owner_ok_ref: ownerOk(ownerOkRef), reason: trimSpaces(reason), value };
}

export interface CityAreaInput { centreLat: number; centreLng: number; radiusKm: number; active: boolean }

/** Values as the route sends them to private.wd_set_city_area (fixed-decimal text). */
/** PostgreSQL prints numeric zero as 0, never -0. */
const fixed = (n: number, digits: number) => {
  const v = Number(n).toFixed(digits);
  return /^-0\.?0*$/.test(v) ? v.slice(1) : v;
};

export function cityAreaDbValues(a: CityAreaInput) {
  return {
    centre_lat: fixed(a.centreLat, 7), centre_lng: fixed(a.centreLng, 7),
    radius_km: fixed(a.radiusKm, 1), active: a.active,
  };
}

/** Action 'delivery_setting_change', target = city id. */
export function cityAreaStepUpParams(a: CityAreaInput, reason: string, ownerOkRef: string | null): Record<string, unknown> {
  return { ...cityAreaDbValues(a), owner_ok_ref: ownerOk(ownerOkRef), reason: trimSpaces(reason) };
}

/** Prohibited items as the database keeps them: trimmed, empty lines dropped, order kept. */
export function termsItems(items: string[]): string[] {
  return items.map(trimSpaces).filter(i => i !== '');
}

/** Action 'delivery_setting_change', target 'shop_terms'. */
export function termsStepUpParams(body: string, items: string[], ownerOkRef: string): Record<string, unknown> {
  return { body: trimSpaces(body), owner_ok_ref: trimSpaces(ownerOkRef), prohibited_items: termsItems(items) };
}

/** Operational setting keys an admin may change (M603 §3). */
export const DELIVERY_SETTING_KEYS = [
  'waaiio_delivery_enabled', 'waaiio_delivery_rider_signup_enabled', 'desk_open_minute', 'desk_close_minute', 'max_goods_value_minor',
  'offer_radius_start_km', 'offer_radius_max_km', 'offer_widen_after_minutes', 'min_rider_age',
  'payout_first_jobs_checked', 'payout_daily_auto_cap_minor', 'bank_change_hold_hours', 'door_wait_minutes',
] as const;
export type DeliverySettingKey = (typeof DELIVERY_SETTING_KEYS)[number];
