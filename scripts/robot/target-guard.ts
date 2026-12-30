/**
 * Live robot target guard for J1 and J2 (#1666 r5 F10, B4).
 *
 * Before a staging journey touches anything it checks:
 * - the target is exactly https://staging.waaiio.com, after the shared staging guard's own checks
 *   (production origins and the production database id are refused there);
 * - the Supabase URL the run was given, if any, is the staging project, never production;
 * - the shop is one of the four shared QA shops: its id is on the fixed list AND its name starts
 *   with "QA " AND both match the same entry. Every other shop, TestBiz included, is refused.
 * Every refusal throws, so the journey fails closed and the run alerts.
 */
import { assertStagingTarget, PRODUCTION_SUPABASE_REF, STAGING_SUPABASE_REF } from '../../e2e/fixtures/staging-guard';
import { QA_SHOPS, type QaShop } from '../qa-shops/shops';

export const ROBOT_STAGING_ORIGIN = 'https://staging.waaiio.com';

export function assertRobotStagingTarget(baseUrl: string): string {
  assertStagingTarget(baseUrl);
  const u = new URL(baseUrl);
  if (u.origin !== ROBOT_STAGING_ORIGIN || (u.pathname !== '/' && u.pathname !== '')) {
    throw new Error('FAIL-CLOSED: the live robot only runs J1 and J2 against https://staging.waaiio.com');
  }
  return ROBOT_STAGING_ORIGIN;
}

export function assertStagingSupabaseUrl(url: string | undefined): void {
  if (!url) return;
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { throw new Error('FAIL-CLOSED: Supabase URL does not parse'); }
  if (host.includes(PRODUCTION_SUPABASE_REF)) throw new Error('FAIL-CLOSED: production database refused');
  if (host !== `${STAGING_SUPABASE_REF}.supabase.co`) throw new Error('FAIL-CLOSED: Supabase URL is not the staging project');
}

/** Returns the QA shop when the business is exactly one of the four; throws otherwise. */
export function assertQaShop(business: { id: string; name: string }): QaShop {
  const shop = Object.values(QA_SHOPS).find(s => s.id === business.id.toLowerCase());
  if (!shop) throw new Error('FAIL-CLOSED: business is not on the QA shop allowlist');
  if (!business.name.startsWith('QA ') || business.name !== shop.name) {
    throw new Error('FAIL-CLOSED: business name does not match its QA shop entry');
  }
  return shop;
}
