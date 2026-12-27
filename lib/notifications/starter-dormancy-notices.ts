/**
 * F16: the two owner-facing Starter quiet-shop emails — the 7-day warning and the
 * on-day "now paused" notice. Copy is Owner-approved word-for-word (2026-12-27); it
 * names no month figure, because the dormancy window is a per-country setting.
 *
 * `dispatchDormancyNotices` is called from an existing daily cron (reply-price-notices),
 * NOT its own cron path (vercel.json is already at the cron cap). It reuses the M713
 * DB support that shipped with the quiet-shop pause (#1622):
 *   - `due_dormancy_owner_notices()` lists each (shop, kind) owed an email right now —
 *     7 days before pause_at (warning_7day) and on/after pause_at (paused_day). It
 *     returns rows ONLY for Starter shops in a dormancy-ENABLED country, so while no
 *     country is switched on (the inert launch state) it returns nothing and this
 *     helper sends nothing.
 *   - `record_dormancy_notice(..., p_window => '0')` is a once-ever CAS stamp per
 *     (shop, kind, episode). We SEND first and stamp on success, so a failed send is
 *     left unstamped and retried on the next daily run rather than lost. The send
 *     carries a stable idempotencyKey, so even a rare overlap never double-delivers.
 *
 * Never throws: a bad row is logged and skipped so the rest of the run proceeds.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendEmail } from '@/lib/email/client';
import { businessNotificationEmail } from '@/lib/email/templates';
import { canonicalPublicOrigin } from '@/lib/url';
import { reportFailure } from '@/lib/observability/report-failure';
import { logger } from '@/lib/logger';

type DueNotice = { business_id: string; notice_kind: string; episode_anchor: string };

type NoticeKind = 'warning_7day' | 'paused_day';
const KINDS: ReadonlySet<string> = new Set<NoticeKind>(['warning_7day', 'paused_day']);

/**
 * The Owner-approved wording (2026-12-27). CTA label and dashboard URL are shared; the
 * subject is auto-built by businessNotificationEmail as `${title} — ${businessName}`.
 */
function dormancyEmail(kind: NoticeKind, businessName: string) {
  const ctaLabel = 'Open your dashboard';
  const ctaUrl = `${canonicalPublicOrigin()}/dashboard`;
  if (kind === 'warning_7day') {
    return businessNotificationEmail({
      businessName,
      title: 'Your WhatsApp bot pauses in 7 days',
      message: `Hi ${businessName}, your shop hasn't taken a payment or topped up messaging credit on WhatsApp for a while, so in 7 days we'll pause your WhatsApp bot to save you money. Your online shop and your links keep working as normal — only the WhatsApp bot pauses. To keep it on, just take a payment or top up your messaging credit and it stays active.`,
      ctaLabel,
      ctaUrl,
    });
  }
  return businessNotificationEmail({
    businessName,
    title: 'Your WhatsApp bot is now paused',
    message: `Hi ${businessName}, your WhatsApp bot has been quiet for a while, so we've paused it to save you money. Customers who message still get a link to your online shop, which stays live — so you won't lose them. The moment you take a payment or top up your messaging credit, your bot switches back on automatically.`,
    ctaLabel,
    ctaUrl,
  });
}

export type DormancyNoticeCounts = { sent: number; skipped: number; failed: number };

/**
 * Send every owner dormancy email that is due now. Returns per-outcome counts for the
 * cron's JSON. `db` must be a service-role client: the M713 notice functions are
 * service_role-only. `asOf` is for tests only — the cron omits it so both RPCs use the
 * database's own now(), their one source of time; a test passes a fixed instant so the
 * due window and the once-ever stamp are evaluated deterministically.
 */
export async function dispatchDormancyNotices(db: SupabaseClient, asOf?: Date): Promise<DormancyNoticeCounts> {
  const counts: DormancyNoticeCounts = { sent: 0, skipped: 0, failed: 0 };
  const asOfArg = asOf ? { p_as_of: asOf.toISOString() } : {};

  let due: DueNotice[];
  try {
    const { data, error } = await db.rpc('due_dormancy_owner_notices', asOfArg);
    if (error) throw new Error(error.message);
    due = (Array.isArray(data) ? data : []) as DueNotice[];
  } catch (err) {
    reportFailure(err, { area: 'cron', op: 'dispatch_dormancy_notices_list' });
    logger.error('[DORMANCY-NOTICES] Due list failed; nothing sent');
    return counts;
  }

  for (const row of due) {
    if (!KINDS.has(row.notice_kind)) { counts.skipped += 1; continue; }
    try {
      // Resolve the shop and its owner's email (owner_id → profiles.email).
      const { data: shop } = await db
        .from('businesses')
        .select('name, owner_id')
        .eq('id', row.business_id)
        .maybeSingle();
      const ownerId = (shop?.owner_id as string | null) ?? null;
      const businessName = ((shop?.name as string | null) ?? '').trim() || 'your shop';

      let ownerEmail: string | null = null;
      if (ownerId) {
        const { data: owner } = await db.from('profiles').select('email').eq('id', ownerId).maybeSingle();
        ownerEmail = (owner?.email as string | null) ?? null;
      }
      // No address to send to: leave the notice unstamped so a later run can try again
      // once an email exists. Not a failure of this run.
      if (!ownerEmail) { counts.skipped += 1; continue; }

      const { subject, html } = dormancyEmail(row.notice_kind as NoticeKind, businessName);
      const res = await sendEmail({
        to: ownerEmail,
        subject,
        html,
        idempotencyKey: `dormancy/${row.notice_kind}/${row.business_id}/${row.episode_anchor}`,
      });
      if (!res.success) throw new Error('dormancy_email_not_sent');
      counts.sent += 1;

      // Stamp once-ever so this (shop, kind, episode) is not listed again. If the stamp
      // fails, the email already went; a re-list next run re-sends with the same
      // idempotencyKey, which the provider dedups, so no double delivery.
      const { error: recErr } = await db.rpc('record_dormancy_notice', {
        p_business_id: row.business_id,
        p_notice_kind: row.notice_kind,
        p_subject_key: '',
        p_episode_anchor: row.episode_anchor,
        p_window: '0',
        ...asOfArg,
      });
      if (recErr) {
        reportFailure(new Error(recErr.message), { area: 'cron', op: 'record_dormancy_notice' });
        logger.error('[DORMANCY-NOTICES] Notice sent but not stamped', { business_id: row.business_id, kind: row.notice_kind });
      }
    } catch (err) {
      counts.failed += 1;
      reportFailure(err, { area: 'cron', op: 'dispatch_dormancy_notices_send' });
      logger.error('[DORMANCY-NOTICES] Notice not sent', { business_id: row.business_id, kind: row.notice_kind });
    }
  }

  return counts;
}
