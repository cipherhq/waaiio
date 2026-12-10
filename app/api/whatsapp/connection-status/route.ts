import { ownNumberEnvOn, ownNumberOpenFor, ownNumberStep, ownNumberText, type OwnNumberCode } from '@/lib/channels/own-number-connect';
import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';

/**
 * GET /api/whatsapp/connection-status?business_id=...
 *
 * Safe projection of candidate + active channel status (R9 §7).
 * Returns only: candidate_id, connection_source, status, masked phone,
 * updated_at, a user-safe failure message, and what the owner may do with an own
 * number: `available` (connect, the switch is on for this shop), `refresh`
 * (reconnect the number the shop has, always), `change` (S7c: change to another own number, a connected shop
 * while the switch is on for it, as discover checks) or why not (`refusal`). No secrets.
 * Any read that fails answers 503: a connected shop is never shown as not connected.
 */
export async function GET(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const businessId = request.nextUrl.searchParams.get('business_id');
  if (!businessId) return NextResponse.json({ error: 'Missing business_id' }, { status: 400 });

  const unreadable = () => NextResponse.json({ error: ownNumberText('failed') }, { status: 503 });

  // Verify ownership
  const { data: biz } = await supabase
    .from('businesses')
    .select('id')
    .eq('id', businessId)
    .eq('owner_id', user.id)
    .single();
  if (!biz) return NextResponse.json({ error: 'Business not found' }, { status: 404 });

  const service = createServiceClient();

  // Active dedicated channel (authoritative)
  const { data: activeChannel, error: channelError } = await service
    .from('whatsapp_channels')
    .select('id, phone_number, display_name, connection_status, connection_method, created_at')
    .eq('business_id', businessId)
    .eq('channel_type', 'dedicated')
    .eq('is_active', true)
    .maybeSingle();

  // Open or recently-failed candidate
  const { data: latest, error: candidateError } = await service
    .from('whatsapp_channel_candidates')
    .select('id, phone_number, connection_source, status, failure_reason, created_at, updated_at')
    .eq('business_id', businessId)
    .in('status', ['pending', 'validating', 'ready', 'failed'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (channelError || candidateError) return unreadable();
  // A failure from before the number was connected is no longer news.
  const candidate = activeChannel && latest?.status === 'failed' && latest.created_at < activeChannel.created_at ? null : latest;

  // An own-number attempt ends after 15 minutes. An older one without an end time was opened by the old
  // route and needs support.
  let attempt: 'open' | 'ended' | 'stuck' | null = null;
  let retryAt: string | null = null;
  let own = false;
  // Connect again: a ready attempt waits for the emailed code, so the page can show the code step again.
  let again = false;
  if (candidate && candidate.status !== 'failed') {
    const { data: side, error } = await service.from('own_number_attempts').select('expires_at, kind').eq('attempt_id', candidate.id).maybeSingle();
    if (error) return unreadable();
    own = !!side;
    again = side?.kind === 'again';
    if (side) {
      attempt = Date.parse(side.expires_at) > Date.now() ? 'open' : 'ended';
      retryAt = side.expires_at;
    } else {
      attempt = Date.now() - Date.parse(candidate.created_at) > 15 * 60_000 ? 'stuck' : 'open';
    }
  }

  const next = await ownNumberStep(service, businessId, user.id);
  const blocked: OwnNumberCode | null = next.step === 'refused' ? next.code : null;
  if (blocked === 'failed') return unreadable();
  const available = next.step === 'first' || next.step === 'again' || (blocked !== null && blocked !== 'mode_off');
  // A connected shop that may not reconnect is told why, whatever the switch says.
  const shopStopped = activeChannel?.connection_method === 'embedded_signup' && next.step === 'refused'
    && (next.shop === 'shop_suspended' || next.shop === 'shop_not_active') ? next.shop : null;
  // `available` is false for every connected shop (its step is 'refresh'), so a change has its own answer.
  // A paused or inactive shop is never offered one.
  const change = next.step === 'refresh' && !shopStopped && await ownNumberOpenFor(service, businessId);

  // Mask phone for safe display
  function maskPhone(phone: string | null): string | null {
    if (!phone) return null;
    return phone.replace(/(\+?\d{1,3})\d+(\d{4})/, '$1****$2');
  }

  // User-safe failure message (R9 §7: no raw provider errors)
  function safeFailureMessage(reason: string | null): string | null {
    if (!reason) return null;
    if (reason === 'expired') return ownNumberText('attempt_expired');
    if (/^[a-z_]+$/.test(reason)) return ownNumberText(reason);
    if (reason.includes('registration')) return 'Phone registration failed. Please try again.';
    if (reason.includes('subscription') || reason.includes('webhook')) return 'Webhook setup failed. Please try again.';
    if (reason.includes('Promotion')) return 'Channel activation failed. Please try again.';
    return 'Connection failed. Please try again.';
  }

  return NextResponse.json({
    available,
    refresh: next.step === 'refresh',
    change,
    // Confirming an email has its own step on the page.
    refusal: shopStopped ? ownNumberText(shopStopped)
      : available && blocked && blocked !== 'notice_email_required' ? ownNumberText(blocked)
      : available && attempt === 'stuck' ? ownNumberText('support_required') : null,
    email_step: ownNumberEnvOn(),
    active_channel: activeChannel ? {
      id: activeChannel.id,
      phone_number: activeChannel.phone_number,
      display_name: activeChannel.display_name,
      connection_status: activeChannel.connection_status,
      connection_method: activeChannel.connection_method,
    } : null,
    candidate: candidate ? {
      id: candidate.id,
      connection_source: candidate.connection_source,
      status: candidate.status,
      own,
      again,
      attempt,
      retry_at: retryAt,
      phone_number_display: maskPhone(candidate.phone_number),
      updated_at: candidate.updated_at,
      failure_message: candidate.status === 'failed' ? safeFailureMessage(candidate.failure_reason)
        : attempt === 'ended' ? ownNumberText('attempt_expired') : null,
    } : null,
  });
}
