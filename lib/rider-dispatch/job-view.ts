/**
 * Rider dispatch slice C: what a rider or customer message may show about a job, read at send time.
 * Never holds a code (codes come only from svc_dispatch_render_context, for the one person who may see them).
 */
import { summarisePackage, type PackageSummary } from '@/lib/products/package';
import type { SupabaseClient } from '@supabase/supabase-js';
import { stripInvisible } from '@/lib/rider-dispatch/places';

export interface ShopView {
  id: string;
  name: string;
  phone: string | null;
  address: string | null;
  neighborhood: string | null;
  city: string | null;
  timezone: string | null;
  botCode: string | null;
  tier: string | null;
  isWhitelabel: boolean | null;
}

export interface JobView {
  job: {
    id: string; status: string; orderId: string; businessId: string; riderName: string | null; riderPhone: string | null;
    readyAt: string | null; acceptedAt: string | null; pickedUpAt: string | null; deliveredAt: string | null;
    customerNoThanksAt: string | null; trackReplies: number; lastTrackReplyAt: string | null;
  };
  order: { ref: string; customerPhone: string | null; dropoff: string | null; pickup: string | null; area: string | null; userId: string | null; note: string | null };
  shop: ShopView;
}

export async function loadShop(db: SupabaseClient, businessId: string): Promise<ShopView | null> {
  const { data, error } = await db.from('businesses')
    .select('id, name, phone, address, neighborhood, city, timezone, bot_code, subscription_tier, is_whitelabel')
    .eq('id', businessId).maybeSingle();
  if (error || !data) return null;
  const b = data as Record<string, unknown>;
  return { id: b.id as string, name: (b.name as string) || 'the shop', phone: (b.phone as string) ?? null,
    address: (b.address as string) ?? null, neighborhood: (b.neighborhood as string) ?? null, city: (b.city as string) ?? null, timezone: (b.timezone as string) ?? null, botCode: (b.bot_code as string) ?? null,
    tier: (b.subscription_tier as string) ?? null, isWhitelabel: (b.is_whitelabel as boolean) ?? null };
}

export async function loadJobView(db: SupabaseClient, jobId: string): Promise<JobView | null> {
  const { data: j, error } = await db.from('delivery_jobs')
    .select('id, status, order_id, business_id, rider_name, rider_phone, ready_at, accepted_at, picked_up_at, delivered_at, '
      + 'customer_no_thanks_at, track_replies, last_track_reply_at')
    .eq('id', jobId).maybeSingle();
  if (error || !j) return null;
  const job = j as unknown as Record<string, unknown>;
  const [orderRes, shop] = await Promise.all([
    db.from('orders').select('reference_code, delivery_phone, delivery_address, dropoff_address, pickup_address, delivery_zone_name, user_id, notes')
      .eq('id', job.order_id as string).eq('business_id', job.business_id as string).maybeSingle(),
    loadShop(db, job.business_id as string),
  ]);
  if (orderRes.error || !orderRes.data || !shop) return null;
  const o = orderRes.data as Record<string, unknown>;
  return {
    job: {
      id: job.id as string, status: job.status as string, orderId: job.order_id as string, businessId: job.business_id as string,
      riderName: (job.rider_name as string) ?? null, riderPhone: (job.rider_phone as string) ?? null,
      readyAt: (job.ready_at as string) ?? null, acceptedAt: (job.accepted_at as string) ?? null,
      pickedUpAt: (job.picked_up_at as string) ?? null, deliveredAt: (job.delivered_at as string) ?? null,
      customerNoThanksAt: (job.customer_no_thanks_at as string) ?? null, trackReplies: Number(job.track_replies ?? 0),
      lastTrackReplyAt: (job.last_track_reply_at as string) ?? null,
    },
    order: {
      ref: (o.reference_code as string) || '',
      customerPhone: o.delivery_phone ? String(o.delivery_phone).replace(/\D/g, '') : null,
      dropoff: (o.dropoff_address as string) || (o.delivery_address as string) || null,
      pickup: (o.pickup_address as string) || null,
      area: (o.delivery_zone_name as string) || null,
      userId: (o.user_id as string) ?? null,
      note: orderNote(o.notes),
    },
    shop,
  };
}

/**
 * Item lines for the accepted job (S-W12), the count for the offer (S-W10), and the order's package size and
 * weight (M614, F8-F9). The item text and count use the first 30 lines as before; the package summary uses EVERY
 * line, so an order with more than 30 lines is never shown lighter or smaller than it is.
 */
export async function loadItems(db: SupabaseClient, orderId: string): Promise<{ count: number; lines: string; pkg: PackageSummary } | null> {
  const { data, error } = await db.from('order_items').select('quantity, products(name, package_size, weight_grams)').eq('order_id', orderId);
  if (error) return null;
  type Product = { name: string; package_size: string | null; weight_grams: number | null };
  const all = (data || []) as unknown as Array<{ quantity: number; products: Product | Array<Product> | null }>;
  const pkg = summarisePackage(all.map(r => {
    const p = Array.isArray(r.products) ? r.products[0] : r.products;
    return { quantity: Number(r.quantity || 0), package_size: p?.package_size ?? null, weight_grams: p?.weight_grams ?? null };
  }));
  const rows = all.slice(0, 30);
  const count = rows.reduce((n, r) => n + Number(r.quantity || 0), 0);
  const lines = rows.slice(0, 10).map(r => {
    const p = Array.isArray(r.products) ? r.products[0] : r.products;
    return `${r.quantity} × ${p?.name ?? 'item'}`;
  }).join(', ') + (rows.length > 10 ? ' …' : '');
  return { count, lines: lines || '—', pkg };
}

/**
 * The order note a rider may see (Owner 2026-12-10): the customer's note, cut to 300 characters.
 * "Pickup order" is the bot's own marker, not a customer note.
 */
export function orderNote(notes: unknown): string | null {
  const n = typeof notes === 'string' ? stripInvisible(notes).replace(/\s+/g, ' ').trim() : '';
  if (!n || n === 'Pickup order') return null;
  return Array.from(n).slice(0, 300).join('');
}

/**
 * The main item's photo for the accepted job (Owner 2026-12-10): the line with the highest quantity × price,
 * only when that product has an https photo. Null otherwise (nothing extra is sent).
 */
export async function loadMainItemPhoto(db: SupabaseClient, orderId: string): Promise<{ url: string; quantity: number; name: string } | null> {
  const { data, error } = await db.from('order_items').select('quantity, unit_price, products(name, image_url)').eq('order_id', orderId).limit(30);
  if (error || !data?.length) return null;
  type Line = { quantity: number; unit_price: number; products: { name: string; image_url: string | null } | Array<{ name: string; image_url: string | null }> | null };
  let best: Line | null = null;
  for (const r of data as unknown as Line[]) {
    if (!best || Number(r.quantity) * Number(r.unit_price) > Number(best.quantity) * Number(best.unit_price)) best = r;
  }
  const p = best ? (Array.isArray(best.products) ? best.products[0] : best.products) : null;
  const url = p?.image_url ?? '';
  if (!best || !p || !/^https:\/\/\S+$/i.test(url)) return null;
  return { url, quantity: Number(best.quantity), name: p.name || 'item' };
}

/** The customer's first name only for the rider (Owner 2026-12-10); "Customer" when there is none. */
export async function loadCustomerFirstName(db: SupabaseClient, userId: string | null): Promise<string> {
  if (!userId) return 'Customer';
  const { data } = await db.from('profiles').select('first_name').eq('id', userId).maybeSingle();
  const first = stripInvisible(((data ?? {}) as { first_name?: string }).first_name ?? '').trim().split(/\s+/)[0];
  return first ? Array.from(first).slice(0, 40).join('') : 'Customer'; // capped so the job message budget holds
}
