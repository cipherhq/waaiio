/**
 * Request guard for the live robot's staging journeys (J2 now, J1 later) (#1666 r5 F10, B4).
 *
 * The shared staging QA guard (e2e/fixtures/staging-guard.ts installRequestGuard) allows only the
 * staging site and the staging database, so it would stop Stripe's hosted test checkout. J2 must pay
 * there, so it uses this guard instead:
 * - any request (even a read) to production Waaiio (waaiio.com, www and every other *.waaiio.com
 *   host but staging) or to the production database is aborted and recorded: the test then fails;
 * - the staging site, the staging database and Stripe's own hosts are allowed;
 * - any other host may be read, never written to (a non-GET there is aborted, not recorded).
 * Unparseable URLs are aborted on a write. data: and blob: URLs are allowed.
 */
import { PRODUCTION_SUPABASE_REF, STAGING_SUPABASE_REF } from '../../e2e/fixtures/staging-guard';
import { ROBOT_STAGING_ORIGIN } from './target-guard';

export type StagingDecision = 'allow' | 'abort' | 'abort-production';

const STAGING_HOST = new URL(ROBOT_STAGING_ORIGIN).hostname;
const STAGING_DB_HOST = `${STAGING_SUPABASE_REF}.supabase.co`;

function isStripeHost(h: string): boolean {
  return h === 'stripe.com' || h.endsWith('.stripe.com') || h === 'stripe.network' || h.endsWith('.stripe.network');
}

export function isProductionHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h.includes(PRODUCTION_SUPABASE_REF)) return true;
  return (h === 'waaiio.com' || h.endsWith('.waaiio.com')) && h !== STAGING_HOST;
}

export function decideStagingRequest(method: string, rawUrl: string): StagingDecision {
  const write = !['GET', 'HEAD'].includes(method.toUpperCase());
  let url: URL;
  try { url = new URL(rawUrl); } catch { return write ? 'abort' : 'allow'; }
  if (url.protocol === 'data:' || url.protocol === 'blob:') return 'allow';
  const h = url.hostname.toLowerCase();
  if (isProductionHost(h)) return 'abort-production';
  if (url.origin === ROBOT_STAGING_ORIGIN || h === STAGING_DB_HOST || (url.protocol === 'https:' && isStripeHost(h))) return 'allow';
  return write ? 'abort' : 'allow';
}
