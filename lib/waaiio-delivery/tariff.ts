/**
 * Waaiio Delivery tariff arithmetic (requirements r3.1 WD-F7, Owner Q3/Q4). Pure functions, minor units (kobo).
 *
 *   raw   = base + per_km × road_km           (road_km rounded UP to 0.1 km)
 *   price = max(minimum, raw), rounded UP to the step, then min(price, maximum) when a maximum is set
 *   rider = max(minimum rider pay, price × share), rounded DOWN to a whole major unit (100 minor)
 *   beyond max_distance_km → no quote
 *
 * The same formula is in SQL (private.wd_tariff_fee / wd_rider_pay / wd_tariff_problem, M603); the tariff check
 * (Waaiio's per-job share never below zero, AT-1c) runs in both and is tested against both.
 */

export interface Tariff {
  base_fee_minor: number;
  per_km_minor: number;
  minimum_fee_minor: number;
  maximum_fee_minor: number | null;
  max_distance_km: number;
  rounding_step_minor: number;
  rider_share_bps: number;
  min_rider_pay_minor: number;
}

/** Lagos tariff v1 (Owner Q3/Q4, 2026-12-08). Seeded by M603; kept here for tests and the admin form default. */
export const LAGOS_TARIFF_V1: Tariff = {
  base_fee_minor: 80_000,
  per_km_minor: 15_000,
  minimum_fee_minor: 120_000,
  maximum_fee_minor: null,
  max_distance_km: 25,
  rounding_step_minor: 5_000,
  rider_share_bps: 8_000,
  min_rider_pay_minor: 80_000,
};

/** Road distance in metres → tenths of a km, rounded up (WD-F7). */
export function metresToTenthsKm(metres: number): number {
  if (!Number.isFinite(metres) || metres < 0) throw new Error('invalid_distance');
  return Math.ceil(metres / 100);
}

function feeForTenths(t: Tariff, tenths: number): number {
  // base + per_km × tenths / 10, rounded up to a whole minor unit.
  const raw = Math.ceil((t.base_fee_minor * 10 + t.per_km_minor * tenths) / 10);
  const floored = Math.max(t.minimum_fee_minor, raw);
  const stepped = Math.ceil(floored / t.rounding_step_minor) * t.rounding_step_minor;
  return t.maximum_fee_minor === null ? stepped : Math.min(t.maximum_fee_minor, stepped);
}

export function riderPayMinor(t: Tariff, feeMinor: number): number {
  const share = Math.floor((feeMinor * t.rider_share_bps) / 10_000);
  return Math.max(t.min_rider_pay_minor, Math.floor(share / 100) * 100);
}

export type DeliveryPrice =
  | { offered: true; roadTenthsKm: number; feeMinor: number; riderPayMinor: number; waaiioShareMinor: number }
  | { offered: false; reason: 'beyond_max_distance' };

/** Price for a road distance in metres. */
export function priceDelivery(t: Tariff, roadMetres: number): DeliveryPrice {
  const tenths = metresToTenthsKm(roadMetres);
  if (tenths > Math.round(t.max_distance_km * 10)) return { offered: false, reason: 'beyond_max_distance' };
  const fee = feeForTenths(t, tenths);
  const rider = riderPayMinor(t, fee);
  return { offered: true, roadTenthsKm: tenths, feeMinor: fee, riderPayMinor: rider, waaiioShareMinor: fee - rider };
}

/**
 * AT-1c: null when the tariff is acceptable, else why not (same codes as private.wd_tariff_problem).
 * Fees grow with distance and fee − rider pay grows with the fee (share ≤ 100 %), so the lowest fee and the
 * capped fee cover every distance.
 */
export function tariffProblem(t: Partial<Tariff>): string | null {
  const required: (keyof Tariff)[] = ['base_fee_minor', 'per_km_minor', 'minimum_fee_minor', 'max_distance_km',
    'rounding_step_minor', 'rider_share_bps', 'min_rider_pay_minor'];
  for (const k of required) {
    const v = t[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) return 'missing_value';
  }
  const x = t as Tariff;
  const ints: (keyof Tariff)[] = ['base_fee_minor', 'per_km_minor', 'minimum_fee_minor', 'rounding_step_minor',
    'rider_share_bps', 'min_rider_pay_minor'];
  if (ints.some(k => !Number.isInteger(x[k] as number))) return 'missing_value';
  if (x.maximum_fee_minor !== null && x.maximum_fee_minor !== undefined && !Number.isInteger(x.maximum_fee_minor)) return 'missing_value';
  if (x.base_fee_minor < 0 || x.per_km_minor < 0 || x.minimum_fee_minor <= 0 || x.min_rider_pay_minor < 0) return 'negative_value';
  if (x.rounding_step_minor < 1 || x.rounding_step_minor > 100_000) return 'invalid_step';
  if (x.max_distance_km <= 0 || x.max_distance_km > 100 || Math.round(x.max_distance_km * 10) !== x.max_distance_km * 10) {
    return 'invalid_max_distance';
  }
  if (x.rider_share_bps < 0 || x.rider_share_bps > 10_000) return 'invalid_rider_share';
  const max = x.maximum_fee_minor ?? null;
  if (max !== null && max < x.minimum_fee_minor) return 'maximum_below_minimum';
  const full: Tariff = { ...x, maximum_fee_minor: max };
  const low = feeForTenths(full, 0);
  const high = feeForTenths(full, Math.round(x.max_distance_km * 10));
  if (low - riderPayMinor(full, low) < 0 || high - riderPayMinor(full, high) < 0) return 'waaiio_share_negative';
  return null;
}

/** "₦2,300" from 230000 kobo (whole naira; tariffs step in ₦50). */
export function formatNaira(minor: number): string {
  return `₦${(minor / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
}
