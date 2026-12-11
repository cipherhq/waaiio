/**
 * Own number: many owners failing together points at Waaiio, not at them (Owner, 2026-12-01). Their numbers are
 * held for 24 hours: not marked, owners not told; after that they are handled as usual. Only Meta refusing our
 * app, or our encryption setting, holds for as long as it lasts.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { logAdminAudit } from '@/lib/admin-audit';
import { noticeEmailAccepted } from '@/lib/channels/own-number-notice';
import { reportFailure } from '@/lib/observability/report-failure';
import { wrap } from '@/lib/email/layout';

export const WAAIIO_ALERT_EMAIL = 'support@waaiio.com';

/** Few owners: two or more and at least half of them. Many: more than 3 and more than a quarter. */
export const looksWaaiioSide = (working: number, failing: number): boolean =>
  (failing >= 2 && failing * 2 >= working) || failing > Math.max(3, working / 4);

/** Who counts once: the same owner, or the same Meta account, also through a third shop. Same number = same one. */
export function countOnce(numbers: { owner: string; account: string | null }[]): number[] {
  const parent = new Map<string, string>();
  const root = (x: string): string => { const up = parent.get(x) ?? x; return up === x ? x : root(up); };
  for (const n of numbers) if (n.account) parent.set(root(`account:${n.account}`), root(`owner:${n.owner}`));
  const index = new Map<string, number>();
  return numbers.map(n => {
    const key = root(`owner:${n.owner}`);
    if (!index.has(key)) index.set(key, index.size);
    return index.get(key)!;
  });
}

// ── The alert to Waaiio ──

const ALERTED = 'own_number_waaiio_alerted';
const MOST_ROWS = 50;
/** Not from the email templates: the sender imports this file, and a client page imports the sender. */
const esc = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
export interface AlertRow { shop: string; last4: string; reason: string; businessId: string; channelId: string }
export const alertRow = (r: AlertRow) => `${esc(r.shop)}, number ending in ${r.last4}. Reason: ${esc(r.reason)}. Shop ${r.businessId}, channel ${r.channelId}.`;

/** The rows of these numbers, for an alert. Nothing secret, last 4 digits only. */
async function alertRows(db: SupabaseClient, found: { channelId: string; reason: string }[]): Promise<AlertRow[]> {
  const part = found.slice(0, MOST_ROWS);
  const channels = await db.from('whatsapp_channels').select('id, business_id, phone_number').in('id', part.map(f => f.channelId));
  if (channels.error) throw channels.error;
  const shops = await db.from('businesses').select('id, name').in('id', channels.data.map(c => c.business_id));
  if (shops.error) throw shops.error;
  return part.map(f => {
    const c = channels.data.find(row => row.id === f.channelId);
    return { shop: shops.data.find(row => row.id === c?.business_id)?.name ?? '', last4: String(c?.phone_number ?? '').replace(/\D/g, '').slice(-4),
      reason: f.reason, businessId: c?.business_id ?? '', channelId: f.channelId };
  });
}

/** Once a day for each kind; a refused email is tried again at the next occasion (at most 5 times a day). */
export async function alertWaaiio(db: SupabaseClient, kind: 'daily_check' | 'live_sends', checked: number | null, found: { channelId: string; reason: string }[]): Promise<void> {
  reportFailure(Object.assign(new Error('own numbers failing together'), { code: 'waaiio_side' }), { area: 'cron', op: `own_number_${kind}` });
  const since = new Date(Date.now() - 20 * 3_600_000).toISOString();
  const sent = await db.from('admin_audit_logs').select('id').eq('action', ALERTED).eq('entity_type', kind).gte('created_at', since).limit(1);
  if (sent.error) throw sent.error;
  if (sent.data?.length) return;
  const { data: mayTry, error } = await db.rpc('own_number_take', { p_key: `own_number:alert:${kind}`, p_limit: 5, p_window: '20 hours' });
  if (error) throw error;
  if (mayTry !== true) return;
  const reasons = found.map(f => f.reason);
  const counts = [...new Set(reasons)].sort().map(code => `${code}: ${reasons.filter(r => r === code).length}`).join(', ');
  const rows = await alertRows(db, found);
  // Waaiio's own inbox: the shared layout with no "why you got this" line.
  const accepted = await noticeEmailAccepted(WAAIIO_ALERT_EMAIL, 'Several shops’ own WhatsApp numbers are failing', wrap(
    `<p>This may be on Waaiio’s side, so ${kind === 'live_sends'
      ? 'shops marked for failing sends in the last 24 hours were unmarked. An owner may already have been emailed.'
      : 'the shops below were not marked and their owners were not emailed about it.'} Check our Meta app and encryption key.</p><p>${
      kind === 'live_sends' ? 'Found while sending' : `Checked today: ${checked}`}. ${counts}.</p><p>${
      rows.map(alertRow).join('<br>')}${found.length > rows.length ? `<br>And ${found.length - rows.length} more.` : ''}</p>`, { whyLine: 'none' }));
  if (!accepted) throw new Error('own number alert not sent');
  await logAdminAudit({ actorId: null, action: ALERTED, entityType: kind, details: {} });
}
