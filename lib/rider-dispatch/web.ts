/**
 * Rider dispatch slice D: the rider web (F53–F57, F68, S23). Server only.
 *
 * Sign-in is a reverse code confirmed by a Yes tap on WhatsApp (M599 rider_web_login_*). The session is a
 * random 256-bit token in a `__Host-` cookie; the database keeps only its keyed hash. It is not a Supabase
 * sign-in and never reads or sets the Supabase cookie. Every action re-reads the session through
 * svc_rider_web_session_get (revoked, 12 h, suspended, no Invited/Active/Paused link left → ended, F57) and
 * acts through the same svc_ functions as WhatsApp. The client never sends a business id: a shop is named by
 * the rider's own link id, checked against the session's rider.
 */
import { randomBytes, randomInt } from 'crypto';
import type { NextRequest } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { hashRiderPhone, hashRiderWeb, maskPhone } from '@/lib/rider-dispatch/server';
import { drainDispatchOutbox } from '@/lib/rider-dispatch/outbox';
import { packageText } from '@/lib/products/package';
import { loadItems, loadJobView, loadCustomerFirstName, loadMainItemPhoto } from '@/lib/rider-dispatch/job-view';
import { dropoffArea, mapLink, pickupArea } from '@/lib/rider-dispatch/places';
import { windowEnd, windowOpen, shopLink } from '@/lib/rider-dispatch/recipients';
import { clockOrRelative } from '@/lib/rider-dispatch/time';
import { RIDER_WEB } from '@/lib/rider-dispatch/web-copy';
import { loadRiderJobs, DELIVERED_CAP, LIVE_JOB_STATUSES } from '@/lib/rider-dispatch/my-jobs';

export const RIDER_SESSION_COOKIE = '__Host-rider_session';
export const RIDER_LOGIN_COOKIE = '__Host-rider_login';
export const SESSION_SECONDS = 12 * 60 * 60;
export const LOGIN_SECONDS = 10 * 60;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

/** Cookie options: host-only, Secure, httpOnly, SameSite=Lax, path / (the `__Host-` prefix requires all of it). */
export const cookieOptions = (maxAge: number) => ({ httpOnly: true, secure: true, sameSite: 'lax' as const, path: '/', maxAge });

/** A random 256-bit token, base64url (43 characters). */
export const newToken = () => randomBytes(32).toString('base64url');

/** F53: six digits from a strong random source. */
export const newLoginCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');

const PHRASE_A = ['blue', 'green', 'red', 'gold', 'pink', 'silver', 'orange', 'purple', 'brown', 'white'];
const PHRASE_B = ['mango', 'lemon', 'apple', 'guava', 'melon', 'cherry', 'peach', 'banana', 'coconut', 'orange'];
/** F53: the two-word check phrase shown on the page and in the WhatsApp prompt (never a secret). */
export function newCheckPhrase(): string {
  const a = PHRASE_A[randomInt(0, PHRASE_A.length)];
  let b = PHRASE_B[randomInt(0, PHRASE_B.length)];
  if (b === a) b = 'mango';
  return `${a} ${b}`;
}

/**
 * S23: CSRF. A state-changing rider route needs an Origin header naming this site (SameSite=Lax is the other
 * half). Stricter than the site-wide middleware check, which lets a missing Origin through.
 */
export function sameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  const allowed = new Set<string>([request.nextUrl.origin]);
  const app = process.env.NEXT_PUBLIC_APP_URL;
  if (app) {
    try {
      const o = new URL(app).origin;
      allowed.add(o);
      allowed.add(o.includes('://www.') ? o.replace('://www.', '://') : o.replace('://', '://www.'));
    } catch { /* ignore a bad setting */ }
  }
  return allowed.has(origin);
}

/** The network address as Vercel saw it, else the first forwarded address (local development). */
export function clientAddress(request: NextRequest): string {
  const h = request.headers;
  return h.get('x-vercel-forwarded-for')?.split(',')[0]?.trim() || h.get('x-real-ip')?.trim()
    || h.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
}

export interface RiderWebSession { sessionId: string; riderId: string; phone: string; expiresAt: string }

/** The session read itself failed (a database error): the session may still be valid, so keep the cookie. */
export class RiderSessionUnavailable extends Error {
  constructor() { super('rider session read failed'); this.name = 'RiderSessionUnavailable'; }
}

/**
 * The rider session from the `__Host-rider_session` cookie, re-checked in the database. Null only when the
 * database says there is none (signed out, 12 h, suspended, no link left); throws RiderSessionUnavailable when
 * the read fails, so a passing error never ends a valid session (B P2-1).
 */
export async function readRiderSession(db: SupabaseClient, request: NextRequest): Promise<RiderWebSession | null> {
  const token = request.cookies.get(RIDER_SESSION_COOKIE)?.value;
  if (!token || !TOKEN_RE.test(token)) return null;
  const { data, error } = await db.rpc('svc_rider_web_session_get', { p_token_hash: hashRiderWeb('session', token) });
  if (error) {
    logger.withContext({ op: 'rider_web.session_get', ...safeLogErrorContext(error) }).error('[RIDER-WEB] Session read failed');
    throw new RiderSessionUnavailable();
  }
  const s = data as { session_id?: string; rider_id?: string; rider_phone?: string; expires_at?: string } | null;
  if (!s?.session_id || !s.rider_id || !s.rider_phone) return null;
  return { sessionId: s.session_id, riderId: s.rider_id, phone: s.rider_phone, expiresAt: s.expires_at ?? '' };
}

// ── What the page shows (F55, F68) ───────────────────────────────────────────────────────────────────

export interface WebInvite { inviteId: string; shop: string }
export interface WebShop { linkId: string; shop: string; status: 'on' | 'off' | 'paused'; link: string }
export interface WebOffer { offerToken: string; shop: string; pickupArea: string | null; dropoffArea: string | null; items: number; pkg: string | null; ref: string }
export interface WebJob {
  jobId: string; offerToken: string | null; shop: string; ref: string; status: 'accepted' | 'picked_up' | 'awaiting_code';
  pickup: string; pickupMap: string | null; dropoff: string; dropoffMap: string | null; customer: string; customerPhone: string;
  items: string; pkg: string | null; note: string | null; ready: string; shopPhone: string | null; pickupCode: string | null;
  photo: { url: string; caption: string } | null;
}
export interface WebDelivered { shop: string; ref: string }
export interface RiderOverview {
  last4: string; invites: WebInvite[]; shops: WebShop[]; offers: WebOffer[];
  /** Every live job, oldest first, each with its own buttons and code box (F22). */
  jobs: WebJob[];
  /** Delivered today, newest first, at most DELIVERED_CAP, then moreDelivered (F23, Q5). */
  delivered: WebDelivered[]; moreDelivered: number;
  /** "Jobs at once" (F3). The rider's own setting: never shown to a shop (F27). */
  maxJobs: number;
}

type Row = Record<string, unknown>;
const one = <T>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

/**
 * Shops that block this number, or that it opted out of, are hidden at once (F57). The database decides, with
 * the same rule dispatch uses (M599 dispatch_rider_barred via M611 svc_rider_barred_shops): no list is read here.
 */
const BARRED_BATCH = 200;
export async function barredShops(db: SupabaseClient, phone: string, businessIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  // The database takes at most 200 shops a call (it refuses more, never answers "none barred").
  for (let i = 0; i < businessIds.length; i += BARRED_BATCH) {
    const { data, error } = await db.rpc('svc_rider_barred_shops', { p_phone: phone, p_business_ids: businessIds.slice(i, i + BARRED_BATCH) });
    if (error) throw new Error('block read failed');
    for (const id of (data as string[] | null) ?? []) out.add(String(id));
  }
  return out;
}

/** The rider's own links that the page may show: Invited, Active, Paused, not barred. */
async function visibleLinks(db: SupabaseClient, s: RiderWebSession) {
  const { data, error } = await db.from('business_staff')
    .select('id, business_id, rider_status, is_active, businesses(name, bot_code, neighborhood, city)')
    .eq('rider_id', s.riderId).eq('is_rider', true).eq('rider_phone', s.phone).in('rider_status', ['invited', 'active', 'paused']);
  if (error) throw new Error('links read failed');
  const links = ((data || []) as Row[]).map(r => {
    const b = one(r.businesses as Row | Row[] | null);
    return { linkId: r.id as string, businessId: r.business_id as string, status: r.rider_status as string,
      isActive: r.is_active !== false, shop: (b?.name as string) || 'Shop', botCode: (b?.bot_code as string) ?? null,
      pickupArea: pickupArea(b?.neighborhood as string | null, b?.city as string | null) };
  });
  const barred = await barredShops(db, s.phone, links.map(l => l.businessId));
  return links.filter(l => !barred.has(l.businessId));
}

export async function loadRiderOverview(db: SupabaseClient, s: RiderWebSession): Promise<RiderOverview> {
  const links = await visibleLinks(db, s);
  const shownShops = new Set(links.map(l => l.businessId));
  const shopName = new Map(links.map(l => [l.businessId, l.shop]));
  const shopArea = new Map(links.map(l => [l.businessId, l.pickupArea]));

  const [invitesRes, shiftsRes, offersRes, riderRes, jobs] = await Promise.all([
    db.from('rider_invites').select('id, business_id, staff_id, expires_at')
      .eq('rider_id', s.riderId).is('used_at', null).gt('expires_at', new Date().toISOString()),
    db.from('rider_shifts').select('business_id').eq('rider_phone', s.phone).is('ended_at', null),
    db.from('delivery_offers').select('offer_token, job_id, business_id, expires_at, delivery_jobs(status, order_id, orders(reference_code, delivery_zone_name, delivery_address, dropoff_address))')
      .eq('rider_phone', s.phone).eq('status', 'offered').gt('expires_at', new Date().toISOString()).limit(20),
    db.from('riders').select('max_jobs').eq('id', s.riderId).maybeSingle(),
    loadRiderJobs(db, s.phone),
  ]);
  if (invitesRes.error || shiftsRes.error || offersRes.error || riderRes.error) throw new Error('overview read failed');

  const invitedLink = new Set(links.filter(l => l.status === 'invited').map(l => l.linkId));
  const invites: WebInvite[] = ((invitesRes.data || []) as Row[])
    .filter(i => invitedLink.has(i.staff_id as string))
    .map(i => ({ inviteId: i.id as string, shop: shopName.get(i.business_id as string) ?? 'Shop' }));

  const onDuty = new Set(((shiftsRes.data || []) as Row[]).map(r => r.business_id as string));
  const shops: WebShop[] = links.filter(l => l.status !== 'invited').map(l => ({
    linkId: l.linkId, shop: l.shop, link: shopLink(l.botCode, l.businessId),
    status: l.status === 'paused' || !l.isActive ? 'paused' : onDuty.has(l.businessId) ? 'on' : 'off',
  }));

  const offers: WebOffer[] = [];
  for (const o of (offersRes.data || []) as Row[]) {
    const job = one(o.delivery_jobs as Row | Row[] | null);
    if (!job || job.status !== 'offered' || !shownShops.has(o.business_id as string)) continue;
    const order = one(job.orders as Row | Row[] | null);
    const items = await loadItems(db, job.order_id as string);
    offers.push({ offerToken: o.offer_token as string, shop: shopName.get(o.business_id as string) ?? 'Shop',
      pickupArea: shopArea.get(o.business_id as string) ?? null,
      dropoffArea: dropoffArea((order?.dropoff_address as string) || (order?.delivery_address as string) || null, (order?.delivery_zone_name as string) || null),
      items: items?.count ?? 0, pkg: packageText(items?.pkg), ref: (order?.reference_code as string) || '' });
  }

  // The web shows every shop the rider may see (F55), never a barred one (F57).
  const live = jobs.live.filter(j => shownShops.has(j.businessId));
  const views = (await Promise.all(live.map(j => liveJobView(db, s, j.id)))).filter((v): v is WebJob => !!v);
  const done = jobs.deliveredToday.filter(j => shownShops.has(j.businessId));
  return { last4: s.phone.slice(-4), invites, shops, offers, jobs: views,
    delivered: done.slice(0, DELIVERED_CAP).map(j => ({ shop: j.shop, ref: j.ref })),
    moreDelivered: Math.max(0, done.length - DELIVERED_CAP),
    maxJobs: Number(((riderRes.data as Row | null)?.max_jobs as number | undefined) ?? 1) };
}

/** F55/F33: the rider's live job, full details only while it is theirs; the pickup code only while accepted (S-W75). */
async function liveJobView(db: SupabaseClient, s: RiderWebSession, jobId: string): Promise<WebJob | null> {
  const view = await loadJobView(db, jobId);
  if (!view || view.job.riderPhone !== s.phone) return null;
  const status = view.job.status as WebJob['status'];
  if (!(LIVE_JOB_STATUSES as readonly string[]).includes(status)) return null;
  const [items, customer, photo, offerRes, codeRes] = await Promise.all([
    loadItems(db, view.job.orderId),
    loadCustomerFirstName(db, view.order.userId),
    loadMainItemPhoto(db, view.job.orderId),
    db.from('delivery_offers').select('offer_token').eq('job_id', jobId).eq('rider_phone', s.phone).eq('status', 'accepted').limit(1).maybeSingle(),
    status === 'accepted' ? pickupCodeFor(db, s, jobId) : Promise.resolve(null),
  ]);
  const pickupCode = codeRes;
  const { shop, order } = view;
  const ready = !view.job.readyAt || new Date(view.job.readyAt).getTime() <= Date.now()
    ? RIDER_WEB.readyNow : RIDER_WEB.readyAt(clockOrRelative(view.job.readyAt, shop.timezone));
  return {
    jobId,
    offerToken: ((offerRes.data as Row | null)?.offer_token as string) ?? null,
    shop: shop.name, ref: order.ref, status,
    pickup: order.pickup || shop.address || shop.name, pickupMap: mapLink(order.pickup || shop.address),
    dropoff: order.dropoff || '—', dropoffMap: mapLink(order.dropoff), customer,
    customerPhone: order.customerPhone ? `+${order.customerPhone}` : '—', items: items?.lines ?? '—', pkg: packageText(items?.pkg), note: order.note, ready,
    shopPhone: shop.phone, pickupCode,
    photo: photo ? { url: photo.url, caption: `${photo.quantity} × ${photo.name}` } : null,
  };
}

/**
 * S-W75: the same rule as M599 dispatch_render_context — only the assigned rider, only while the job is
 * accepted, only the code of the current assignment (a job given to another rider gets a new code).
 */
async function pickupCodeFor(db: SupabaseClient, s: RiderWebSession, jobId: string): Promise<string | null> {
  const [jobRes, secRes] = await Promise.all([
    db.from('delivery_jobs').select('version').eq('id', jobId).eq('rider_phone', s.phone).eq('status', 'accepted').maybeSingle(),
    db.from('delivery_job_secrets').select('pickup_code, pickup_assignment').eq('job_id', jobId).maybeSingle(),
  ]);
  const job = jobRes.data as Row | null;
  const sec = secRes.data as Row | null;
  if (jobRes.error || secRes.error || !job || !sec) return null;
  return sec.pickup_assignment === job.version && typeof sec.pickup_code === 'string' ? sec.pickup_code : null;
}

// ── Actions (same functions as WhatsApp) ─────────────────────────────────────────────────────────────

export type RiderWebAction =
  | { type: 'invite'; inviteId: string; choice: 'accept' | 'decline' | 'block' }
  | { type: 'on_duty' | 'off_duty' | 'leave'; linkId: string }
  | { type: 'job'; offerToken: string; choice: 'accept' | 'decline' | 'show_pickup_code' | 'delivered' }
  | { type: 'code'; code: string; jobId: string }
  | { type: 'max_jobs'; n: number };

/** Parses the request body. Anything else (a business id included) is refused. */
export function parseAction(body: unknown): RiderWebAction | null {
  const b = (body ?? {}) as Row;
  if ('businessId' in b || 'business_id' in b) return null; // S23: never a business id from the client
  switch (b.type) {
    case 'invite':
      return isUuid(b.inviteId) && ['accept', 'decline', 'block'].includes(b.choice as string)
        ? { type: 'invite', inviteId: b.inviteId, choice: b.choice as 'accept' | 'decline' | 'block' } : null;
    case 'on_duty': case 'off_duty': case 'leave':
      return isUuid(b.linkId) ? { type: b.type, linkId: b.linkId } : null;
    case 'job':
      return isUuid(b.offerToken) && ['accept', 'decline', 'show_pickup_code', 'delivered'].includes(b.choice as string)
        ? { type: 'job', offerToken: b.offerToken, choice: b.choice as 'accept' | 'decline' | 'show_pickup_code' | 'delivered' } : null;
    case 'code':
      // F16: the code box sits under its job and always names it; a code without a job id is refused.
      return typeof b.code === 'string' && /^\d{4}$/.test(b.code) && isUuid(b.jobId) ? { type: 'code', code: b.code, jobId: b.jobId } : null;
    case 'max_jobs':
      return Number.isInteger(b.n) && (b.n as number) >= 1 && (b.n as number) <= 10 ? { type: 'max_jobs', n: b.n as number } : null;
    default:
      return null;
  }
}

/** The answer the page shows: a message (wording key resolved here) and whether the session ended. */
/** `link` is the one server-built link in `message` that the page may make tappable (S-W47's shop link). */
export interface ActionResult { ok: boolean; message: string | null; link?: string; ended?: boolean; askCode?: boolean }

const JOB_REPLIES: Record<string, string> = {
  taken: RIDER_WEB.taken, too_late: RIDER_WEB.closed, invalid: RIDER_WEB.closed, already_accepted: RIDER_WEB.alreadyAccepted,
};

/** A job's order reference (F17), read only for a job of this rider. */
async function refOf(db: SupabaseClient, s: RiderWebSession, jobId: unknown): Promise<string> {
  if (!isUuid(jobId)) return '';
  const { data } = await db.from('delivery_jobs').select('orders(reference_code)').eq('id', jobId).eq('rider_phone', s.phone).maybeSingle();
  return (one((data as Row | null)?.orders as Row | Row[] | null)?.reference_code as string) ?? '';
}

async function shopNameOf(db: SupabaseClient, businessId: unknown): Promise<string> {
  if (!isUuid(businessId)) return 'the shop';
  const { data } = await db.from('businesses').select('name').eq('id', businessId).maybeSingle();
  return ((data as Row | null)?.name as string) || 'the shop';
}

export async function runAction(db: SupabaseClient, s: RiderWebSession, a: RiderWebAction): Promise<ActionResult> {
  const result = await act(db, s, a);
  // The WhatsApp confirmations the action queued go out now; the timer is the backstop.
  await drainDispatchOutbox(db, { limit: 20, budgetMs: 8_000 });
  return result;
}

async function act(db: SupabaseClient, s: RiderWebSession, a: RiderWebAction): Promise<ActionResult> {
  if (a.type === 'invite') {
    // The invite must be one the page shows: this rider's, for a shop that does not bar the number (F57).
    const { data: inv, error: invErr } = await db.from('rider_invites').select('staff_id')
      .eq('id', a.inviteId).eq('rider_id', s.riderId).maybeSingle();
    if (invErr) throw new Error('invite read failed');
    const shown = inv && (await visibleLinks(db, s)).some(l => l.linkId === (inv as Row).staff_id && l.status === 'invited');
    if (!shown) return { ok: false, message: RIDER_WEB.inviteExpired };
    const { data, error } = await db.rpc('svc_rider_invite_respond', { p_invite_id: a.inviteId, p_code_hash: null, p_phone: null,
      p_channel_id: null, p_context_message_id: null, p_web_session_id: s.sessionId, p_action: a.choice, p_phone_hash: hashRiderPhone(s.phone) });
    if (error) throw new Error('invite answer failed');
    const reply = (data as { reply?: string } | null)?.reply;
    if (reply === 'session_ended') return { ok: false, message: null, ended: true };
    if (reply === 'invite_expired' || reply === 'invalid') return { ok: false, message: RIDER_WEB.inviteExpired };
    return { ok: true, message: null };
  }
  if (a.type === 'job') {
    const { data, error } = await db.rpc('svc_dispatch_rider_action', { p_offer_token: a.offerToken, p_phone: null, p_channel_id: null,
      p_web_session_id: s.sessionId, p_action: a.choice, p_context_message_id: null });
    if (error) throw new Error('rider action failed');
    const r = (data ?? {}) as { reply?: string; held?: number; max_jobs?: number; job_id?: string; business_id?: string };
    const reply = r.reply ?? '';
    if (reply === 'session_ended') return { ok: false, message: null, ended: true };
    if (reply === 'busy') return { ok: false, message: RIDER_WEB.full(Number(r.held ?? 0), Number(r.max_jobs ?? 1)) }; // S-MJ3
    if (reply === 'code_prompt') return { ok: true, message: null, askCode: true };
    if (reply === 'code_locked') {
      return { ok: false, message: RIDER_WEB.codeLocked(await refOf(db, s, r.job_id), await shopNameOf(db, r.business_id)) };
    }
    if (reply === 'code_limit') return { ok: false, message: null };
    if (JOB_REPLIES[reply]) return { ok: false, message: JOB_REPLIES[reply] };
    return { ok: true, message: null };
  }
  if (a.type === 'max_jobs') {
    // F3: the same function as WhatsApp's Max jobs list; the last save wins.
    const { data, error } = await db.rpc('svc_rider_set_max_jobs', { p_phone: null, p_channel_id: null,
      p_web_session_id: s.sessionId, p_max: a.n });
    if (error) throw new Error('max jobs save failed');
    const r = (data ?? {}) as { reply?: string; max_jobs?: number };
    if (r.reply === 'session_ended') return { ok: false, message: null, ended: true };
    if (r.reply !== 'saved') return { ok: false, message: RIDER_WEB.tapFailed }; // not a job: the generic "didn't go through" (B P3-8)
    return { ok: true, message: RIDER_WEB.maxJobsSaved(Number(r.max_jobs ?? a.n)) };
  }
  if (a.type === 'code') {
    // F16: checked against this job only (the database also checks it is this rider's and waiting for a code).
    const { data, error } = await db.rpc('svc_dispatch_delivery_code', { p_phone: null, p_channel_id: null,
      p_web_session_id: s.sessionId, p_code: a.code, p_job_id: a.jobId });
    if (error) throw new Error('delivery code failed');
    const r = (data ?? {}) as { reply?: string; tries_left?: number; business_id?: string; job_id?: string };
    const ref = r.job_id ? await refOf(db, s, r.job_id) : '';
    switch (r.reply) {
      case 'session_ended': return { ok: false, message: null, ended: true };
      case 'code_wrong': return { ok: false, message: RIDER_WEB.codeWrong(ref, Number(r.tries_left ?? 0)) };
      case 'code_locked': return { ok: false, message: RIDER_WEB.codeLocked(ref, await shopNameOf(db, r.business_id)) };
      case 'code_time_up': return { ok: false, message: RIDER_WEB.codeTimeUp(ref) };
      case 'too_late': case 'not_awaiting': case 'tap_delivered': case 'invalid': return { ok: false, message: RIDER_WEB.closed };
      default: return { ok: true, message: null };
    }
  }
  // Shop actions: the shop is the rider's own link, never a business id from the page.
  const link = (await visibleLinks(db, s)).find(l => l.linkId === a.linkId && l.status !== 'invited');
  if (!link) return { ok: false, message: RIDER_WEB.closed };
  if (a.type === 'leave') {
    const { data, error } = await db.rpc('svc_rider_leave', { p_phone: s.phone, p_business_id: link.businessId, p_via: 'web',
      p_phone_hash: hashRiderPhone(s.phone), p_channel_id: null });
    if (error) throw new Error('leave failed');
    return (data as { ok?: boolean } | null)?.ok ? { ok: true, message: null } : { ok: false, message: RIDER_WEB.closed };
  }
  if (a.type === 'off_duty') {
    const { data, error } = await db.rpc('svc_rider_clock_out', { p_phone: s.phone, p_channel_id: null, p_business_id: link.businessId });
    if (error) throw new Error('clock out failed');
    // S-W17b names this shop's live jobs only (F18, F64).
    const ids = ((data as { live_jobs?: string[] | null } | null)?.live_jobs ?? []);
    const refs: string[] = [];
    for (const id of ids) {
      const view = await loadJobView(db, id);
      if (view?.job.riderPhone === s.phone && view.job.businessId === link.businessId) refs.push(view.order.ref);
    }
    if (refs.length) return { ok: true, message: refs.length === 1 ? RIDER_WEB.keepJob(refs[0]) : RIDER_WEB.keepJobs(refs) };
    return { ok: true, message: null };
  }
  // F56: On duty from the web counts only where the rider's WhatsApp window with that shop's number is open.
  if (link.status !== 'active' || !link.isActive) return { ok: false, message: RIDER_WEB.closed };
  const resolved = await new ChannelResolver(db).resolveByBusinessId(link.businessId);
  const channelId = resolved?.channel?.id;
  const open = channelId ? windowOpen(await windowEnd(db, channelId, s.phone)) : false;
  if (!channelId || !open) {
    const url = shopLink(link.botCode, link.businessId);
    return { ok: false, message: RIDER_WEB.needWhatsApp(link.shop, url), link: url };
  }
  const { data, error } = await db.rpc('svc_rider_clock_in', { p_phone: s.phone, p_channel_id: channelId, p_business_ids: [link.businessId] });
  if (error) throw new Error('clock in failed');
  const on = ((data as { on?: string[] } | null)?.on ?? []);
  if (!on.includes(link.businessId)) {
    logger.withContext({ op: 'rider_web.clock_in_skipped', rider: maskPhone(s.phone) }).info('[RIDER-WEB] On duty refused for this shop');
    return { ok: false, message: RIDER_WEB.closed };
  }
  return { ok: true, message: null };
}
