import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { checkRateLimitAsync } from '@/lib/rate-limit';
import { EnrollmentError, failure, issueInvitation, mutationBody, normalizeAddress, requireEnabled, sharedChannel, uuid } from '@/lib/merchant-notifications/enrollment';
import { isMerchantNotificationsEnabled, MERCHANT_ALERT_NOTICE_VERSION } from '@/lib/merchant-notifications/types';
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
    const businessId = auth.businessId!;
    const enabled = isMerchantNotificationsEnabled();
    const channel = enabled ? await sharedChannel(auth.service, businessId) : null;
    const price = await readAlertPrice(auth.service, businessId);
    const owner = await auth.service.from('merchant_notification_recipients')
      .select('id,address,verified_at,stopped_at,enabled').eq('business_id', businessId).eq('is_owner', true).is('revoked_at', null).maybeSingle();
    const agreement = owner.data ? await auth.service.from('merchant_alert_agreements')
      .select('price_minor,currency,agreed_at,notice_version').eq('business_id', businessId).eq('address', owner.data.address).is('revoked_at', null).maybeSingle() : null;
    return NextResponse.json({
      enabled, available: enabled && !!channel && !!price,
      price, notice_version: MERCHANT_ALERT_NOTICE_VERSION,
      owner: owner.data ? { address: owner.data.address, confirmed: !!owner.data.verified_at, stopped: !!owner.data.stopped_at } : null,
      agreement: agreement?.data ?? null,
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
