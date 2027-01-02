import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { syncAllNoticeAddresses } from '@/lib/channels/own-number-notice';
import { cleanUpOwnNumberAttempts } from '@/lib/channels/own-number-cleanup';
import { retryOwnerNotices } from '@/lib/channels/own-number-notify';
import { eraseLeftNumberKeys } from '@/lib/channels/own-number-erase';
import { reportFailure } from '@/lib/observability/report-failure';
import { topUpClassSessions, withinMs } from '@/lib/classes/top-up-sessions';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  const startedAt = Date.now();

  // Own number (M565): compare every confirmed notice email with the account email, erase the keys of ended
  // attempts and old PINs, and settle owner emails. M596: erase the keys of left numbers whose 30 days ended and
  // old limit counters. Beside the older steps, so an error there skips nothing here.
  const ownNumber = Promise.all([syncAllNoticeAddresses(), cleanUpOwnNumberAttempts(), retryOwnerNotices(), eraseLeftNumberKeys()]);
  // #1818: top up class sessions 28 days ahead (the generator only ran on create/edit). Beside the other steps and
  // wrapped, so its failure never fails the rest of the route; it stops starting classes after 40 s of the 60 s limit,
  // and the route stops waiting for it at 45 s even if a database call never answers.
  const classSessions = withinMs(45_000, Promise.resolve().then(() => topUpClassSessions(createServiceClient(), { deadlineMs: startedAt + 40_000 }))).catch((err) => {
    reportFailure(err, { area: 'cron', op: 'class_sessions_top_up', job: 'cleanup' });
    return { error: true as const };
  });
  const records = await cleanUpRecords().finally(() => Promise.allSettled([ownNumber, classSessions]));
  const [noticeAddresses, ownNumberAttempts, ownNumberNotices, leftNumberKeys] = await ownNumber;

  return NextResponse.json({ ok: true, noticeAddresses, ownNumberAttempts, ownNumberNotices, leftNumberKeys, ...records, classSessions: await classSessions });
}

async function cleanUpRecords() {
  const supabase = createServiceClient();

  // ── 1. Expire stale pending bookings older than 48 hours ──
  const staleDate = new Date();
  staleDate.setHours(staleDate.getHours() - 48);

  // First, fetch stale pending bookings (before cancelling) to restore tickets
  // #736 Finding 6: Exclude paid bookings awaiting merchant approval
  // (deposit_status='paid' means merchant verified funds but hasn't approved fulfillment yet)
  const { data: candidateBookings } = await supabase
    .from('bookings')
    .select('id, event_id, quantity, flow_type')
    .eq('status', 'pending')
    .neq('deposit_status', 'paid')
    .lt('created_at', staleDate.toISOString());

  // Own-number 7-day hold (M595, contract #736 §5.4): a booking whose bank transfer is held stays pending,
  // so staff can still confirm it. Skipped from both the ticket restore and the cancel. If the held list
  // cannot be read, no booking is cancelled this run (they are picked up tomorrow).
  let heldBookingIds = new Set<string>();
  let heldReadFailed = false;
  if (candidateBookings && candidateBookings.length > 0) {
    const { data: held, error: heldErr } = await supabase.rpc('svc_own_number_held_transfers', {
      p_booking_ids: candidateBookings.map((b) => b.id),
    });
    if (heldErr) heldReadFailed = true;
    else heldBookingIds = new Set(((held ?? []) as { booking_id: string | null }[]).flatMap((h) => (h.booking_id ? [h.booking_id] : [])));
  }
  const staleBookings = heldReadFailed ? [] : (candidateBookings ?? []).filter((b) => !heldBookingIds.has(b.id));

  // Cancel them (same filter — exclude paid-awaiting-approval), only the bookings read and checked above,
  // so a held booking is never cancelled. In batches of 100 ids to keep each request short.
  const expiredBookings: { id: string }[] = [];
  for (let i = 0; i < staleBookings.length; i += 100) {
    const { data: batch } = await supabase
      .from('bookings')
      .update({ status: 'cancelled' })
      .in('id', staleBookings.slice(i, i + 100).map((b) => b.id))
      .eq('status', 'pending')
      .neq('deposit_status', 'paid')
      .lt('created_at', staleDate.toISOString())
      .select('id');
    if (batch) expiredBookings.push(...batch);
  }

  // Atomically restore tickets_sold for stale ticketing bookings
  let ticketsRestored = 0;
  if (staleBookings && staleBookings.length > 0) {
    for (const booking of staleBookings) {
      if (booking.flow_type === 'ticketing' && booking.event_id && booking.quantity) {
        await supabase.rpc('restore_tickets_sold', {
          p_event_id: booking.event_id,
          qty: booking.quantity,
        });
        ticketsRestored += booking.quantity;
      }
    }
  }

  // ── 1b. Cancel stale pending orders older than 48 hours (atomic per-order) ──
  // Uses cancel_stale_order_atomic RPC which:
  //   - Locks order, verifies still pending + stale + no successful payment
  //   - Restores stock ONLY if canonical stock marker exists
  //   - Cancels order atomically (crash-safe, concurrent-safe)
  const { data: staleOrders } = await supabase
    .from('orders')
    .select('id')
    .eq('status', 'pending')
    .lt('created_at', staleDate.toISOString());

  let ordersCancelled = 0;
  let ordersStockRestored = 0;
  if (staleOrders && staleOrders.length > 0) {
    for (const order of staleOrders) {
      const { data: result, error } = await supabase.rpc('cancel_stale_order_atomic', {
        p_order_id: order.id,
      });

      if (error) {
        continue;
      }

      if (result?.cancelled) {
        ordersCancelled++;
        if (result.stock_restored) ordersStockRestored++;
      }
    }
  }

  // ── 2. Clean up old processed webhook events (older than 30 days) ──
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const { data: deletedEvents } = await supabase
    .from('processed_webhook_events')
    .delete()
    .lt('processed_at', thirtyDaysAgo.toISOString())
    .select('id');

  // ── 3. Clean up expired sessions/conversation states older than 7 days ──
  const sevenDaysAgo = new Date();
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

  const { data: deletedSessions } = await supabase
    .from('conversation_states')
    .delete()
    .lt('updated_at', sevenDaysAgo.toISOString())
    .select('id');

  // ── 4. Remove one-time codes that expired over an hour ago (M246) ──
  const { error: codesError } = await supabase.rpc('cleanup_expired_otp_challenges');
  if (codesError) reportFailure(codesError, { area: 'cron', op: 'cleanup_expired_codes', job: 'cleanup' });

  return {
    expiredBookings: expiredBookings?.length || 0,
    ticketsRestored,
    ordersCancelled,
    ordersStockRestored,
    deletedWebhookEvents: deletedEvents?.length || 0,
    deletedStaleSessions: deletedSessions?.length || 0,
  };
}
