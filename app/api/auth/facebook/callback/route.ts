import { NextResponse, after, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { MetaCloudService } from '@/lib/channels/meta-cloud';
import { readyConnectedNumber } from '@/lib/channels/after-connect';
import { encryptToken } from '@/lib/encryption';
import {
  ownChannel, ownNumberDbCode, ownNumberOpenFor, ownNumberReply, ownNumberStep, ownNumberTake, type OwnChannel, type OwnNumberCode,
} from '@/lib/channels/own-number-connect';
import {
  digitsOf, failAttempt, forgetPins, isMetaId, mayRegister, moveAttempt, pinForConnect, register, storedPin, subscribedAndListed,
} from '@/lib/channels/own-number-attempt';
import { closeNotice, keyMark, recordNoticeDue, sendNotice, type Notice } from '@/lib/channels/own-number-notify';
import { listSignupPhones } from '@/lib/whatsapp/embedded-signup-assets';
import { assertSignupSessionConfigured, consumeSignupSession, peekSignupSession } from '@/lib/whatsapp/embedded-signup-session';
import { afterOwnNumberMove } from '@/lib/channels/own-number-forms';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { emitServerEvent } from '@/lib/observability/server-events';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logAdminAudit } from '@/lib/admin-audit';

type Db = ReturnType<typeof createServiceClient>;
interface Business { id: string; owner_id: string; name: string; address: string | null; status: string }
/** The number Meta returned for this one-use sign-in, checked against Meta again. */
interface Selected { token: string; expiresAt: string | null; wabaId: string; phoneId: string; digits: string; phoneNumber: string; displayName: string; unregistered: boolean; cloud: MetaCloudService }
type Failure = { code: OwnNumberCode };
/** `notice` was recorded before the change, so the owner email is owed whatever happens next. */
type Done = { channelId: string; notice: Notice };
/** S7c: the new number is set up at Meta and waits for its proof message; nothing has changed for the shop. */
type Started = { changeAttemptId: string };
/** Connect again: the number is set up at Meta and its attempt is ready; the emailed code connects it
 * (/api/whatsapp/own-number-again). Nothing has changed for the shop. */
type Ready = { againAttemptId: string };

/** Meta calls of up to 8 seconds each (register: up to 60), the emails, then the templates. */
export const maxDuration = 300;

/**
 * POST /api/auth/facebook/callback
 *
 * Finishes a Meta sign-in started by /discover: connects a first own number, or stores a new key for the
 * number the shop already has. Which one is decided by the database, never by the request. Every check that
 * needs no Meta call runs before the one-use sign-in is used up.
 *
 * `purpose: 'change'` (S7c): the owner of a shop with its own number starts a change to another number. The
 * new number is set up at Meta and then waits for a message (M569); the change itself needs the emailed code
 * (/api/whatsapp/own-number-change). The database decides whether a change may start.
 *
 * Connect again (M596): a shop that left an own number sets one up here exactly as the first time, then the
 * emailed code connects it (/api/whatsapp/own-number-again). The database decides that too.
 */
export async function POST(request: NextRequest) {
  // #1336 S11: the work after a move is timed from here.
  const startedAt = Date.now();
  const origin = request.headers.get('origin');
  if (origin && origin !== request.nextUrl.origin) {
    return NextResponse.json({ message: 'Invalid request origin' }, { status: 403 });
  }
  const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'fb-callback'), 5, 60_000);
  if (rateLimit) return rateLimit;

  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ message: 'Unauthorized' }, { status: 401 });

    const {
      business_id,
      access_token: providedAccessToken,
      connection_id,
      code,
      waba_id,
      phone_number_id,
      connection_method,
      purpose,
    } = await request.json().catch(() => null) ?? {};
    if (purpose !== undefined && purpose !== 'change') return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    const change = purpose === 'change';

    // Coexistence MUST NOT fall through to standard Cloud API registration.
    // An untrusted browser connection_method value is not Meta provider evidence.
    // The dedicated Meta Business App onboarding + signed FINISH attestation
    // requires a separate audited implementation before any number mutation.
    if (connection_method === 'coexist' || connection_method === 'coexistence') {
      return NextResponse.json({
        error: 'coexistence_not_ready',
        message: 'Business App Connect requires Meta eligibility verification and dedicated onboarding. Your existing WhatsApp Business app number has not been changed.',
      }, { status: 409 });
    }
    if (connection_method && connection_method !== 'transfer') {
      return NextResponse.json({ error: 'Unsupported connection method' }, { status: 400 });
    }

    if (typeof business_id !== 'string' || !business_id || typeof connection_id !== 'string'
      || !isMetaId(waba_id) || !isMetaId(phone_number_id) || code || providedAccessToken) {
      return NextResponse.json(
        { message: 'Choose an account and number from a fresh Meta connection.' },
        { status: 400 }
      );
    }

    // Verify business ownership
    const { data: business } = await supabase
      .from('businesses')
      .select('id, owner_id, name, address, status')
      .eq('id', business_id)
      .single();
    if (!business || business.owner_id !== user.id) {
      return NextResponse.json({ message: 'Business not found or not owned by you' }, { status: 403 });
    }

    const service = createServiceClient();
    const next = await ownNumberStep(service, business_id, user.id);
    if (next.step === 'refused') return ownNumberReply(next.code, true);
    const own = next.step === 'refresh' ? await ownChannel(service, business_id) : null;
    if (next.step === 'refresh' && !own) return ownNumberReply('support_required', true);
    if (change && !own) return ownNumberReply('not_connected', true);
    // The switch may have closed since discover: refused before the one-use sign-in is used up (review B P3-3).
    if (change && !await ownNumberOpenFor(service, business_id)) return ownNumberReply('mode_off', true);
    if (change && own!.phone_number_id === phone_number_id) return ownNumberReply('number_in_use', true);
    // #1336 S2a: another Meta account only when discover narrowed this sign-in to exactly that account and the
    // shop's own phone (the same number under a new Messaging Account). Nothing from the browser is trusted for it.
    if (own && !change && (own.phone_number_id !== phone_number_id
      || (own.waba_id !== waba_id && !await narrowedTo(user.id, business_id, connection_id, waba_id, own.phone_number_id)))) {
      return ownNumberReply('number_mismatch', true);
    }
    if (!await ownNumberTake(service, `callback:${user.id}`, 5, '1 minute')) return ownNumberReply('too_many_tries', true);
    assertSignupSessionConfigured();

    const done = await finish(service, user.id, business, connection_id, waba_id, phone_number_id, own, change, next.step === 'again');
    if ('code' in done) {
      if (!own) emitServerEvent(request, 'whatsapp.connect_failed', user.id, { business_id, error_code: done.code });
      return ownNumberReply(done.code);
    }
    if ('changeAttemptId' in done) {
      return NextResponse.json({ change: true, attempt_id: done.changeAttemptId, phone_number: done.selected.phoneNumber });
    }
    if ('againAttemptId' in done) {
      return NextResponse.json({ again: true, attempt_id: done.againAttemptId, phone_number: done.selected.phoneNumber });
    }
    const { selected, channelId, notice } = done;
    if (!own) emitServerEvent(request, 'whatsapp.connect_completed', user.id, { business_id, entity_id: channelId });

    await sendNotice(service, notice, business.name, user.email);
    // #1336 S11: a Reconnect that moved the number to a new Meta account sets up its forms, templates and
    // catalog there after the reply. Never fails the reply; anything not done is found by the scheduled pass.
    if (own && !change && own.waba_id && selected.wabaId !== own.waba_id) {
      const move = { businessId: business.id, fromWabaId: own.waba_id, toWabaId: selected.wabaId, token: selected.token, channelId, ownerId: user.id, phoneId: selected.phoneId };
      after(() => afterOwnNumberMove(service, move, startedAt));
    }
    if (!own) await afterFirstConnect(service, business, selected, channelId, startedAt + 280_000, request.signal).catch(() => {
      logger.error('[FB-CALLBACK] A step after connecting failed');
    });

    return NextResponse.json({
      message: 'WhatsApp number connected successfully',
      channel_id: channelId,
      display_name: selected.displayName,
      phone_number: selected.phoneNumber,
      connection_status: 'active',
      refreshed: !!own,
    });
  } catch {
    logger.error('[OWN-NUMBER] callback failed');
    return NextResponse.json(
      { message: 'Something went wrong' },
      { status: 500 }
    );
  }
}

async function finish(
  db: Db, userId: string, business: Business, connectionId: string, wabaId: string, phoneId: string, own: OwnChannel | null,
  change: boolean, again: boolean,
): Promise<((Done | Started | Ready) & { selected: Selected }) | Failure> {
  try {
    const selected = await selectNumber(userId, business, connectionId, wabaId, phoneId);
    if ('code' in selected) return selected;
    const result = change ? await startChange(db, userId, business.id, own!, selected)
      : own ? await refreshNumber(db, userId, business.id, own, selected)
      : again ? await startAgain(db, userId, business.id, selected)
      : await connectNumber(db, userId, business.id, selected);
    return 'code' in result ? result : { selected, ...result };
  } catch {
    // Never log the error itself: it can carry provider or database text.
    logger.error('[OWN-NUMBER] callback failed');
    reportFailure(new Error('own number callback failed'), { area: 'dashboard_api', op: 'own_number_callback', businessId: business.id });
    return { code: 'failed' };
  }
}

/** #1336 S2a: the one-use sign-in, read without using it up, holds exactly this account and phone. */
async function narrowedTo(userId: string, businessId: string, connectionId: string, wabaId: string, phoneId: string | null): Promise<boolean> {
  const session = await peekSignupSession(userId, businessId, connectionId);
  const only = session?.accounts.length === 1 ? session.accounts[0] : null;
  return !!phoneId && only?.waba_id === wabaId && only.phones.length === 1 && only.phones[0].id === phoneId;
}

/** Uses up the one-use sign-in and asks Meta again for the selected number. */
async function selectNumber(userId: string, business: Business, connectionId: string, wabaId: string, phoneId: string): Promise<Selected | Failure> {
  const session = await consumeSignupSession(userId, business.id, connectionId);
  if (!session?.accessToken) return { code: 'session_used' };
  const account = session.accounts.find(item => item.waba_id === wabaId);
  if (!account?.phones.some(phone => phone.id === phoneId)) return { code: 'meta_number_gone' };
  const cloud = new MetaCloudService({ accessToken: session.accessToken, phoneNumberId: phoneId, wabaId });
  try {
    if (!(await listSignupPhones(wabaId, session.accessToken)).some(phone => phone.id === phoneId)) return { code: 'meta_number_gone' };
    const info = await cloud.getPhoneNumberInfo();
    const digits = digitsOf(info.display_phone_number);
    if (!digits) return { code: 'meta_unreadable' };
    return {
      token: session.accessToken, expiresAt: session.tokenExpiresAt, wabaId, phoneId, digits, cloud,
      phoneNumber: info.display_phone_number, displayName: info.verified_name || business.name,
      unregistered: info.platform_type === 'NOT_APPLICABLE',
    };
  } catch {
    return { code: 'meta_unreadable' };
  }
}

/** The attempt is stored (number free, key encrypted) before anything changes at Meta. Any failure after
 * that erases the key, and keeps the PIN only if Meta may hold it. */
async function connectNumber(db: Db, ownerId: string, businessId: string, n: Selected): Promise<Done | Failure> {
  const { pin, reused } = await pinForConnect(db, businessId, n.phoneId);
  const started = await db.rpc('own_number_start_attempt', {
    p_business_id: businessId, p_owner_id: ownerId, p_phone_number: n.digits, p_phone_number_id: n.phoneId, p_waba_id: n.wabaId,
    p_meta_access_token: encryptToken(n.token), p_meta_token_expires_at: n.expiresAt,
    p_registration_pin: encryptToken(pin), p_display_name: n.displayName,
  });
  if (started.error) return { code: ownNumberDbCode(started.error) ?? 'failed' };
  const attempt = started.data as string;

  let registered = reused;
  let notice: Notice | null = null;
  const fail = async (code: OwnNumberCode): Promise<Done | Failure> => {
    if (await failAttempt(db, attempt, code, registered)) return { code };
    // The attempt is gone: its connect may have succeeded although the answer was lost.
    const live = notice && await ownChannel(db, businessId);
    return notice && live?.phone_number_id === n.phoneId ? { channelId: live.id, notice } : { code };
  };
  try {
    if (!await mayRegister(db, n.digits)) return await fail('too_many_tries');
    // Written before the call: if this server stops in the middle, the PIN is kept.
    if (!await moveAttempt(db, attempt, 'pending', 'validating', { registered: true })) return await fail('attempt_not_ready');
    registered = true;
    const registration = await register(n.cloud, pin);
    if (!registration.ok) {
      if (registration.code === 'meta_pin') { registered = false; if (reused) await forgetPins(db, businessId, n.phoneId); }
      else if (registration.refused) registered = reused;
      return await fail(registration.code);
    }
    const refused = await subscribedAndListed(n.wabaId, n.phoneId, n.token);
    if (refused) return await fail(refused);
    if (!await moveAttempt(db, attempt, 'validating', 'ready')) return await fail('attempt_expired');

    notice = await recordNoticeDue({ ownerId, businessId, digits: n.digits }, { kind: 'connect', attempt_id: attempt, phone_number_id: n.phoneId });
    if (!notice) return await fail('failed');
    const connected = await db.rpc('own_number_connect', { p_attempt_id: attempt, p_business_id: businessId, p_owner_id: ownerId });
    if (!connected.error && connected.data?.ok === true && connected.data.channel_id) return { channelId: connected.data.channel_id, notice };
    return await fail(ownNumberDbCode(connected.error) ?? 'failed');
  } catch {
    return fail('failed');
  }
}

/** S7c: a change attempt is stored (M596 checks the shop, the switch and the number), then the new number is
 * registered and linked at Meta exactly as for a first connect. It then waits, 'validating', for a message to it
 * (M569). Any failure erases the key, and keeps the PIN only if Meta may hold it. */
async function startChange(db: Db, ownerId: string, businessId: string, own: OwnChannel, n: Selected): Promise<Started | Failure> {
  if (n.digits === digitsOf(own.phone_number)) return { code: 'number_in_use' };
  const { pin, reused } = await pinForConnect(db, businessId, n.phoneId);
  const started = await db.rpc('own_number_start_change', {
    p_business_id: businessId, p_owner_id: ownerId, p_phone_number: n.digits, p_phone_number_id: n.phoneId, p_waba_id: n.wabaId,
    p_meta_access_token: encryptToken(n.token), p_meta_token_expires_at: n.expiresAt,
    p_registration_pin: encryptToken(pin), p_display_name: n.displayName,
  });
  if (started.error) return { code: ownNumberDbCode(started.error) ?? 'failed' };
  const attempt = started.data as string;

  let registered = reused;
  const fail = async (code: OwnNumberCode): Promise<Failure> => { await failAttempt(db, attempt, code, registered); return { code }; };
  try {
    if (!await mayRegister(db, n.digits)) return await fail('too_many_tries');
    // Written before the call: if this server stops in the middle, the PIN is kept.
    if (!await moveAttempt(db, attempt, 'pending', 'validating', { registered: true })) return await fail('attempt_not_ready');
    registered = true;
    const registration = await register(n.cloud, pin);
    if (!registration.ok) {
      if (registration.code === 'meta_pin') { registered = false; if (reused) await forgetPins(db, businessId, n.phoneId); }
      else if (registration.refused) registered = reused;
      return await fail(registration.code);
    }
    const refused = await subscribedAndListed(n.wabaId, n.phoneId, n.token);
    if (refused) return await fail(refused);
    return { changeAttemptId: attempt };
  } catch {
    return fail('failed');
  }
}

/** Connect again (M596): an 'again' attempt is stored (the database checks the shop, theft, the email, the switch
 * and the number), then the number is registered and linked at Meta exactly as for a first connect, and the attempt
 * made ready. The emailed code then connects it (own_number_connect_again). Any failure erases the key, and keeps
 * the PIN only if Meta may hold it. C7: the shop's own left number is registered with its stored PIN. */
async function startAgain(db: Db, ownerId: string, businessId: string, n: Selected): Promise<Ready | Failure> {
  const { pin, reused } = await pinForAgain(db, businessId, n.phoneId);
  const started = await db.rpc('own_number_start_again', {
    p_business_id: businessId, p_owner_id: ownerId, p_phone_number: n.digits, p_phone_number_id: n.phoneId, p_waba_id: n.wabaId,
    p_meta_access_token: encryptToken(n.token), p_meta_token_expires_at: n.expiresAt,
    p_registration_pin: encryptToken(pin), p_display_name: n.displayName,
  });
  if (started.error) return { code: ownNumberDbCode(started.error) ?? 'failed' };
  const attempt = started.data as string;

  let registered = reused;
  const fail = async (code: OwnNumberCode): Promise<Failure> => { await failAttempt(db, attempt, code, registered); return { code }; };
  try {
    if (!await mayRegister(db, n.digits)) return await fail('too_many_tries');
    // Written before the call: if this server stops in the middle, the PIN is kept.
    if (!await moveAttempt(db, attempt, 'pending', 'validating', { registered: true })) return await fail('attempt_not_ready');
    registered = true;
    const registration = await register(n.cloud, pin);
    if (!registration.ok) {
      if (registration.code === 'meta_pin') { registered = false; if (reused) await forgetPins(db, businessId, n.phoneId); }
      else if (registration.refused) registered = reused;
      return await fail(registration.code);
    }
    const refused = await subscribedAndListed(n.wabaId, n.phoneId, n.token);
    if (refused) return await fail(refused);
    if (!await moveAttempt(db, attempt, 'validating', 'ready')) return await fail('attempt_expired');
    return { againAttemptId: attempt };
  } catch {
    return fail('failed');
  }
}

/** C7: the PIN of the shop's own left row for this number while it exists; otherwise as for a first connect. */
async function pinForAgain(db: Db, businessId: string, phoneId: string): Promise<{ pin: string; reused: boolean }> {
  const { data: left, error } = await db.from('whatsapp_channels').select('id')
    .eq('business_id', businessId).eq('channel_type', 'dedicated').eq('phone_number_id', phoneId).eq('is_active', false)
    .order('updated_at', { ascending: false }).limit(1);
  if (error) throw new Error('left number could not be read');
  if (left[0]) {
    const secret = await db.from('whatsapp_channel_secrets').select('encrypted_registration_pin').eq('channel_id', left[0].id).maybeSingle();
    if (secret.error) throw new Error('left number could not be read');
    const pin = storedPin(secret.data?.encrypted_registration_pin);
    if (pin) return { pin, reused: true };
  }
  return pinForConnect(db, businessId, phoneId);
}

/** A new key for the number the shop already has. Never registers it again unless Meta says it is not
 * registered. Nothing is stored unless the database accepts every check. */
async function refreshNumber(db: Db, ownerId: string, businessId: string, own: OwnChannel, n: Selected): Promise<Done | Failure> {
  if (n.digits !== digitsOf(own.phone_number)) return { code: 'number_mismatch' };
  if (n.unregistered) {
    const { data, error } = await db.from('whatsapp_channel_secrets').select('encrypted_registration_pin').eq('channel_id', own.id).maybeSingle();
    if (error) return { code: 'failed' };
    const pin = storedPin(data?.encrypted_registration_pin);
    if (!pin) return { code: 'support_required' };
    if (!await mayRegister(db, n.digits)) return { code: 'too_many_tries' };
    const registration = await register(n.cloud, pin);
    if (!registration.ok) return { code: registration.code };
  }
  const refused = await subscribedAndListed(n.wabaId, n.phoneId, n.token);
  if (refused) return { code: refused };
  const key = encryptToken(n.token);
  const notice = await recordNoticeDue({ ownerId, businessId, digits: n.digits },
    { kind: 'refresh', channel_id: own.id, old_key: keyMark(own.meta_access_token), new_key: keyMark(key) });
  if (!notice) return { code: 'failed' };
  const { data, error } = await db.rpc('own_number_refresh', {
    p_business_id: businessId, p_owner_id: ownerId, p_channel_id: own.id, p_phone_number: n.digits, p_phone_number_id: n.phoneId,
    p_waba_id: n.wabaId, p_old_key: own.meta_access_token, p_new_key: key, p_new_key_expires_at: n.expiresAt,
  });
  if (!error && data?.ok === true) return { channelId: own.id, notice };
  const code = ownNumberDbCode(error);
  if (code) { await closeNotice(notice); return { code }; }
  // The answer was lost: our key in the row means it worked.
  return (await ownChannel(db, businessId))?.meta_access_token === key ? { channelId: own.id, notice } : { code: 'failed' };
}

/** First connect only (C12). Each step may fail without undoing the connect. */
async function afterFirstConnect(service: Db, business: Business, selected: Selected, channelId: string, deadline: number, signal: AbortSignal) {
  const business_id = business.id;
  // Allowance, profile and templates: shared with connect again (lib/channels/after-connect.ts).
  await readyConnectedNumber(service, business, { wabaId: selected.wabaId, phoneId: selected.phoneId, token: selected.token },
    { ownerId: business.owner_id, channelId, deadline, signal });

  // Finish an assisted onboarding only after both canonical business activation
  // and the customer's successful Meta authorization are proven.
  if (business.status === 'active') {
    const { data: assisted } = await service.from('admin_onboarding_invites')
      .select('id, created_by_admin_id, target_user_id').eq('business_id', business_id)
      .eq('status', 'customer_action_required').in('whatsapp_method', ['dedicated', 'coexistence']).maybeSingle();
    if (assisted) {
      const activatedAt = new Date().toISOString();
      const { error: auditError } = await logAdminAudit({ actorId: assisted.created_by_admin_id, action: 'admin_onboarding_activated', entityType: 'admin_onboarding', entityId: assisted.id, details: { target_user_id: assisted.target_user_id, business_id, meta_authorized_by_customer: true, channel_id: channelId } });
      if (auditError) {
        logger.error('[FB-CALLBACK] Assisted onboarding completion audit failed:', auditError);
      } else {
        await service.from('admin_onboarding_invites')
          .update({ status: 'active', activated_at: activatedAt, last_error: null })
          .eq('id', assisted.id).eq('status', 'customer_action_required');
      }
    }
  }
}
