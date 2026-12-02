/**
 * Own number: the emailed code before connecting again, changing or leaving a number (M568; plan r5, Owner
 * amendment 1). Server only. The database decides who may ask, gives the only address the code may go to (the
 * stored proved one) and counts the tries. A confirmed code is used by the action itself, in its own
 * transaction (private.own_number_step_up_consume); this file never uses one up.
 */
import { randomBytes, randomUUID } from 'crypto';
import type { createClient } from '@/lib/supabase/server';
import type { createServiceClient } from '@/lib/supabase/service';
import { escapeHtml } from '@/lib/auth/signin-pause-notice';
import { ownNumberDbCode, ownNumberEnvOn, ownNumberTake, type OwnNumberCode } from '@/lib/channels/own-number-connect';
import { NOTICE_CODE_SUBJECT, noticeEmailAccepted } from '@/lib/channels/own-number-notice';
import { newOtpCode, otpCodeHash } from '@/lib/otp-challenge';
import { maskEmail } from '@/lib/redact';

type Db = ReturnType<typeof createServiceClient>;

const DOES = {
  connect_again: 'connect your own WhatsApp number again',
  change: 'change your own WhatsApp number',
  leave: 'stop using your own WhatsApp number',
} as const;
export type StepUpAction = keyof typeof DOES;
export const isStepUpAction = (value: unknown): value is StepUpAction => typeof value === 'string' && Object.hasOwn(DOES, value);

const LIMITS = {
  send: [['10m', 3, '10 minutes'], ['1d', 10, '1 day']],
  confirm: [['10m', 10, '10 minutes'], ['1d', 30, '1 day']],
} as const;

const codeHash = (id: string, code: string) => otpCodeHash('own-number-step-up', id, code);

const emailHtml = (action: StepUpAction, shop: string, code: string) =>
  `<p>Enter this code in Waaiio to ${DOES[action]} for ${escapeHtml(shop)}:</p>` +
  `<p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p>` +
  '<p>It works for 5 minutes. Waaiio will never ask you for it. If you did not ask for it, do not share it and change your Waaiio password.</p>';

/** The signed-in user and their session, from the signed token. Null when there is none or they disagree. */
export async function stepUpSession(
  supabase: Awaited<ReturnType<typeof createClient>>, db: Db,
): Promise<{ ownerId: string; sessionId: string } | null> {
  const { data: { user } } = await supabase.auth.getUser();
  const token = user && (await supabase.auth.getSession()).data.session?.access_token;
  if (!token) return null;
  const claims = (await db.auth.getClaims(token)).data?.claims as Record<string, unknown> | undefined;
  if (claims?.sub !== user.id || typeof claims.session_id !== 'string') return null;
  return { ownerId: user.id, sessionId: claims.session_id };
}

async function withinLimits(db: Db, step: keyof typeof LIMITS, ownerId: string): Promise<boolean> {
  for (const [name, limit, period] of LIMITS[step]) {
    if (!await ownNumberTake(db, `step_up:${step}:${name}:${ownerId}`, limit, period)) return false;
  }
  return true;
}

interface Who { ownerId: string; sessionId: string; businessId: string }

/** Sends a new code. Usable only after the provider accepted it. */
export async function sendStepUpCode(
  db: Db, who: Who, action: StepUpAction, targetId: string,
): Promise<{ id: string; email: string } | { refused: OwnNumberCode }> {
  // Leaving is never stopped by the switch.
  if (action !== 'leave' && !ownNumberEnvOn()) return { refused: 'mode_off' };
  if (!await withinLimits(db, 'send', who.ownerId)) return { refused: 'too_many_tries' };
  const id = randomUUID();
  const code = newOtpCode();
  const { data, error } = await db.rpc('own_number_step_up_start', {
    p_id: id, p_owner_id: who.ownerId, p_session_id: who.sessionId, p_business_id: who.businessId,
    p_action: action, p_target_id: targetId, p_code_hash: codeHash(id, code),
  });
  if (error) return { refused: ownNumberDbCode(error) ?? 'failed' };
  if (!await noticeEmailAccepted(data.email, NOTICE_CODE_SUBJECT, emailHtml(action, data.shop, code))) return { refused: 'code_not_sent' };
  const sent = await db.rpc('own_number_step_up_sent', { p_id: id, p_owner_id: who.ownerId });
  return sent.data === true ? { id, email: maskEmail(data.email) } : { refused: 'code_not_sent' };
}

/** True once, for the right code. Every other answer is the same. */
export async function confirmStepUpCode(db: Db, who: Who, id: string, code: string): Promise<true | OwnNumberCode> {
  if (!await withinLimits(db, 'confirm', who.ownerId)) return 'too_many_tries';
  const { data, error } = await db.rpc('own_number_step_up_confirm', {
    p_id: id, p_owner_id: who.ownerId, p_session_id: who.sessionId, p_business_id: who.businessId, p_code_hash: codeHash(id, code),
    p_salt: randomBytes(16).toString('hex'),
  });
  if (error) return 'failed';
  return data === true || 'step_up_invalid';
}
