/**
 * Own number: the daily check (plan r5, section 7). Server only. Never throws.
 * Asks Meta with the shop's own key whether the number can be read and Waaiio is still subscribed, writes
 * own_number_health, and emails the owner and Waaiio. Only a clear "no" from Meta blocks; a timeout, a limit
 * or anything unclear changes nothing. Meta is asked about every number first; failing numbers that look like
 * Waaiio's fault are held (own-number-waaiio-side.ts). Repaired numbers are cleared and key-ending emails go out
 * all the same. No own number: one read. No M565: nothing.
 */
import { createHmac } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logAdminAudit } from '@/lib/admin-audit';
import { PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/auth/signin-pause-notice';
import { channelAccessToken } from '@/lib/channels/channel-key';
import { HELD, HELD_SENDS, HOLD_MS, holdOver, isHeld, isPermanentMetaCode, markBlocked, markHeld, readHealth, SENDS_FAILING, type HealthRow } from '@/lib/channels/own-number-health';
import { noticeEmailAccepted } from '@/lib/channels/own-number-notice';
import { alertRow, alertWaaiio, countOnce, looksWaaiioSide, WAAIIO_ALERT_EMAIL } from '@/lib/channels/own-number-waaiio-side';
import { isEncryptedToken } from '@/lib/encryption';
import { esc } from '@/lib/email/templates';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { wrap } from '@/lib/email/layout';

const PAGE = 100;
const NO_ID = '00000000-0000-0000-0000-000000000000';
const TOGETHER = 5;
const DAY_MS = 86_400_000;
/** Sends must have been quiet this long before the daily check clears a block that failing sends raised. */
const QUIET_MS = 20 * 3_600_000;
/** From the start of the check, asking Meta and then writing and emailing start nothing new after this. */
const ASK_UNTIL_MS = 60_000;
const WRITE_UNTIL_MS = 100_000;
const SENT = 'own_number_health_notice_sent';
/** Meta's phone status: the number can no longer send. Others (flagged, restricted, rate limited) still can. */
const DEAD_STATUS = new Set(['BANNED', 'DELETED', 'DISCONNECTED', 'MIGRATED']);

interface Channel {
  id: string; business_id: string; phone_number: string | null; phone_number_id: string | null; waba_id: string | null;
  channel_type: string; connection_method: string; meta_access_token: string | null; meta_token_expires_at: string | null;
}
type Verdict = { is: 'ok'; connected: boolean } | { is: 'blocked'; reason: string } | { is: 'unknown'; ours?: 'app_refused' | 'encryption_setting' };
export interface OwnNumberCheck { numbers: number; checked: number; blocked: number; cleared: number; held: number; unknown: number; failed: number; complete: boolean; waaiio_side: boolean }

const UNKNOWN: Verdict = { is: 'unknown' };

async function askMeta(path: string, key: string): Promise<{ body?: Record<string, any>; verdict?: Verdict }> {
  try {
    const res = await fetch(`https://graph.facebook.com/${process.env.META_GRAPH_API_VERSION || 'v22.0'}/${path}`, {
      headers: { Authorization: `Bearer ${key}` }, cache: 'no-store', signal: AbortSignal.timeout(8000),
    });
    const body = await res.json();
    if (!body || typeof body !== 'object') return { verdict: UNKNOWN };
    if (res.ok && !body.error) return { body };
    const code = body.error?.code as number | undefined;
    // Meta's answer is about our app (no capability, cannot validate it), so about no shop.
    if (code === 3 || code === 101) return { verdict: { is: 'unknown', ours: 'app_refused' } };
    if (code === 190) return { verdict: { is: 'blocked', reason: 'key_ended' } };
    // 100/33: Meta says the object does not exist for this key. Another 100 is a bad request of ours.
    if (isPermanentMetaCode(code) || (code === 100 && body.error.error_subcode === 33)) return { verdict: { is: 'blocked', reason: 'access_lost' } };
  } catch { /* unclear */ }
  return { verdict: UNKNOWN };
}

async function judge(channel: Channel, appId: string): Promise<Verdict> {
  const key = channelAccessToken(channel);
  if (!key) {
    // With a broken encryption setting on our side every key is unreadable: not the shop's fault.
    if (channel.meta_access_token && !/^[0-9a-f]{64}$/i.test(process.env.TOKEN_ENCRYPTION_KEY ?? '')) return { is: 'unknown', ours: 'encryption_setting' };
    return { is: 'blocked', reason: channel.meta_access_token ? 'key_unreadable' : 'key_missing' };
  }
  if (!channel.phone_number_id || !channel.waba_id) return UNKNOWN;
  const phone = await askMeta(`${encodeURIComponent(channel.phone_number_id)}?fields=id,status`, key);
  if (phone.verdict) return phone.verdict;
  const status = String(phone.body!.status ?? '');
  if (DEAD_STATUS.has(status)) return { is: 'blocked', reason: `number_${status.toLowerCase()}` };
  const apps = await askMeta(`${encodeURIComponent(channel.waba_id)}/subscribed_apps`, key);
  if (apps.verdict) return apps.verdict;
  const list = apps.body!.data;
  if (!Array.isArray(list)) return UNKNOWN;
  if (!list.some(app => String(app?.whatsapp_business_api_data?.id) === appId)) {
    return apps.body!.paging?.next ? UNKNOWN : { is: 'blocked', reason: 'app_removed' };
  }
  return { is: 'ok', connected: status === 'CONNECTED' };
}

/** Writes what was found and returns the row as it is now. */
async function record(db: SupabaseClient, channel: Channel, verdict: Verdict, known: HealthRow | undefined, out: OwnNumberCheck): Promise<HealthRow | undefined> {
  if (verdict.is === 'unknown') { out.unknown++; return known; }
  if (verdict.is === 'blocked') {
    out.blocked++;
    await markBlocked(db, { channelId: channel.id, businessId: channel.business_id, storedKey: channel.meta_access_token, reason: verdict.reason }, known);
  } else {
    const now = new Date().toISOString();
    if (!known) {
      const { error } = await db.from('own_number_health').insert({ channel_id: channel.id, business_id: channel.business_id, status: 'ok' });
      if (error && error.code !== '23505') throw error;
    } else if ((known.status === 'blocked' || isHeld(known))
      && ((known.reason_code !== SENDS_FAILING && known.reason_code !== HELD_SENDS) || (verdict.connected && Date.parse(known.updated_at) < Date.now() - QUIET_MS))) {
      // Not if anything wrote to it since it was read.
      const { data, error } = await db.from('own_number_health').update({ status: 'ok', reason_code: null, since: now, updated_at: now })
        .eq('channel_id', channel.id).eq('status', known.status).eq('updated_at', known.updated_at).select('channel_id');
      if (error) throw error;
      if (known.status === 'blocked') out.cleared += data.length;
    }
  }
  return (await readHealth(db, [channel.id])).get(channel.id);
}

// ── Emails (approved by the Owner, 2026-12-01) ──

const p = (text: string) => `<p>${text}</p>`;
const SUPPORT_ONLY = 'Please contact Waaiio support.';
const blockedEmail = (shop: string, last4: string, canReconnect: boolean) => ({
  subject: 'Your WhatsApp number isn’t working',
  html: p(`Meta isn’t letting Waaiio use the WhatsApp number of ${esc(shop)}, ending in ${last4}. Your shop’s link tells customers to try again later.`)
    + p(canReconnect ? 'Sign in to Waaiio, open WhatsApp Setup and choose Reconnect. If it still doesn’t work, contact Waaiio support.' : SUPPORT_ONLY),
});
const expiringEmail = (shop: string, last4: string, days: number, canReconnect: boolean) => ({
  subject: canReconnect ? 'Reconnect your WhatsApp number' : 'Your WhatsApp number needs attention',
  html: p(`Waaiio’s access to the WhatsApp number of ${esc(shop)}, ending in ${last4}, ends in ${days === 1 ? '1 day' : `${days} days`}. After that, customers won’t get replies.`)
    + p(canReconnect ? 'Sign in to Waaiio, open WhatsApp Setup and choose Reconnect.' : SUPPORT_ONLY),
});
const waaiioEmail = (shop: string, last4: string, channel: Channel, reason: string) => ({
  subject: 'A shop’s own WhatsApp number isn’t working',
  // Waaiio's own inbox: the shared layout with no "why you got this" line.
  html: wrap(p(alertRow({ shop, last4, reason, businessId: channel.business_id, channelId: channel.id })), { whyLine: 'none' }),
});

const daysLeft = (expiresAt: string | null): number | null => {
  const left = expiresAt ? Date.parse(expiresAt) - Date.now() : NaN;
  return left > 0 ? Math.ceil(left / DAY_MS) : null;
};

/** Each notice once to each address, marked only after the provider accepted it; otherwise it is tried the next day. */
async function notify(db: SupabaseClient, channel: Channel, health: HealthRow | undefined) {
  const blocked = health?.status === 'blocked';
  const days = daysLeft(channel.meta_token_expires_at);
  const step = days === null ? undefined : [1, 7, 14].find(limit => days <= limit);
  if (!blocked && !step) return;
  const name = blocked ? `blocked:${health.since}` : `expiring:${channel.meta_token_expires_at}:${step}`;
  const sent = await db.from('admin_audit_logs').select('details').eq('action', SENT).eq('entity_id', channel.id).order('created_at', { ascending: false }).limit(100);
  if (sent.error) throw sent.error;
  const done = new Set((sent.data ?? []).map(row => row.details?.notice));

  const shop = await db.from('businesses').select('name, owner_id, status, messaging_suspended').eq('id', channel.business_id).maybeSingle();
  if (shop.error || !shop.data) throw shop.error ?? new Error('shop not found');
  // What own_number_refresh refuses on: not active, or messaging paused.
  const canReconnect = shop.data.status === 'active' && shop.data.messaging_suspended === false;
  const last4 = (channel.phone_number ?? '').replace(/\D/g, '').slice(-4);
  const deliver = async (notice: string, to: string, mail: { subject: string; html: string }): Promise<boolean> => {
    if (done.has(notice)) return true;
    // No address in the audit.
    return await noticeEmailAccepted(to, mail.subject, mail.html)
      && !(await logAdminAudit({ actorId: null, action: SENT, entityType: 'whatsapp_channel', entityId: channel.id, details: { notice } })).error;
  };
  const [notice, account] = await Promise.all([
    db.from('own_number_notice_addresses').select('email').eq('owner_id', shop.data.owner_id).maybeSingle(),
    db.auth.admin.getUserById(shop.data.owner_id),
  ]);
  const to = new Map<string, string>();
  for (const email of [notice.data?.email, account.data?.user?.email]) {
    const address = String(email ?? '').trim();
    if (address && !address.toLowerCase().endsWith(PLACEHOLDER_EMAIL_DOMAIN)) to.set(address.toLowerCase(), address);
  }
  const mail = blocked ? blockedEmail(shop.data.name, last4, canReconnect) : expiringEmail(shop.data.name, last4, days!, canReconnect);
  const results = await Promise.all([...to].map(([key, address]) =>
    deliver(`${name}:owner:${createHmac('sha256', channel.id).update(key).digest('hex').slice(0, 16)}`, address, mail)));
  if (blocked) results.push(await deliver(`${name}:waaiio`, WAAIIO_ALERT_EMAIL, waaiioEmail(shop.data.name, last4, channel, health.reason_code ?? '')));
  if (notice.error || account.error || !to.size || results.includes(false)) throw new Error('own number notice not sent');
}

type Judged = { channel: Channel; verdict: Verdict };

/** Which failing numbers are held, whether the cause is certainly ours, and what Waaiio is told. */
async function whatToHold(db: SupabaseClient, judged: Judged[], health: Map<string, HealthRow>): Promise<{ held: Set<string>; ours: boolean; told: { channelId: string; reason: string }[] }> {
  const held = new Set<string>();
  const reasonOf = (j: Judged) => j.verdict.is === 'blocked' ? j.verdict.reason : j.verdict.is === 'unknown' ? j.verdict.ours : undefined;
  const isNew = (j: Judged) => health.get(j.channel.id)?.status !== 'blocked';
  const ended = (j: Judged) => reasonOf(j) === 'key_ended' && Date.parse(j.channel.meta_token_expires_at ?? '') <= Date.now();
  const tell = (list: Judged[]) => list.map(j => ({ channelId: j.channel.id, reason: reasonOf(j)! }));
  const suspects = judged.filter(j => reasonOf(j) && (j.verdict.is !== 'blocked' || (isNew(j) && !ended(j))));
  // Under an unfinished hold of its own a number stays held, whatever the others do.
  for (const j of suspects) { const row = health.get(j.channel.id); if (j.verdict.is === 'blocked' && isHeld(row) && !holdOver(row)) held.add(j.channel.id); }
  const broken = judged.filter(j => reasonOf(j) === 'encryption_setting');
  if (suspects.length < 2 && !broken.length) return { held, ours: false, told: tell(suspects.filter(j => held.has(j.channel.id))) };

  const owners = new Map<string, string>();
  const shopIds = [...new Set(judged.map(j => j.channel.business_id))];
  for (let i = 0; i < shopIds.length; i += PAGE) {
    const { data, error } = await db.from('businesses').select('id, owner_id').in('id', shopIds.slice(i, i + PAGE));
    if (error) throw error;
    for (const row of data) owners.set(row.id, row.owner_id);
  }
  const ownerOf = (j: Judged) => owners.get(j.channel.business_id) ?? j.channel.business_id;
  const one = countOnce(judged.map(j => ({ owner: ownerOf(j), account: j.channel.waba_id })));
  const unit = new Map(judged.map((j, i) => [j.channel.id, one[i]]));
  const units = (list: Judged[]) => new Set(list.map(j => unit.get(j.channel.id)!));

  // Certainly ours: the encryption setting is malformed or opens no stored key at all, or Meta refuses our app for
  // everyone it was asked about. A key of the wrong form is that row's own problem.
  const unreadable = judged.filter(j => reasonOf(j) === 'key_unreadable' && isEncryptedToken(j.channel.meta_access_token!));
  const opened = judged.some(j => !['key_unreadable', 'key_missing', 'encryption_setting'].includes(reasonOf(j) ?? ''));
  const refused = judged.filter(j => reasonOf(j) === 'app_refused');
  const ours = broken.length > 0 || (!opened && units(unreadable).size >= 2)
    || (units(refused).size >= 2 && !judged.some(j => j.verdict.is === 'ok'));
  if (ours) {
    for (const j of suspects) if (j.verdict.is === 'blocked') held.add(j.channel.id);
    return { held, ours, told: tell(suspects) };
  }

  // Counted: numbers that were not blocked before, with a clear answer, whose own 24 hours are not over.
  const overFor = (j: Judged) => { const row = health.get(j.channel.id); return isHeld(row) && holdOver(row); };
  const failing = suspects.filter(j => j.verdict.is === 'blocked' && !overFor(j));
  const working = [...failing, ...judged.filter(j => j.verdict.is === 'ok' && isNew(j))];
  const bad = units(failing);
  const counts = units(working);
  if (looksWaaiioSide(counts.size, bad.size)) {
    // One owner who was held in the last 7 days is no evidence alone, so nobody restarts holds by failing again.
    const fresh = [...bad].filter(u => !failing.some(j => unit.get(j.channel.id) === u && held.has(j.channel.id)));
    const again: number[] = [];
    for (const u of fresh) {
      for (const owner of new Set(failing.filter(j => unit.get(j.channel.id) === u).map(ownerOf))) {
        const { data, error } = await db.rpc('own_number_take', { p_key: `own_number:hold:${owner}`, p_limit: 1, p_window: '7 days' });
        if (error) throw error;
        if (data !== true && !again.includes(u)) again.push(u);
      }
    }
    if (again.length === 1) { bad.delete(again[0]); counts.delete(again[0]); }
    if (looksWaaiioSide(counts.size, bad.size)) for (const j of failing) if (bad.has(unit.get(j.channel.id)!)) held.add(j.channel.id);
  }
  return { held, ours: false, told: tell([...failing.filter(j => held.has(j.channel.id)), ...(units(refused).size >= 2 ? refused : [])]) };
}

/** A few at a time; what is not started in time stays in the list. */
async function together<T>(list: T[], stopAt: number, work: (item: T) => Promise<void>) {
  await Promise.all(Array.from({ length: TOGETHER }, async () => {
    while (list.length && Date.now() < stopAt) await work(list.pop()!);
  }));
}

const isMissingTable = (err: unknown) => ['42P01', 'PGRST205'].includes((err as { code?: string })?.code ?? '');

export async function checkOwnNumbers(db: SupabaseClient, appId: string): Promise<OwnNumberCheck> {
  const startedAt = Date.now();
  const out: OwnNumberCheck = { numbers: 0, checked: 0, blocked: 0, cleared: 0, unknown: 0, held: 0, failed: 0, complete: false, waaiio_side: false };
  try {
    const channels: Channel[] = [];
    const health = new Map<string, HealthRow>();
    for (let more = true, after = NO_ID; more;) {
      const { data, error } = await db.from('whatsapp_channels')
        .select('id, business_id, phone_number, phone_number_id, waba_id, channel_type, connection_method, meta_access_token, meta_token_expires_at')
        .eq('provider', 'meta_cloud').eq('channel_type', 'dedicated').eq('connection_method', 'embedded_signup').eq('is_active', true)
        .not('business_id', 'is', null).gt('id', after).order('id').limit(PAGE);
      if (error) throw error;
      const page = data as Channel[];
      if (page.length) for (const [id, row] of await readHealth(db, page.map(c => c.id))) health.set(id, row);
      channels.push(...page);
      more = page.length === PAGE;
      if (more) after = page[PAGE - 1].id;
    }
    out.numbers = channels.length;
    if (!channels.length) { out.complete = true; return out; }
    // A different order each day, so when a run is cut short every number still gets its turn.
    const queue = channels.map(c => [Math.random(), c] as const).sort((a, b) => a[0] - b[0]).map(([, c]) => c);
    const failure = (err: unknown, channel?: Channel) => {
      out.failed++;
      reportFailure(err, { area: 'cron', op: 'own_number_check', job: 'refresh-meta-tokens', businessId: channel?.business_id });
    };
    const judged: { channel: Channel; verdict: Verdict }[] = [];
    await together(queue, startedAt + ASK_UNTIL_MS, async channel => { judged.push({ channel, verdict: await judge(channel, appId) }); });
    out.checked = judged.length;

    const { held, ours, told } = await whatToHold(db, judged, health);
    out.held = held.size;
    out.waaiio_side = held.size > 0 || ours;
    if (told.length) {
      try { await alertWaaiio(db, 'daily_check', out.checked, told); } catch (err) { failure(err); }
    }
    await together(judged, startedAt + WRITE_UNTIL_MS, async ({ channel, verdict }) => {
      try {
        const known = health.get(channel.id);
        if (held.has(channel.id)) {
          // While it lasts, a hold of our own making starts no 24 hours.
          if (!ours) await markHeld(db, { channelId: channel.id, businessId: channel.business_id }, HELD, known);
          return;
        }
        const now = await record(db, channel, verdict, known, out);
        // In a hold: no email about an unclear number of ours, nor about an earlier block younger than a hold lasts.
        if (ours && verdict.is === 'unknown') return;
        if (out.waaiio_side && known?.status === 'blocked' && now?.status === 'blocked' && Date.parse(now.since) > Date.now() - HOLD_MS) return;
        await notify(db, channel, now);
      } catch (err) {
        failure(err, channel);
      }
    });
    out.complete = !queue.length && !judged.length;
    if (!out.complete) throw new Error('own number check did not finish');
  } catch (err) {
    // Before M565 is applied there is nothing to record in.
    if (isMissingTable(err)) logger.info('[OWN-NUMBER] health records are not set up, check skipped');
    else reportFailure(err, { area: 'cron', op: 'own_number_check', job: 'refresh-meta-tokens' });
  }
  return out;
}
