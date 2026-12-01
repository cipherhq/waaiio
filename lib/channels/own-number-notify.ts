/**
 * Own number: the owner is emailed when their number is connected or refreshed (plan r5, C13). Server only.
 * To the proved notice address, and to the account email if it is different. A "due" audit row is written
 * first and a "sent" row only after the provider accepted every email, so a failure is on record and the
 * daily job tries again for 7 days. No email address is written to the audit.
 */
import { randomUUID } from 'crypto';
import { createServiceClient } from '@/lib/supabase/service';
import { logAdminAudit } from '@/lib/admin-audit';
import { escapeHtml, PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/auth/signin-pause-notice';
import { noticeEmailAccepted, within } from '@/lib/channels/own-number-notice';
import { reportFailure } from '@/lib/observability/report-failure';

type Db = ReturnType<typeof createServiceClient>;
type Kind = 'connect' | 'refresh';
interface Notice { notice_id: string; kind: Kind; owner_id: string; business_id: string; last4: string }

const DUE = 'own_number_notice_due';
const SENT = 'own_number_notice_sent';
const RETRY_LIMIT_MS = 20_000;
const MOST = 1000;

const SUBJECT: Record<Kind, string> = {
  connect: 'Your shop now uses its own WhatsApp number',
  refresh: 'Your WhatsApp number was reconnected',
};
function html(kind: Kind, shop: string, last4: string) {
  const what = kind === 'connect'
    ? `${shop} now uses its own WhatsApp number, ending in ${last4}.`
    : `The WhatsApp number of ${shop}, ending in ${last4}, was reconnected to Waaiio.`;
  return `<p>${what}</p><p>If this was not you, change your Waaiio password now and contact Waaiio support.</p>`;
}

async function send(db: Db, notice: Notice, shop: string, accountEmail: string | null | undefined, channelId: string): Promise<boolean> {
  const { data, error } = await db.from('own_number_notice_addresses').select('email').eq('owner_id', notice.owner_id).maybeSingle();
  const to = new Map<string, string>();
  for (const email of [data?.email, accountEmail]) {
    const key = (email ?? '').trim().toLowerCase();
    if (key && !key.endsWith(PLACEHOLDER_EMAIL_DOMAIN)) to.set(key, email!.trim());
  }
  const accepted = await Promise.all([...to.values()].map(email =>
    noticeEmailAccepted(email, SUBJECT[notice.kind], html(notice.kind, escapeHtml(shop), notice.last4))));
  if (error || !accepted.length || accepted.includes(false)) return false;
  await logAdminAudit({ actorId: null, action: SENT, entityType: 'whatsapp_channel', entityId: channelId, details: { notice_id: notice.notice_id } });
  return true;
}

/** Never throws and never undoes a connect. */
export async function notifyOwner(db: Db, n: {
  kind: Kind; ownerId: string; accountEmail: string | null | undefined; businessId: string; shopName: string; channelId: string; digits: string;
}): Promise<void> {
  try {
    const notice: Notice = { notice_id: randomUUID(), kind: n.kind, owner_id: n.ownerId, business_id: n.businessId, last4: n.digits.slice(-4) };
    const due = await logAdminAudit({ actorId: null, action: DUE, entityType: 'whatsapp_channel', entityId: n.channelId, details: { ...notice } });
    const sent = await send(db, notice, n.shopName, n.accountEmail, n.channelId);
    if (due.error || !sent) throw new Error('own number notice not sent');
  } catch (err) {
    reportFailure(err, { area: 'dashboard_api', op: 'own_number_notice', businessId: n.businessId });
  }
}

/** Daily. Never throws. */
export async function retryOwnerNotices(): Promise<{ due: number; failed: number }> {
  const out = { due: 0, failed: 0 };
  try {
    await within(RETRY_LIMIT_MS, retry(createServiceClient(), out));
    if (out.failed) throw new Error('some own number notices were not sent');
  } catch (err) {
    reportFailure(err, { area: 'cron', op: 'own_number_notice_retry', job: 'cleanup' });
  }
  return out;
}

async function retry(db: Db, out: { due: number; failed: number }) {
  const week = new Date(Date.now() - 7 * 86_400_000).toISOString();
  // A request that is still running is left alone.
  const settled = new Date(Date.now() - 10 * 60_000).toISOString();
  const due = await db.from('admin_audit_logs').select('entity_id, details').eq('action', DUE)
    .gte('created_at', week).lte('created_at', settled).order('created_at').limit(MOST);
  if (due.error) throw new Error('own number notices could not be read');
  const rows = due.data.map(row => ({ channelId: row.entity_id as string, notice: row.details as Notice }));
  const done = new Set<string>();
  for (let i = 0; i < rows.length; i += 100) {
    const sent = await db.from('admin_audit_logs').select('details').eq('action', SENT)
      .in('details->>notice_id', rows.slice(i, i + 100).map(row => row.notice.notice_id));
    if (sent.error) throw new Error('own number notices could not be read');
    for (const row of sent.data) done.add((row.details as Notice).notice_id);
  }
  const open = rows.filter(row => !done.has(row.notice.notice_id));
  out.due = open.length;
  for (const { channelId, notice } of open) {
    const [shop, owner] = await Promise.all([
      db.from('businesses').select('name').eq('id', notice.business_id).maybeSingle(),
      db.auth.admin.getUserById(notice.owner_id),
    ]);
    if (!shop.data || !owner.data.user || !await send(db, notice, shop.data.name, owner.data.user.email, channelId)) out.failed++;
  }
  if (rows.length === MOST) throw new Error('more own number notices than one run reads');
}
