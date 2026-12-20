/**
 * Own number S7: the owner leaves their own WhatsApp number and the shop goes back to Waaiio's shared number
 * (M596 own_number_leave, with the emailed code of M568). Server only.
 *
 * The database decides everything under lock (owner, session, code, the shop's one own number, the shared number
 * it goes back to) and records the leave in own_number_audit. This file reads what the leave screen shows, calls
 * it, and then tells the owner by email (W12) at the proved notice address and the account email. Leaving is
 * never stopped by the switch.
 */
import type { createServiceClient } from '@/lib/supabase/service';
import { escapeHtml, PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/auth/signin-pause-notice';
import { ownChannel, ownNumberDbCode, type OwnNumberCode } from '@/lib/channels/own-number-connect';
import { noticeEmailAccepted, within } from '@/lib/channels/own-number-notice';
import { reportFailure } from '@/lib/observability/report-failure';
import { eligibleRankedSharedChannel, SHARED_ROUTING_COLUMNS } from '@/lib/channels/shared-routing-priority';

type Db = ReturnType<typeof createServiceClient>;
interface Who { ownerId: string; sessionId: string; businessId: string }

/** W12, Owner-approved 2026-12-08. */
export const LEFT_EMAIL_SUBJECT = 'You stopped using your own WhatsApp number';
export const leftEmailHtml = (shop: string, number: string) => {
  const n = escapeHtml(number);
  return `<p>${escapeHtml(shop)} now uses Waaiio’s shared WhatsApp number instead of ${n}. ` +
    `Receipts for payments already started will still be sent from ${n} for 30 days. ` +
    'If you didn’t do this, contact Waaiio support now.</p>';
};

const EMAIL_LIMIT_MS = 8_000;
const plus = (digits: string) => `+${digits.replace(/\D/g, '')}`;

export interface LeaveSummary { channel_id: string; number: string; recipients: number; shared_available: boolean }

/** What the leave screen shows. Null when the shop has no one own number. Throws when unreadable. */
export async function leaveSummary(db: Db, businessId: string): Promise<LeaveSummary | null> {
  const channel = await ownChannel(db, businessId);
  if (!channel?.phone_number) return null;
  const [shop, broadcasts] = await Promise.all([
    db.from('businesses').select('country_code').eq('id', businessId).maybeSingle(),
    db.from('business_broadcasts').select('status, recipient_count, phones, sent_count, failed_count')
      .eq('business_id', businessId).in('status', ['scheduled', 'sending']),
  ]);
  if (shop.error || !shop.data || broadcasts.error) throw new Error('leave summary could not be read');
  // The same count the leave records (M596 private.own_number_retire).
  const recipients = broadcasts.data.reduce((sum, b) => sum + (b.status === 'scheduled' ? Number(b.recipient_count) || 0
    : Math.max((b.phones?.length ?? 0) - (b.sent_count ?? 0) - (b.failed_count ?? 0), 0)), 0);
  // The sign-up rule the leave uses (M507; GH falls back to NG). The database checks again under lock.
  const countries = shop.data.country_code === 'GH' ? ['GH', 'NG'] : [shop.data.country_code];
  const shared = await db.from('whatsapp_channels').select(SHARED_ROUTING_COLUMNS).eq('channel_type', 'shared').eq('is_active', true)
    .eq('connection_status', 'active').is('business_id', null).in('country_code', countries);
  if (shared.error) throw new Error('leave summary could not be read');
  return { channel_id: channel.id, number: plus(channel.phone_number), recipients, shared_available: shared.data.some(eligibleRankedSharedChannel) };
}

export type LeaveResult = { ok: true; transfers: number; recipients: number } | { refused: OwnNumberCode };

export async function leaveOwnNumber(db: Db, who: Who, channelId: string, stepUpId: string, accountEmail: string | null | undefined): Promise<LeaveResult> {
  // Read first: the leave clears the digits.
  const [channel, shop] = await Promise.all([
    db.from('whatsapp_channels').select('phone_number').eq('id', channelId).eq('business_id', who.businessId).maybeSingle(),
    db.from('businesses').select('name').eq('id', who.businessId).maybeSingle(),
  ]);
  if (channel.error || shop.error) return { refused: 'failed' };
  const { data, error } = await db.rpc('own_number_leave', {
    p_business_id: who.businessId, p_owner_id: who.ownerId, p_session_id: who.sessionId, p_channel_id: channelId, p_step_up_id: stepUpId,
  });
  if (error) return { refused: ownNumberDbCode(error) ?? 'failed' };

  // Bank transfers made before the leave are held 7 days (M595); the owner is told how many.
  const held = await db.rpc('svc_own_number_held_transfers', { p_business_id: who.businessId });
  if (held.error) reportFailure(held.error, { area: 'dashboard_api', op: 'own_number_leave_transfers', businessId: who.businessId });
  const number = channel.data?.phone_number ? plus(channel.data.phone_number) : null;
  if (number && shop.data) await tellOwner(db, who, shop.data.name, number, accountEmail);
  return { ok: true, transfers: held.error ? 0 : (held.data ?? []).length, recipients: Number(data?.recipients) || 0 };
}

/** Never throws: the leave is done whatever happens here. A refused or unsent email is reported. */
async function tellOwner(db: Db, who: Who, shop: string, number: string, accountEmail: string | null | undefined) {
  try {
    const stored = await db.from('own_number_notice_addresses').select('email').eq('owner_id', who.ownerId).maybeSingle();
    if (stored.error) throw new Error('notice address could not be read');
    const to = new Map<string, string>();
    for (const email of [stored.data?.email, accountEmail]) {
      const key = (email ?? '').trim().toLowerCase();
      if (key && !key.endsWith(PLACEHOLDER_EMAIL_DOMAIN)) to.set(key, email!.trim());
    }
    const html = leftEmailHtml(shop, number);
    const sent = await within(EMAIL_LIMIT_MS, Promise.all([...to.values()].map(email => noticeEmailAccepted(email, LEFT_EMAIL_SUBJECT, html))));
    if (!sent.length || sent.includes(false)) throw new Error('own number leave email not sent');
  } catch (err) {
    reportFailure(err, { area: 'dashboard_api', op: 'own_number_leave_email', businessId: who.businessId });
  }
}
