import { NextRequest, NextResponse } from 'next/server';
import { RETURN_LINK_COLUMNS, shopReturnLink, type ReturnLinkShop } from '@/lib/merchants/return-link';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { isSignedInBusinessMember } from '@/lib/api-auth';

/**
 * GET /api/tickets/verify/[code]
 * Returns ticket details + validity status.
 * Optional ?business_id= param to check the ticket belongs to the scanning business.
 * Guest phone is returned only when the signed-in caller is the owner or an
 * active team member of the event's business; otherwise it is left out.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ code: string }> },
) {
  const rateLimit = await rateLimitResponseAsync(getRateLimitKey(req, 'ticket-verify'), 30, 60_000); // 30 per min
  if (rateLimit) return rateLimit;

  const { code } = await params;
  const businessId = req.nextUrl.searchParams.get('business_id');
  const supabase = createServiceClient();

  const { data: ticket, error } = await supabase
    .from('event_tickets')
    .select(`
      id,
      ticket_code,
      ticket_number,
      guest_name,
      guest_phone,
      status,
      scanned_at,
      scanned_by,
      created_at,
      booking_id,
      event:events!event_id (
        id,
        name,
        date,
        time,
        venue,
        image_url,
        self_checkin_enabled,
        business_id,
        businesses!inner ( subscription_tier, is_whitelabel, ${RETURN_LINK_COLUMNS} )
      ),
      booking:bookings!booking_id (
        quantity,
        reference_code
      )
    `)
    .eq('ticket_code', code.toUpperCase())
    .single();

  if (error || !ticket) {
    return NextResponse.json(
      { valid: false, error: 'Ticket not found' },
      { status: 404 },
    );
  }

  const event = ticket.event as any;
  const booking = ticket.booking as any;

  // If business_id provided, verify ticket belongs to this business
  if (businessId && event?.business_id && event.business_id !== businessId) {
    return NextResponse.json(
      { valid: false, error: 'This ticket is not for your event' },
      { status: 403 },
    );
  }

  // Guest phone only for the signed-in owner or team of the event's business.
  // The ?business_id= param above only scopes the scan; it is not proof of who is asking.
  const isBusinessTeam = await isSignedInBusinessMember(req, supabase, event?.business_id);
  const guestPhone = isBusinessTeam ? (ticket.guest_phone || '') : undefined;

  const eventBiz = event?.businesses as unknown as { subscription_tier?: string; is_whitelabel?: boolean | null } & ReturnLinkShop | null;

  return NextResponse.json({
    valid: ticket.status === 'valid',
    ticket: {
      ticket_code: ticket.ticket_code,
      event_name: event?.name || '',
      event_date: event?.date || '',
      event_time: event?.time || null,
      venue: event?.venue || '',
      guest_name: ticket.guest_name || '',
      guest_phone: guestPhone,
      ticket_number: ticket.ticket_number,
      total_tickets: booking?.quantity || 1,
      reference_code: booking?.reference_code || '',
      status: ticket.status,
      scanned_at: ticket.scanned_at,
      scanned_by: ticket.scanned_by,
      self_checkin_enabled: event?.self_checkin_enabled || false,
      image_url: event?.image_url || null,
      subscription_tier: eventBiz?.subscription_tier || 'free',
      is_whitelabel: eventBiz?.is_whitelabel === true,
      return_link: shopReturnLink(eventBiz),
    },
  });
}

/**
 * POST /api/tickets/verify/[code]
 * Check in / mark ticket as used.
 * Only the signed-in owner or an active team member of the event's business
 * can check a ticket in. Guests check themselves in through the WhatsApp bot
 * (lib/bot/handlers/ticket-checkin.ts), not here.
 * Enforces: business staff auth, event-day only, duplicate protection, rate limiting.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ code: string }> },
) {
  // Rate limit: 5 check-in attempts per minute per IP
  const rateLimit = await rateLimitResponseAsync(getRateLimitKey(req, 'ticket-checkin'), 5, 60_000);
  if (rateLimit) return rateLimit;

  const { code } = await params;
  const supabase = createServiceClient();

  // Read optional scanned_by and business_id from body
  let scannedBy: string | null = null;
  let businessId: string | null = null;
  try {
    const body = await req.json();
    scannedBy = body.scanned_by || null;
    businessId = body.business_id || null;
  } catch {
    // No body is fine
  }

  // Fetch ticket with event info
  const { data: ticket, error } = await supabase
    .from('event_tickets')
    .select('id, status, scanned_at, scanned_by, guest_name, event:events!event_id(date, time, business_id)')
    .eq('ticket_code', code.toUpperCase())
    .single();

  if (error || !ticket) {
    return NextResponse.json(
      { success: false, error: 'Ticket not found' },
      { status: 404 },
    );
  }

  const event = ticket.event as any;

  // Verify ticket belongs to scanning business (if business_id provided)
  if (businessId && event?.business_id && event.business_id !== businessId) {
    return NextResponse.json(
      { success: false, error: 'This ticket is not for your event' },
      { status: 403 },
    );
  }

  // Check-in needs the signed-in owner or team of the event's business.
  // The business_id in the body only scopes the scan; it is not proof of who is asking.
  const isBusinessTeam = await isSignedInBusinessMember(req, supabase, event?.business_id);
  if (!isBusinessTeam) {
    return NextResponse.json(
      { success: false, error: 'Please sign in as staff of this business to check in tickets.' },
      { status: 403 },
    );
  }

  if (ticket.status === 'used') {
    return NextResponse.json(
      {
        success: false,
        error: `This ticket was already checked in${ticket.scanned_at ? ` at ${new Date(ticket.scanned_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : ''}${ticket.scanned_by ? ` by ${ticket.scanned_by}` : ''}`,
        scanned_at: ticket.scanned_at,
        scanned_by: ticket.scanned_by,
      },
      { status: 409 },
    );
  }

  if (ticket.status === 'cancelled') {
    return NextResponse.json(
      { success: false, error: 'This ticket has been cancelled' },
      { status: 410 },
    );
  }

  // Event-day check: only allow check-in on event day (with 1hr buffer before)
  if (event?.date) {
    const eventDate = new Date(event.date + 'T00:00:00');
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const eventDay = new Date(eventDate.getFullYear(), eventDate.getMonth(), eventDate.getDate());

    // Allow check-in: event day, or 1 hour before if event has a time
    const bufferMs = 60 * 60 * 1000; // 1 hour
    let earliestCheckin = eventDay;
    if (event.time) {
      const [h, m] = event.time.split(':').map(Number);
      earliestCheckin = new Date(eventDay.getTime() + h * 3600000 + m * 60000 - bufferMs);
    }

    const latestCheckin = new Date(eventDay.getTime() + 24 * 60 * 60 * 1000); // end of event day

    if (now < earliestCheckin) {
      return NextResponse.json(
        { success: false, error: `Check-in is not open yet. It opens on ${eventDate.toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'long' })}.` },
        { status: 403 },
      );
    }

    if (now > latestCheckin) {
      return NextResponse.json(
        { success: false, error: 'Check-in for this event has closed.' },
        { status: 403 },
      );
    }
  }

  // Atomic conditional update: only succeeds if ticket is still 'valid'.
  // Prevents race condition where two concurrent scanners both read 'valid'.
  const now = new Date().toISOString();
  const scanner = scannedBy || 'self';
  const { data: updated, error: updateError } = await supabase
    .from('event_tickets')
    .update({
      status: 'used',
      scanned_at: now,
      scanned_by: scanner,
    })
    .eq('id', ticket.id)
    .eq('status', 'valid')
    .select('id')
    .maybeSingle();

  if (updateError) {
    return NextResponse.json(
      { success: false, error: 'Failed to check in. Please try again.' },
      { status: 500 },
    );
  }

  if (!updated) {
    // Race lost: ticket status changed between our SELECT and UPDATE.
    // Re-read to determine whether it was checked in or cancelled.
    const { data: current, error: reReadError } = await supabase
      .from('event_tickets')
      .select('status, scanned_at, scanned_by')
      .eq('id', ticket.id)
      .single();

    if (reReadError || !current) {
      return NextResponse.json(
        { success: false, error: 'Failed to check in. Please try again.' },
        { status: 500 },
      );
    }

    if (current.status === 'cancelled') {
      return NextResponse.json(
        { success: false, error: 'This ticket has been cancelled' },
        { status: 410 },
      );
    }

    if (current.status === 'used') {
      return NextResponse.json(
        {
          success: false,
          error: `This ticket was already checked in${current.scanned_at ? ` at ${new Date(current.scanned_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : ''}${current.scanned_by ? ` by ${current.scanned_by}` : ''}`,
          scanned_at: current.scanned_at,
          scanned_by: current.scanned_by,
        },
        { status: 409 },
      );
    }

    // Unexpected status — fail closed
    return NextResponse.json(
      { success: false, error: 'Failed to check in. Please try again.' },
      { status: 500 },
    );
  }

  return NextResponse.json({ success: true });
}
