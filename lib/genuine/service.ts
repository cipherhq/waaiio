import type { SupabaseClient } from '@supabase/supabase-js';
import type { VerifyAccess } from './types';

export const VERIFY_IMPORTS = 'genuine-imports';
export const VERIFY_EXPORTS = 'genuine-exports';
export { MAX_BATCH_ROWS, MAX_IMPORT_BYTES } from './limits';

// Deployment readiness requires the separate maintenance configuration
// before creating obligations. The durable M649 rollout is independently
// checked by the server; these flags alone never enable Verify.
export function verifyMaintenanceEnabled(): boolean {
  return process.env.WAAIIO_VERIFY_MAINTENANCE_ENABLED === 'true';
}

export function verifyRolloutEnabled(): boolean {
  return process.env.WAAIIO_VERIFY_ENABLED === 'true' && verifyMaintenanceEnabled();
}

export const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export class VerifyServiceError extends Error {
  constructor(readonly code: string) {
    super('Verify service operation unavailable');
  }
}

export async function verifyRpc<T>(
  service: SupabaseClient, name: string, args: Record<string, unknown> = {}, version: 645 | 646 | 649 | 655 | 656 = 645,
): Promise<T> {
  const { data, error } = await service.rpc('svc_genuine_' + name + '_' + version, args);
  if (error) throw new VerifyServiceError(error.code ?? 'unavailable');
  return data as T;
}

export async function verifyDurableRolloutEnabled(service: SupabaseClient): Promise<boolean> {
  return await verifyRpc<boolean>(service, 'rollout', {}, 649) === true;
}

export async function getVerifyAccess(service: SupabaseClient, businessId: string, actor: string): Promise<VerifyAccess | null> {
  if (!verifyRolloutEnabled() || !await verifyDurableRolloutEnabled(service)) return null;
  return verifyRpc<VerifyAccess | null>(service, 'access', { p_business_id: businessId, p_actor: actor });
}

export function importPath(businessId: string, batchId: string): string {
  if (!isUuid(businessId) || !isUuid(batchId)) throw new Error('Invalid Verify resource');
  return businessId + '/' + batchId + '/source.csv';
}

export function exportPath(businessId: string, exportId: string): string {
  if (!isUuid(businessId) || !isUuid(exportId)) throw new Error('Invalid Verify resource');
  return businessId + '/' + exportId + '/codes.csv';
}

export function productLineArgs(body: Record<string, unknown>): Record<string, unknown> {
  function text(value: unknown, max: number, required = false): string | null {
    if (value == null || value === '') {
      if (required) throw new Error('Product name is required');
      return null;
    }
    if (typeof value !== 'string' || !value.trim() || value.length > max || /[\r\n\0]/.test(value)) {
      throw new Error('Invalid product details');
    }
    return value;
  }
  function date(value: unknown): string | null {
    if (value == null || value === '') return null;
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) throw new Error('Invalid date');
    const d = new Date(value + 'T00:00:00Z');
    if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== value) throw new Error('Invalid date');
    return value;
  }
  let bestBefore = body.best_before;
  const precision = bestBefore == null || bestBefore === '' ? null : body.best_before_precision;
  if (precision === 'month') {
    if (typeof bestBefore !== 'string' || !/^\d{4}-\d{2}$/.test(bestBefore) || bestBefore.startsWith('0000')) throw new Error('Invalid best-before month');
    const [year, month] = bestBefore.split('-').map(Number);
    if (month < 1 || month > 12) throw new Error('Invalid best-before month');
    // ISO date validation uses a real year, including years 0001–0099.
    const monthEnd = new Date(bestBefore + '-01T00:00:00Z');
    monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
    bestBefore = String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-' + String(monthEnd.getUTCDate()).padStart(2, '0');
  } else if (precision !== 'day' && precision !== null) {
    throw new Error('Select best-before date precision');
  }
  const threshold = body.flag_threshold == null || body.flag_threshold === '' ? null : body.flag_threshold;
  if (threshold !== null && (typeof threshold !== 'number' || !Number.isInteger(threshold) || threshold < 2 || threshold > 1000)) throw new Error('Threshold must be from 2 to 1000');
  if (body.code_placement !== 'hidden' && body.code_placement !== 'visible') throw new Error('Select code placement');
  if (typeof body.age_check !== 'boolean') throw new Error('Select age-check requirement');
  return {
    p_name: text(body.product_name, 120, true), p_batch: text(body.batch_label, 60),
    p_made_on: date(body.made_on), p_made_at: text(body.made_at, 120),
    p_best_before: date(bestBefore), p_precision: precision, p_note: text(body.note, 300),
    p_placement: body.code_placement, p_threshold: threshold, p_age: body.age_check,
  };
}
