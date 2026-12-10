/**
 * Own number: the owner is emailed when their number is connected or refreshed (plan r5, C13). Server only.
 * To the proved notice address, and to the account email if it is different.
 *
 * A "due" audit row is written BEFORE the database connects or refreshes; without it nothing is changed. A lost
 * answer or a stopped server therefore always leaves a record, and the daily job decides from the database
 * whether it took effect: yes is emailed, no is closed, unclear is reported. Each accepted address has its own
 * row, so one refused address does not repeat the other. At most 4 sends per address, whatever else fails.
 * No email address and no full number is written.
 */
import { createHash, createHmac, randomUUID } from 'crypto';
import { createServiceClient } from '@/lib/supabase/service';
import { logAdminAudit } from '@/lib/admin-audit';
import { escapeHtml, PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/auth/signin-pause-notice';
import { ownNumberTake } from '@/lib/channels/own-number-connect';
import { OPEN_ATTEMPT } from '@/lib/channels/own-number-attempt';
import { noticeEmailAccepted, within } from '@/lib/channels/own-number-notice';
import { reportFailure } from '@/lib/observability/report-failure';

type Db = ReturnType<typeof createServiceClient>;
/** What the daily job needs to see whether it took effect. Keys only as a hash of their encrypted form. */
type Effect = { kind: 'connect'; attempt_id: string; phone_number_id: string } | { kind: 'refresh'; channel_id: string; old_key: string; new_key: string }
  /** #1336 S12: forms still missing after a Reconnect moved the number; recorded only after the move happened. */
  | { kind: 'forms_missing'; audit_id: string };
export type Notice = { notice_id: string; owner_id: string; business_id: string; last4: string } & Effect;

const DUE = 'own_number_notice_due';
const ACCEPTED = 'own_number_notice_accepted';
/** Sent to everyone, or never took effect. */
const CLOSED = 'own_number_notice_closed';
const RETRY_LIMIT_MS = 20_000;
const PAGE = 500;

const SUBJECT = {
  connect: 'Your shop now uses its own WhatsApp number',
  refresh: 'Your WhatsApp number was reconnected',
  forms_missing: 'Your WhatsApp number was reconnected',
};
function html(kind: Notice['kind'], shop: string, last4: string) {
  // #1336 F9: the Owner-approved words (Q5), and nothing else.
  if (kind === 'forms_missing') return "<p>Your number was reconnected. Some of your WhatsApp forms couldn't be set up again. Our team has been told and will finish them.</p>";
  const what = kind === 'connect'
    ? `${shop} now uses its own WhatsApp number, ending in ${last4}.`
    : `The WhatsApp number of ${shop}, ending in ${last4}, was reconnected to Waaiio.`;
  return `<p>${what}</p><p>If this was not you, change your Waaiio password now and contact Waaiio support.</p>`;
}

export const keyMark = (encryptedKey: string | null) => createHash('sha256').update(encryptedKey ?? '').digest('hex');

async function record(action: string, notice: Notice, details: Record<string, unknown>): Promise<boolean> {
  const { error } = await logAdminAudit({ actorId: null, action, entityType: 'business', entityId: notice.business_id, details: { notice_id: notice.notice_id, ...details } });
  return !error;
}

/** Null when it could not be recorded: the caller must then change nothing. */
export async function recordNoticeDue(n: { ownerId: string; businessId: string; digits: string }, effect: Effect): Promise<Notice | null> {
  const notice: Notice = { notice_id: randomUUID(), owner_id: n.ownerId, business_id: n.businessId, last4: n.digits.slice(-4), ...effect };
  return await record(DUE, notice, notice) ? notice : null;
}

/** The database said no. If this cannot be written, the daily job finds it out itself. */
export const closeNotice = (notice: Notice) => record(CLOSED, notice, { sent: false });

/** Throws unless every address has accepted it and that is on record. */
async function send(db: Db, notice: Notice, shop: string, accountEmail: string | null | undefined): Promise<void> {
  const stored = await db.from('own_number_notice_addresses').select('email').eq('owner_id', notice.owner_id).maybeSingle();
  const already = await db.from('admin_audit_logs').select('details').eq('action', ACCEPTED).eq('details->>notice_id', notice.notice_id);
  if (already.error) throw new Error('own number notice record could not be read');
  const accepted = new Set(already.data.map(row => (row.details as { to: string }).to));
  const to = new Map<string, string>();
  for (const email of [stored.data?.email, accountEmail]) {
    const key = (email ?? '').trim().toLowerCase();
    if (key && !key.endsWith(PLACEHOLDER_EMAIL_DOMAIN)) to.set(key, email!.trim());
  }
  const results = await Promise.all([...to].map(async ([key, email]) => {
    const mark = createHmac('sha256', process.env.TOKEN_ENCRYPTION_KEY || '').update(`own_number_notice:${notice.notice_id}:${key}`).digest('hex');
    if (accepted.has(mark)) return true;
    return await ownNumberTake(db, `notice:${mark}`, 4, '31 days')
      && await noticeEmailAccepted(email, SUBJECT[notice.kind], html(notice.kind, escapeHtml(shop), notice.last4))
      && record(ACCEPTED, notice, { to: mark });
  }));
  if (stored.error || !results.length || results.includes(false)) throw new Error('own number notice not sent');
  if (!await record(CLOSED, notice, { sent: true })) throw new Error('own number notice could not be closed');
}

/** Right after it took effect. Never throws; the daily job tries again. */
export async function sendNotice(db: Db, notice: Notice, shop: string, accountEmail: string | null | undefined): Promise<void> {
  try {
    await send(db, notice, shop, accountEmail);
  } catch (err) {
    reportFailure(err, { area: 'dashboard_api', op: 'own_number_notice', businessId: notice.business_id });
  }
}

/** Daily. Never throws. */
export async function retryOwnerNotices(): Promise<{ open: number; failed: number }> {
  const out = { open: 0, failed: 0 };
  try {
    await within(RETRY_LIMIT_MS, retry(createServiceClient(), out));
    if (out.failed) throw new Error('some own number notices were not settled');
  } catch (err) {
    reportFailure(err, { area: 'cron', op: 'own_number_notice_retry', job: 'cleanup' });
  }
  return out;
}

async function retry(db: Db, out: { open: number; failed: number }) {
  for (const notice of await openNotices(db)) {
    out.open++;
    try {
      const effect = await tookEffect(db, notice);
      if (effect === 'running') continue;
      if (effect === 'unclear') throw new Error('own number notice is unclear');
      if (effect === 'no') { if (!await closeNotice(notice)) throw new Error('own number notice could not be closed'); continue; }
      const [shop, owner] = await Promise.all([
        db.from('businesses').select('name').eq('id', notice.business_id).maybeSingle(),
        db.auth.admin.getUserById(notice.owner_id),
      ]);
      if (!shop.data || !owner.data.user) throw new Error('own number notice has nobody to go to');
      await send(db, notice, shop.data.name, owner.data.user.email);
    } catch {
      out.failed++;
    }
  }
}

/** Every notice of the last 7 days that is not closed; a request that may still be running is left alone. */
async function openNotices(db: Db): Promise<Notice[]> {
  const week = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const settled = new Date(Date.now() - 10 * 60_000).toISOString();
  const open: Notice[] = [];
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const due = await db.from('admin_audit_logs').select('id, details').eq('action', DUE)
      .gte('created_at', week).lte('created_at', settled).gt('id', after).order('id').limit(PAGE);
    if (due.error) throw new Error('own number notices could not be read');
    const page = due.data.map(row => row.details as Notice);
    for (let i = 0; i < page.length; i += 100) {
      const some = page.slice(i, i + 100);
      const closed = await db.from('admin_audit_logs').select('details').eq('action', CLOSED).in('details->>notice_id', some.map(n => n.notice_id));
      if (closed.error) throw new Error('own number notices could not be read');
      const done = new Set(closed.data.map(row => (row.details as Notice).notice_id));
      open.push(...some.filter(n => !done.has(n.notice_id)));
    }
    if (due.data.length < PAGE) return open;
    after = due.data[PAGE - 1].id;
  }
}

async function tookEffect(db: Db, notice: Notice): Promise<'yes' | 'no' | 'running' | 'unclear'> {
  // Recorded only once the move is in the database and the forms are found missing: always owed.
  if (notice.kind === 'forms_missing') return 'yes';
  if (notice.kind === 'connect') {
    // Promote deletes the attempt in the same transaction that creates the number.
    const attempt = await db.from('whatsapp_channel_candidates').select('status').eq('id', notice.attempt_id).maybeSingle();
    if (attempt.error) throw new Error('attempt could not be read');
    if (attempt.data) return OPEN_ATTEMPT.includes(attempt.data.status) ? 'running' : 'no';
    const channel = await db.from('whatsapp_channels').select('id').eq('business_id', notice.business_id).eq('phone_number_id', notice.phone_number_id).limit(1);
    if (channel.error) throw new Error('number could not be read');
    return channel.data.length ? 'yes' : 'unclear';
  }
  const channel = await db.from('whatsapp_channels').select('meta_access_token').eq('id', notice.channel_id).maybeSingle();
  if (channel.error) throw new Error('number could not be read');
  const now = channel.data && keyMark(channel.data.meta_access_token);
  return now === notice.new_key ? 'yes' : now === notice.old_key ? 'no' : 'unclear';
}
