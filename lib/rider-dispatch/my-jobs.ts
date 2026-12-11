/**
 * Rider multi-job (M613): the rider's own jobs, for "My jobs" on WhatsApp (S-MJ4/S-MJ5), the rider web page and
 * the replies that name every live job (S-W17b, S-W17c). Server only.
 *
 * Reads only the rider's own jobs (by their number). No customer name or phone is ever read here. A caller that
 * answers on a shop's own number passes that number's shops, and only their jobs are returned (F28, F30).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { dropoffArea } from '@/lib/rider-dispatch/places';
import { validZone } from '@/lib/rider-dispatch/time';

export const LIVE_JOB_STATUSES = ['accepted', 'picked_up', 'awaiting_code'] as const;
/** F23: "Delivered today" lists at most this many, newest first, then "+{n} more". */
export const DELIVERED_CAP = 10;

export interface RiderJob {
  id: string; businessId: string; shop: string; ref: string;
  status: 'accepted' | 'picked_up' | 'awaiting_code' | 'delivered';
  /** Drop-off area only (the offer rule from #1344): never a street or house. */
  area: string | null;
  deliveredAt: string | null;
}
export interface RiderJobs { live: RiderJob[]; deliveredToday: RiderJob[] }

type Row = Record<string, unknown>;
const one = <T>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

/**
 * Q5 = A: the start of "today" in the shop's time zone (businesses.timezone, when it is a valid IANA name);
 * otherwise the last 24 hours.
 */
export function startOfToday(zone: string | null | undefined, now = Date.now()): number {
  const tz = validZone(zone);
  if (!tz) return now - 24 * 60 * 60_000;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23',
    hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(now).map(p => [p.type, p.value]));
  const since = (Number(parts.hour) * 60 + Number(parts.minute)) * 60 + Number(parts.second);
  return now - since * 1000 - (now % 1000);
}

const SELECT = 'id, business_id, status, accepted_at, delivered_at, businesses(name, timezone), '
  + 'orders(reference_code, delivery_zone_name, delivery_address, dropoff_address)';

function toJob(r: Row): RiderJob & { zone: string | null } {
  const b = one(r.businesses as Row | Row[] | null);
  const o = one(r.orders as Row | Row[] | null);
  return {
    id: r.id as string, businessId: r.business_id as string, shop: (b?.name as string) || 'Shop',
    ref: (o?.reference_code as string) || '', status: r.status as RiderJob['status'],
    area: dropoffArea((o?.dropoff_address as string) || (o?.delivery_address as string) || null, (o?.delivery_zone_name as string) || null),
    deliveredAt: (r.delivered_at as string) ?? null, zone: (b?.timezone as string) ?? null,
  };
}

/**
 * The rider's live jobs (oldest first) and the jobs they delivered today (newest first). `businessIds` limits
 * both to those shops (a shop's own number). Throws on a read error (callers fail closed).
 */
export async function loadRiderJobs(db: SupabaseClient, phone: string, businessIds: string[] | null = null,
  now = Date.now()): Promise<RiderJobs> {
  let liveQ = db.from('delivery_jobs').select(SELECT).eq('rider_phone', phone).in('status', [...LIVE_JOB_STATUSES])
    .order('accepted_at', { ascending: true }).limit(50);
  // Two days back covers "today" in every time zone; each shop's own midnight is applied below.
  let doneQ = db.from('delivery_jobs').select(SELECT).eq('rider_phone', phone).eq('status', 'delivered')
    .gte('delivered_at', new Date(now - 48 * 60 * 60_000).toISOString()).order('delivered_at', { ascending: false }).limit(200);
  if (businessIds) {
    if (!businessIds.length) return { live: [], deliveredToday: [] };
    liveQ = liveQ.in('business_id', businessIds);
    doneQ = doneQ.in('business_id', businessIds);
  }
  const [liveRes, doneRes] = await Promise.all([liveQ, doneQ]);
  if (liveRes.error || doneRes.error) throw new Error('rider jobs read failed');
  const strip = ({ zone: _zone, ...j }: RiderJob & { zone: string | null }): RiderJob => j;
  const live = ((liveRes.data || []) as unknown as Row[]).map(toJob).map(strip);
  const deliveredToday = ((doneRes.data || []) as unknown as Row[]).map(toJob)
    .filter(j => j.deliveredAt && new Date(j.deliveredAt).getTime() >= startOfToday(j.zone, now))
    .map(strip);
  return { live, deliveredToday };
}

/** The three groups of S-MJ4 (F19), with the F23 cap on "Delivered today". */
export function jobGroups(jobs: RiderJobs, cap = DELIVERED_CAP) {
  return {
    toPickUp: jobs.live.filter(j => j.status === 'accepted'),
    pickedUp: jobs.live.filter(j => j.status === 'picked_up' || j.status === 'awaiting_code'),
    delivered: jobs.deliveredToday.slice(0, cap),
    moreDelivered: Math.max(0, jobs.deliveredToday.length - cap),
  };
}

/** Every reference, shop name and area in the text, kept as is by the translator. */
export function protectedWords(jobs: RiderJobs): string[] {
  return [...jobs.live, ...jobs.deliveredToday].flatMap(j => [j.shop, j.ref, j.area ?? '']).filter(Boolean);
}
