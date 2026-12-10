import { ownChannel, ownNumberOpenFor, ownNumberReply, ownNumberStep, ownNumberTake } from '@/lib/channels/own-number-connect';
import { digitsOf, isMetaId } from '@/lib/channels/own-number-attempt';
import { listSignupPhones } from '@/lib/whatsapp/embedded-signup-assets';
import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { assertSignupSessionConfigured, createSignupSession, type SignupAccount } from '@/lib/whatsapp/embedded-signup-session';
import { logger } from '@/lib/logger';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import { facebookWords } from '@/lib/own-number-setup-words';

/** D8, D11: the approved words while the switch is open to everyone; read only when an answer needs them. */
async function facebookWordsNow() {
  return facebookWords(await ownNumberOpenToEveryone());
}

/**
 * POST /api/auth/facebook/discover
 *
 * After Facebook Embedded Signup, exchange the auth code and discover
 * the WABA(s) and phone numbers shared with our app.
 * Returns the list so the user can select/confirm before finalizing.
 *
 * First connect: only while the own-number switch is on for this shop. Refresh (the shop already has its own
 * number): always, but Meta must return exactly that number, and only that number is kept. Otherwise the new
 * key is dropped and nothing is stored.
 *
 * Change (S7c, `purpose: 'change'`): a shop with its own number, while the switch is on for it; every number
 * Meta returns except the one the shop uses. The database checks the change again when it starts.
 *
 * Body: { code: string, business_id: string, purpose?: 'change' }
 */
export async function POST(request: NextRequest) {
  const origin = request.headers.get('origin');
  if (origin && origin !== request.nextUrl.origin) {
    return NextResponse.json({ message: 'Invalid request origin' }, { status: 403 });
  }
  const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'fb-discover'), 5, 60_000);
  if (rateLimit) return rateLimit;

  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    const { code, business_id, access_token, purpose } = await request.json().catch(() => null) ?? {};
    const change = purpose === 'change';
    if (typeof code !== 'string' || !code || typeof business_id !== 'string' || !business_id || access_token
      || (purpose !== undefined && !change)) {
      return NextResponse.json({ message: 'An authorization code and business are required.' }, { status: 400 });
    }
    const { data: business, error: businessError } = await supabase.from('businesses')
      .select('owner_id').eq('id', business_id).single();
    if (businessError || !business || business.owner_id !== user.id) {
      return NextResponse.json({ message: 'Business not found or not owned by you' }, { status: 403 });
    }
    const service = createServiceClient();
    const next = await ownNumberStep(service, business_id, user.id);
    if (next.step === 'refused') return ownNumberReply(next.code);
    const current = next.step === 'refresh' ? await ownChannel(service, business_id) : null;
    if (next.step === 'refresh' && !current) return ownNumberReply('support_required');
    if (change && !current) return ownNumberReply('not_connected');
    if (change && !await ownNumberOpenFor(service, business_id)) return ownNumberReply('mode_off');
    // The number kept by a refresh; a change keeps every other number instead.
    const own = change ? null : current;
    if (!await ownNumberTake(service, `discover:${user.id}`, 5, '1 minute')
      || !await ownNumberTake(service, `${change ? 'change' : next.step}:${business_id}`, 10, '1 day')) return ownNumberReply('too_many_tries');
    assertSignupSessionConfigured();

    const appId = (process.env.NEXT_PUBLIC_META_APP_ID || process.env.META_APP_ID || '').trim();
    const appSecret = (process.env.META_APP_SECRET || '').trim();

    if (!appId || !appSecret) {
      logger.error('Missing META_APP_ID or META_APP_SECRET env vars');
      return NextResponse.json(
        { message: 'Server configuration error' },
        { status: 500 }
      );
    }

    const tokenUrl = new URL('https://graph.facebook.com/v22.0/oauth/access_token');
    tokenUrl.search = new URLSearchParams({ client_id: appId, client_secret: appSecret, code }).toString();
    const tokenRes = await fetch(tokenUrl.toString(), { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!tokenRes.ok) {
      return NextResponse.json({ message: (await facebookWordsNow()).exchangeFailed }, { status: 400 });
    }
    const tokenData = await tokenRes.json();
    const accessToken = tokenData.access_token;
    if (typeof accessToken !== 'string' || !accessToken) throw new Error('Missing provider token');
    let tokenExpiresAt = tokenData.expires_in
      ? new Date(Date.now() + tokenData.expires_in * 1000).toISOString() : null;

    // 2. Use debug_token to discover which WABAs were shared
    const wabas: Array<{ id: string; name: string }> = [];
    // J4 repair diagnostic: what Meta's new key holds, logged only when a refresh is refused. Counts and yes/no only.
    const grant = { accounts: 0, usable: 0, ownListed: false, canSend: (_id: string) => false };

    const debugRes = await fetch(
      `https://graph.facebook.com/v22.0/debug_token?input_token=${encodeURIComponent(accessToken)}&access_token=${encodeURIComponent(`${appId}|${appSecret}`)}`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (debugRes.ok) {
      const debugData = await debugRes.json();
      if (!debugData.data?.is_valid || String(debugData.data.app_id) !== appId) {
        return NextResponse.json({ message: (await facebookWordsNow()).wrongApp }, { status: 403 });
      }
      if (debugData.data.expires_at) tokenExpiresAt = new Date(debugData.data.expires_at * 1000).toISOString();
      if (tokenExpiresAt && Date.parse(tokenExpiresAt) <= Date.now()) {
        return NextResponse.json({ message: (await facebookWordsNow()).expired }, { status: 403 });
      }
      const scopes = debugData.data?.granular_scopes || [];
      const wabaScope = scopes.find(
        (s: { scope?: string; permission?: string; target_ids?: string[] }) => (s.scope || s.permission) === 'whatsapp_business_management' && (s.target_ids?.length ?? 0) > 0
      );
      if (wabaScope) {
        // A key that cannot send must never reach a shop, above all not in place of one that can. No list of
        // accounts means every account of the key.
        const sending = scopes.find((s: { scope?: string; permission?: string }) => (s.scope || s.permission) === 'whatsapp_business_messaging');
        const canSend = (id: string) => !!sending && (!sending.target_ids?.length || sending.target_ids.includes(id));
        const shared = wabaScope.target_ids.filter(isMetaId);
        const usable = shared.filter(canSend);
        grant.accounts = shared.length;
        grant.usable = usable.length;
        grant.ownListed = !!own?.waba_id && shared.includes(own.waba_id);
        grant.canSend = canSend;
        if (shared.length && (!usable.length || (own?.waba_id && shared.includes(own.waba_id) && !canSend(own.waba_id)))) {
          return ownNumberReply('meta_no_messaging');
        }
        for (const wabaId of usable) {
          // Fetch WABA name
          let wabaName = wabaId;
          try {
            const wabaRes = await fetch(
              `https://graph.facebook.com/v22.0/${wabaId}?fields=id,name`,
              { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(8000) }
            );
            if (wabaRes.ok) {
              const wabaData = await wabaRes.json();
              wabaName = wabaData.name || wabaId;
            }
          } catch {
            // Use the ID as fallback
          }
          wabas.push({ id: wabaId, name: wabaName });
        }
      }
    }

    if (wabas.length === 0) {
      return NextResponse.json(
        { message: (await facebookWordsNow()).noAccount ?? 'No WhatsApp Business Account found. Please complete the Facebook signup flow.' },
        { status: 400 }
      );
    }

    // 3. Fetch phone numbers for each WABA
    let wabaPhones: SignupAccount[] = [];

    for (const waba of wabas) {
      wabaPhones.push({ waba_id: waba.id, waba_name: waba.name, phones: (await listSignupPhones(waba.id, accessToken)).filter(phone => isMetaId(phone.id)) });
    }

    if (own) {
      const isOwnPhone = (item: SignupAccount['phones'][number]) => item.id === own.phone_number_id && digitsOf(item.display_phone_number) === digitsOf(own.phone_number);
      // The stored account, when the key can send for it (F6). Otherwise (#1336 S2, F1, F7) the first account, in
      // Meta's order, that holds the shop's own phone id and digits: the same number under a new Messaging Account.
      // Only accounts that can send were read, so a key that cannot send never reaches the shop (F4).
      const stored = wabaPhones.find(item => item.waba_id === own.waba_id);
      const account = stored ?? wabaPhones.find(item => item.phones.some(isOwnPhone));
      const phone = account?.phones.find(isOwnPhone);
      if (!account || !phone) {
        // The new key is dropped here. Same digits under a new Meta id: the number was deleted and added again.
        const readded = wabaPhones.some(item => item.phones.some(other =>
          other.id !== own.phone_number_id && digitsOf(other.display_phone_number) === digitsOf(own.phone_number)));
        // Never an id, number or key: only which check failed, so a staging retry shows the cause (J4 repair, S9).
        // A failing log never changes the answer.
        try {
          const sameId = account?.phones.find(item => item.id === own.phone_number_id);
          logger.withContext({
            refusal: readded ? 'number_readded' : 'number_mismatch',
            grant_accounts: grant.accounts,
            grant_usable_accounts: grant.usable,
            own_account_in_grant: grant.ownListed,
            own_account_can_send: !!own.waba_id && grant.canSend(own.waba_id),
            own_account_read: !!account,
            own_account_phone_count: account?.phones.length ?? 0,
            own_phone_id_listed: !!sameId,
            own_phone_digits_match: !!sameId && digitsOf(sameId.display_phone_number) === digitsOf(own.phone_number),
            stored_number_present: digitsOf(own.phone_number) !== '',
            own_phone_in_new_account: wabaPhones.some(item => item.waba_id !== own.waba_id && item.phones.some(isOwnPhone)),
          }).warn('[OWN-NUMBER] refresh refused at discover');
        } catch {
          // Logging only.
        }
        return ownNumberReply(readded ? 'number_readded' : 'number_mismatch');
      }
      wabaPhones = [{ ...account, phones: [phone] }];
    }
    if (change && current) {
      wabaPhones = wabaPhones.map(item => ({ ...item, phones: item.phones.filter(phone =>
        phone.id !== current.phone_number_id && digitsOf(phone.display_phone_number) !== digitsOf(current.phone_number)) }))
        .filter(item => item.phones.length > 0);
      if (wabaPhones.length === 0) return ownNumberReply('number_in_use');
    }

    return NextResponse.json({
      connection_id: await createSignupSession(user.id, business_id, { accessToken, tokenExpiresAt, accounts: wabaPhones }),
      wabas: wabaPhones,
      refresh: !!own,
      ...(change ? { change: true } : {}),
    });
  } catch (error) {
    logger.error('Facebook discovery failed');
    return NextResponse.json(
      { message: 'Something went wrong' },
      { status: 500 }
    );
  }
}
