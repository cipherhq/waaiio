import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { generateOtpChallenge, verifyOtpChallenge } from '@/lib/otp-challenge';
import { PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/auth/signin-pause-notice';
import { ownNumberEnvOn, OWN_NUMBER_CONNECT_UNAVAILABLE } from '@/lib/channels/own-number-connect';
import {
  NOTICE_CODE_SUBJECT, noticeCodeHtml, noticeEmailAccepted, noticeState, readNoticeSync, syncNoticeAddress,
  type NoticeState,
} from '@/lib/channels/own-number-notice';
import { logger } from '@/lib/logger';

/**
 * Confirm the owner's email for own-number notices (M565).
 *
 * GET                                   → { state, email }
 * POST { action: 'send' }               → emails a code to the account email
 * POST { action: 'verify', code, challengeId }
 *
 * The email is always the signed-in owner's account email now, never one from the request. A code is
 * kept only as a hash, bound to that owner and that email, works once, for 5 minutes and 5 tries
 * (lib/otp-challenge.ts, M246). The limits hold only the owner id. This is the only caller of
 * own_number_notice_prove. Off unless the own-number env switch is on.
 */

const CHANNEL = 'own_notice';
const UNAVAILABLE = 'Something went wrong. Please try again.';
const TOO_MANY = 'Too many tries. Please wait and try again.';
const NO_EMAIL = 'Add an email to your account in Settings first.';
const NOT_SENT = "We couldn't send the code. Please try again.";
const WRONG_CODE = 'That code is wrong or has expired. Check it or ask for a new one.';
const ASK_AGAIN = "We couldn't confirm your email. Please ask for a new code.";

const LIMITS = {
  send: [['10m', 3, '10 minutes'], ['1d', 10, '1 day']],
  verify: [['10m', 10, '10 minutes'], ['1d', 30, '1 day']],
} as const;

const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** The signed-in shop owner and their usable account email, or the refusal. */
async function signedInOwner() {
  if (!ownNumberEnvOn()) return { refusal: reply(OWN_NUMBER_CONNECT_UNAVAILABLE, 503) };
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { refusal: reply({ error: 'Unauthorized' }, 401) };
  const { data: shops, error } = await supabase.from('businesses').select('id').eq('owner_id', user.id).limit(1);
  if (error) throw error;
  if (!shops?.length) return { refusal: reply({ error: 'Only the shop owner can do this.' }, 403) };
  const account = (user.email ?? '').trim().toLowerCase();
  return { ownerId: user.id, email: account && !account.endsWith(PLACEHOLDER_EMAIL_DOMAIN) ? account : null };
}

async function withinLimits(action: keyof typeof LIMITS, ownerId: string): Promise<boolean> {
  const service = createServiceClient();
  for (const [name, limit, period] of LIMITS[action]) {
    const { data, error } = await service.rpc('own_number_take', {
      p_key: `notice_email:${action}:${name}:${ownerId}`, p_limit: limit, p_window: period,
    });
    if (error) throw error;
    if (data !== true) return false;
  }
  return true;
}

/** Nothing from the database or the email provider reaches the browser or the log. */
async function guarded(run: () => Promise<NextResponse>): Promise<NextResponse> {
  try {
    return await run();
  } catch {
    logger.error('[OWN-NUMBER] notice email request failed');
    return reply({ error: UNAVAILABLE }, 503);
  }
}

export async function GET() {
  return guarded(async () => {
    const owner = await signedInOwner();
    if (owner.refusal) return owner.refusal;
    return reply({ state: noticeState(await readNoticeSync(owner.ownerId)), email: owner.email });
  });
}

export async function POST(request: NextRequest) {
  let body: Record<string, unknown> | null;
  try { body = await request.json(); } catch { body = null; }

  return guarded(async () => {
    const owner = await signedInOwner();
    if (owner.refusal) return owner.refusal;
    const { ownerId, email } = owner;
    const action = body?.action;
    if (action !== 'send' && action !== 'verify') return reply({ error: 'Invalid request' }, 400);
    if (!email) return reply({ error: NO_EMAIL }, 409);

    const boundTo = `${ownerId}:${email}`;

    if (action === 'send') {
      if (!await withinLimits('send', ownerId)) return reply({ error: TOO_MANY }, 429);
      const { code, challengeId } = await generateOtpChallenge(CHANNEL, boundTo);
      // No code in the subject: subjects show on lock screens.
      const sent = await noticeEmailAccepted(email, NOTICE_CODE_SUBJECT, noticeCodeHtml(code));
      return sent ? reply({ challengeId, email }) : reply({ error: NOT_SENT }, 503);
    }

    const { code, challengeId } = body as { code?: unknown; challengeId?: unknown };
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)
      || typeof challengeId !== 'string' || !/^[0-9a-f]{64}$/.test(challengeId)) {
      return reply({ error: WRONG_CODE }, 400);
    }
    if (!await withinLimits('verify', ownerId)) return reply({ error: TOO_MANY }, 429);
    const result = await verifyOtpChallenge(CHANNEL, boundTo, code, challengeId);
    if (!result.valid || !result.id) return reply({ error: WRONG_CODE }, 400);

    const args = { p_owner_id: ownerId, p_email: email, p_method: 'code', p_proof_id: result.id };
    const service = createServiceClient();
    let proved = await service.rpc('own_number_notice_prove', args);
    // The code is used up and the same proof counts once, so one more try is safe.
    if (proved.error && !proved.error.message?.startsWith('own_number:')) {
      proved = await service.rpc('own_number_notice_prove', args);
    }
    if (proved.error) return reply({ error: ASK_AGAIN }, 409);

    let state: NoticeState = proved.data === 'stored' ? 'confirmed' : 'waiting';
    try {
      state = await syncNoticeAddress(ownerId);
    } catch {
      logger.warn('[OWN-NUMBER] notice email saved; its check is retried daily');
    }
    return reply({ state });
  });
}
