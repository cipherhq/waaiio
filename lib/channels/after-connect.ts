/**
 * The steps after a shop's own number is connected, shared by a first connect (Facebook callback) and a connect
 * again after leaving (own-number-again), so both leave the shop in the same state. Server only.
 *
 * Each step may fail without undoing the connect, and never throws: paid allowance, WhatsApp business profile,
 * message templates.
 */
import { createServiceClient } from '@/lib/supabase/service';
import { MetaCloudService } from '@/lib/channels/meta-cloud';
import type { OrderProvisionScope } from '@/lib/channels/order-status-provision';
import { logger } from '@/lib/logger';
import { lookupBusinessWhiteLabel } from '@/lib/whitelabel-lookup';

type Db = ReturnType<typeof createServiceClient>;
export interface ConnectedShop { id: string; name: string; address: string | null }
export interface ConnectedNumber { wabaId: string; phoneId: string; token: string }

export async function readyConnectedNumber(db: Db, shop: ConnectedShop, n: ConnectedNumber, orderScope: Omit<OrderProvisionScope, 'db' | 'businessId' | 'wabaId' | 'phoneId' | 'token'>): Promise<void> {
  try {
    await db.rpc('reconcile_paid_allowance', { p_business_id: shop.id });
  } catch (reconcileErr) {
    logger.warn('[FB-CALLBACK] Paid allowance reconciliation (non-fatal):', reconcileErr);
  }

  try {
    // White-label shops never show Waaiio in their WhatsApp profile (Owner 2027-01-01).
    const whiteLabel = await lookupBusinessWhiteLabel(db, { businessId: shop.id });
    await new MetaCloudService({ accessToken: n.token, phoneNumberId: n.phoneId, wabaId: n.wabaId }).setBusinessProfile({
      about: whiteLabel ? shop.name : `${shop.name} — powered by Waaiio`,
      description: `Book appointments, make payments, and more — all on WhatsApp.`,
      address: shop.address || undefined,
      websites: [process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'],
    });
    logger.debug('[FB-CALLBACK] Business profile set');
  } catch {
    logger.error('[FB-CALLBACK] Business profile warning');
  }

  try {
    const { provisionTemplates } = await import('@/lib/channels/provision-templates');
    await provisionTemplates(n.wabaId, n.token, { kind: 'dedicated', scope: { ...orderScope, db, businessId: shop.id, ...n } });
    logger.debug('[FB-CALLBACK] Templates provisioned');
  } catch {
    logger.error('[FB-CALLBACK] Template provisioning warning');
  }
}
