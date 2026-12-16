import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import type { createServiceClient } from '@/lib/supabase/service';
import { checkRateLimitAsync } from '@/lib/rate-limit';
import { EnrollmentError, failure, issueInvitation, mutationBody, normalizeAddress, requireEnabled, sharedChannel, uuid } from '@/lib/merchant-notifications/enrollment';
import { isMerchantNotificationsEnabled, MERCHANT_ALERT_NOTICE_VERSION, MERCHANT_ALERT_TEMPLATE_NAMES } from '@/lib/merchant-notifications/types';
import { ownerPhoneProven, readAlertPrice, recordAlertAgreement } from '@/lib/merchant-notifications/agreements';

/**
 * #1193 S9: the only way to switch the owner's paid WhatsApp alerts on or off. The server
 * records the agreement (who ticked, when, notice version, exact price and currency shown);
 * Settings' own whatsapp_config columns never cause a paid send.
 */
export async function GET(request: NextRequest) {
  try {
    uuid(request.nextUrl.searchParams.get('business_id'));
    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, businessIdKey: 'business_id' });
    if (auth instanceof NextResponse) return auth;
    const db = auth.service;
    const businessId = auth.businessId!;
    const enabled = isMerchantNotificationsEnabled();
    const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    const [channel, price, owner, settings, config, user] = await Promise.all([
      enabled ? sharedChannel(db, businessId) : Promise.resolve(null),
      readAlertPrice(db, businessId),
      db.from('merchant_notification_recipients').select('id,address,verified_at,stopped_at,enabled')
        .eq('business_id', businessId).eq('is_owner', true).is('revoked_at', null).maybeSingle(),
      db.from('merchant_alert_settings').select('paused_at').eq('business_id', businessId).maybeSingle(),
      db.from('whatsapp_config').select('notify_whatsapp_enabled, notify_whatsapp_phone').eq('business_id', businessId).maybeSingle(),
      db.auth.admin.getUserById(auth.user.id),
    ]);
    const agreement = owner.data ? (await db.from('merchant_alert_agreements')
      .select('id,price_minor,currency,agreed_at').eq('business_id', businessId).eq('address', owner.data.address).is('revoked_at', null).maybeSingle()).data : null;
    // F13 / W9: alerts this month, amount charged for them, current balance.
    const [sent, charged, balance, activeWhatsApp] = await Promise.all([
      db.from('merchant_notification_deliveries').select('id', { count: 'exact', head: true })
        .eq('business_id', businessId).eq('channel', 'whatsapp').eq('state', 'accepted').gte('accepted_at', monthStart),
      sumChargedAlerts(db, businessId, monthStart),
      price ? db.from('messaging_allowances').select('remaining_minor, expires_at').eq('business_id', businessId).eq('currency_code', price.currency) : Promise.resolve({ data: [] }),
      // Q18: any WhatsApp number (owner or staff) with an active agreement can be switched off.
      db.from('merchant_alert_agreements').select('id', { count: 'exact', head: true }).eq('business_id', businessId).is('revoked_at', null),
    ]);
    const now = Date.now();
    const balanceMinor = ((balance.data || []) as Array<{ remaining_minor: number; expires_at: string | null }>)
      .filter(a => !a.expires_at || Date.parse(a.expires_at) > now).reduce((sum, a) => sum + Math.max(0, Number(a.remaining_minor) || 0), 0);
    const priceChange = agreement && price && agreement.currency === price.currency && agreement.price_minor !== price.cost_minor
      ? { direction: price.cost_minor > agreement.price_minor ? 'up' : 'down', old_minor: agreement.price_minor, new_minor: price.cost_minor }
      : null;
    const authUser = user.data?.user;
    const legacy = config.data?.notify_whatsapp_enabled && config.data.notify_whatsapp_phone && !agreement
      ? { number: config.data.notify_whatsapp_phone as string } : null;
    return NextResponse.json({
      enabled, available: enabled && !!channel && !!price,
      price, notice_version: MERCHANT_ALERT_NOTICE_VERSION,
      paused: !!settings.data?.paused_at,
      owner: owner.data ? { id: owner.data.id, address: owner.data.address, confirmed: !!owner.data.verified_at, stopped: !!owner.data.stopped_at } : null,
      agreement: agreement ? { price_minor: agreement.price_minor, currency: agreement.currency, agreed_at: agreement.agreed_at } : null,
      price_change: priceChange,
      // F13: delivered alerts are the charged ones while billing is on; with billing off nothing is
      // charged, so the count falls back to alerts the provider accepted.
      stats: { sent_this_month: price?.gate_on ? charged.count : (sent.count ?? 0), charged_minor: charged.total, balance_minor: balanceMinor },
      active_whatsapp_numbers: activeWhatsApp.count ?? 0,
      legacy,
      default_number: authUser?.phone && authUser.phone_confirmed_at ? `+${authUser.phone.replace(/\D/g, '')}` : null,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return failure(error); }
}

export async function POST(request: NextRequest) {
  try {
    const body = await mutationBody(request);
    uuid(body.business_id);
    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, businessIdKey: 'business_id', body });
    if (auth instanceof NextResponse) return auth;
    const businessId = auth.businessId!;

    if (body.action === 'off') {
      // F16: always allowed, even while the rollout flag is off.
      const { error } = await auth.service.rpc('svc_merchant_alerts_off', { p_business_id: businessId });
      if (error) throw error;
      return NextResponse.json({ off: true });
    }
    if (body.action === 'resume') {
      // Q18 = A: switching back on resumes every number whose agreement is still recorded (a
      // business with staff numbers only has no owner tick to give). Prices are re-checked at send.
      requireEnabled();
      const { error } = await auth.service.from('merchant_alert_settings').update({ paused_at: null, updated_at: new Date().toISOString() }).eq('business_id', businessId);
      if (error) throw error;
      return NextResponse.json({ resumed: true });
    }
    if (body.action !== 'on') throw new EnrollmentError('Unknown action.');
    requireEnabled();
    if (!(await checkRateLimitAsync(`merchant-alert-agree:${auth.user.id}`, 20, 3600000)).allowed) {
      throw new EnrollmentError('Too many attempts. Please try again later.', 429);
    }
    const address = normalizeAddress('whatsapp', body.number);
    const proven = await ownerPhoneProven(auth.service, auth.user.id, address);
    const result = await recordAlertAgreement(auth.service, {
      businessId, userId: auth.user.id, address, kind: 'own', agreed: body.agreed,
      priceMinor: body.price_minor, currency: body.currency, ownerProven: proven,
    });
    const invitation = result.needs_link && result.recipient_id
      ? await issueInvitation(auth.service, businessId, result.recipient_id as string)
      : null;
    return NextResponse.json({ on: true, confirmed: !result.needs_link, first_opt_in: !!result.first_opt_in, invitation },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return failure(error); }
}

/** Count and sum of charged (delivered) alert attempts this month, paging past the API row limit (F13 / W9). */
async function sumChargedAlerts(db: ReturnType<typeof createServiceClient>, businessId: string, since: string): Promise<{ count: number; total: number }> {
  const page = 1000;
  let total = 0;
  let count = 0;
  for (let from = 0; ; from += page) {
    const { data, error } = await db.from('message_send_attempts').select('estimated_cost_minor')
      .eq('business_id', businessId).in('template_name', [...MERCHANT_ALERT_TEMPLATE_NAMES]).eq('financial_disposition', 'charged')
      .gte('created_at', since).order('id').range(from, from + page - 1);
    if (error) throw error;
    const rows = (data || []) as Array<{ estimated_cost_minor: number | null }>;
    total += rows.reduce((sum, a) => sum + (Number(a.estimated_cost_minor) || 0), 0);
    count += rows.length;
    if (rows.length < page) return { count, total };
  }
}
