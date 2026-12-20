import { createHash, randomBytes, randomInt } from 'node:crypto';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { isStagingWhatsAppRouting, loadStagingDesignatedChannel } from '@/lib/channels/staging-whatsapp-routing';
import { loadPreferredSharedChannel } from '@/lib/channels/shared-routing-priority';
import { sendEmail } from '@/lib/email/client';
import { MERCHANT_NOTIFICATION_EVENTS, isMerchantNotificationsEnabled } from './types';
import { ALERT_CODE_ALPHABET, ALERT_CODE_LENGTH, alertConfirmationText } from '@/lib/whatsapp/prefill-messages';
import { wrap } from '@/lib/email/layout';

type Database = ReturnType<typeof createServiceClient>;
export const RECIPIENT_FIELDS = 'id,business_id,label,channel,address,events,enabled,verified_at,revoked_at,created_at,whatsapp_channel_id,stopped_at,is_owner';
export class EnrollmentError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}
export function failure(error: unknown) {
  return NextResponse.json({ error: error instanceof EnrollmentError ? error.message : 'Notification settings are temporarily unavailable.' }, { status: error instanceof EnrollmentError ? error.status : 503 });
}
export function requireEnabled() {
  if (!isMerchantNotificationsEnabled()) throw new EnrollmentError('Business notification setup is not enabled yet.', 503);
}
export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new EnrollmentError('A valid identifier is required.');
  return value;
}
export async function mutationBody(request: NextRequest): Promise<Record<string, unknown>> {
  const origin = request.headers.get('origin');
  if (origin && origin !== request.nextUrl.origin) throw new EnrollmentError('Cross-origin request rejected.', 403);
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new EnrollmentError('JSON is required.', 415);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new EnrollmentError('Invalid request.');
  return body;
}
export function normalizeAddress(channel: unknown, address: unknown): string {
  if (typeof address !== 'string' || address.length > 254) throw new EnrollmentError('Enter a valid destination.');
  if (channel === 'email') {
    const email = address.trim().toLowerCase();
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) throw new EnrollmentError('Enter a valid email address.');
    return email;
  }
  if (channel !== 'whatsapp' || !address.trim().startsWith('+')) throw new EnrollmentError('Use an international phone number beginning with +.');
  const phone = parsePhoneNumberFromString(address.trim());
  if (!phone?.isValid()) throw new EnrollmentError('Enter a valid international phone number.');
  return phone.number;
}
export function validateEvents(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.some(event => !MERCHANT_NOTIFICATION_EVENTS.includes(event))) throw new EnrollmentError('Choose valid notification events.');
  return [...new Set(value)];
}
export function validateLabel(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80 || /[\x00-\x1f]/.test(value)) throw new EnrollmentError('Enter a label of 1–80 characters.');
  return value.trim();
}
export const hashInvitation = (token: string) => createHash('sha256').update(token).digest('hex');
/**
 * Short WhatsApp confirmation code (Owner decision 2026-11-29). Safe to be short because
 * consume_merchant_notification_invitation (M511) only accepts it from the invited number on the
 * invited channel within 48 hours. Email links keep the 43-character bearer token.
 */
export function newAlertCode(): string {
  let code = '';
  for (let i = 0; i < ALERT_CODE_LENGTH; i++) code += ALERT_CODE_ALPHABET[randomInt(ALERT_CODE_ALPHABET.length)];
  return code;
}
const ALERT_CODE_ATTEMPTS = 5;
export function validToken(value: unknown): value is string { return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value); }
export function missingSchema(error: { code?: string } | null) { return !!error && ['42P01','PGRST205','PGRST202'].includes(error.code || ''); }
export async function sharedChannel(db: Database, businessId: string) {
  const { data: business, error } = await db.from('businesses').select('country_code,assigned_channel_id,whatsapp_channel_id').eq('id', businessId).maybeSingle();
  if (error || !business?.country_code) return null;
  const channelId = business.assigned_channel_id || business.whatsapp_channel_id;
  let assignedSharedId: string | undefined;
  if (channelId) {
    const assigned = await db.from('whatsapp_channels').select('id,channel_type,business_id').eq('id',channelId).maybeSingle();
    if (assigned.error || !assigned.data) return null;
    if (assigned.data.channel_type === 'shared') assignedSharedId = channelId;
    else if (assigned.data.channel_type !== 'dedicated' || assigned.data.business_id !== businessId) return null;
    // A business-owned dedicated transport does not replace platform alert transport.
  }
  // Staging: platform alerts go only through the designated shared number.
  if (isStagingWhatsAppRouting()) {
    const designated = await loadStagingDesignatedChannel(db);
    if (!designated || (assignedSharedId && assignedSharedId !== designated.id)) return null;
    return designated.provider === 'meta_cloud' && designated.phone_number_id && designated.phone_number
      ? { id: designated.id, phone_number: designated.phone_number, phone_number_id: designated.phone_number_id }
      : null;
  }
  if (!assignedSharedId && business.country_code === 'NG') {
    const result = await loadPreferredSharedChannel(db, business.country_code);
    const channel = result.data;
    return channel ? { id: channel.id, phone_number: channel.phone_number!, phone_number_id: channel.phone_number_id! } : null;
  }
  let query = db.from('whatsapp_channels').select('id,phone_number,phone_number_id').eq('country_code', business.country_code).eq('channel_type', 'shared').eq('provider','meta_cloud').eq('is_active',true);
  if (assignedSharedId) query = query.eq('id', assignedSharedId);
  // Legacy/dedicated businesses retain unique shared fallback, never arbitrary spillover.
  const result = await query.maybeSingle();
  return !result.error && result.data?.phone_number_id && result.data.phone_number ? result.data : null;
}
function confirmationOrigin(): string {
  // Server configuration only: never route bearer tokens using request headers.
  const configured = process.env.NEXT_PUBLIC_APP_URL ?? 'https://www.waaiio.com';
  let url: URL;
  try { url = new URL(configured); }
  catch { throw new EnrollmentError('Email confirmation origin is not configured correctly.',503); }
  const hosts = ['www.waaiio.com', 'waaiio.com', 'staging.waaiio.com', 'waaiiostaging-bajides-projects.vercel.app',
    'waaiiostaging-git-codex-merchant-notifications-bajides-projects.vercel.app'];
  if (url.protocol !== 'https:' || !hosts.includes(url.hostname) || url.username || url.password
    || url.port || url.pathname !== '/' || url.search || url.hash) {
    throw new EnrollmentError('Email confirmation origin is not configured correctly.',503);
  }
  return url.origin;
}
export async function issueInvitation(db: Database, businessId: string, recipientId: string) {
  requireEnabled();
  const { data: recipient, error } = await db.from('merchant_notification_recipients').select(RECIPIENT_FIELDS).eq('id',recipientId).eq('business_id',businessId).is('revoked_at',null).maybeSingle();
  if (error) throw error;
  if (!recipient || !recipient.enabled) throw new EnrollmentError('Enabled recipient not found.',404);
  const channel = recipient.channel === 'whatsapp' ? await sharedChannel(db,businessId) : null;
  if (recipient.channel === 'whatsapp' && !channel) throw new EnrollmentError('WhatsApp notifications are not ready for this business.',503);
  if (recipient.channel === 'email' && !process.env.RESEND_API_KEY) throw new EnrollmentError('Email notifications are not configured.',503);
  const business = await db.from('businesses').select('name').eq('id', businessId).maybeSingle();
  if (business.error || !business.data?.name) throw new EnrollmentError('Business details are unavailable.',503);
  // Cut by code point: a split emoji (lone surrogate) would make encodeURIComponent throw.
  const businessName = Array.from(String(business.data.name).replace(/[\x00-\x1f]/g,' ')).slice(0,120).join('');
  const escapedName = businessName.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
  const emailOrigin = recipient.channel === 'email' ? confirmationOrigin() : null;
  // token_hash is UNIQUE across all invitations, so a short code that was used before fails with
  // 23505. The whole RPC then rolls back (no rate-limit row, no replaced invitation); try a fresh code.
  const issue = (candidate: string) => db.rpc('issue_merchant_notification_invitation', {p_recipient_id:recipientId,p_business_id:businessId,p_token_hash:hashInvitation(candidate),p_channel_id:channel?.id || null});
  let token = channel ? newAlertCode() : randomBytes(32).toString('base64url');
  let issued = await issue(token);
  for (let attempt = 1; channel && issued.error?.code === '23505' && attempt < ALERT_CODE_ATTEMPTS; attempt++) {
    token = newAlertCode();
    issued = await issue(token);
  }
  if (issued.error) throw issued.error;
  if (!issued.data?.issued) throw new EnrollmentError('Please wait before sending another confirmation.',429);
  if (channel) return { url:`https://wa.me/${channel.phone_number.replace(/\D/g,'')}?text=${encodeURIComponent(alertConfirmationText(businessName, token))}`, expires_at:issued.data.expires_at };
  const url = `${emailOrigin}/notifications/confirm#token=${token}`;
  const sent = await sendEmail({to:recipient.address,subject:'Confirm Waaiio business notifications',html:wrap(`<p>You have been invited to receive sale, payment, appointment or booking notifications for <strong>${escapedName}</strong> on Waaiio.</p><p>Confirm only if you want these notifications.</p><p><a href="${url}">Review and confirm notifications</a></p><p>This link expires in 48 hours. If you did not expect this invitation, ignore it.</p>`,{whyLine:'invited'}),noRetry:true});
  if (!sent.success || !('id' in sent) || !sent.id) throw new EnrollmentError('Confirmation email was not accepted. Please try again later.',503);
  return {sent:true,expires_at:issued.data.expires_at};
}
