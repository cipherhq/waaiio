/**
 * Bot-check pass for sign-in steps that are not a password check: the
 * WhatsApp-code request and account activation (#1175 F1, F5). Server only.
 *
 * Before route mode (§3.1 steps 2, 3 and 4) no pass is asked for, exactly as
 * today. In route mode the pass is verified with the sign-in widget's secret,
 * fail closed.
 */
import { verifyTurnstileToken } from '@/lib/security/turnstile';
import { readSigninEnv, signinRouteReady } from './signin-config';
import { W1_CHECK_FAILED } from './signin-messages';

export type BotPassResult = { ok: true } | { ok: false; status: 403 | 503; message: string };

export async function checkSigninBotPass(token: unknown): Promise<BotPassResult> {
  if (!signinRouteReady()) return { ok: true };
  const result = await verifyTurnstileToken(token, { secret: readSigninEnv().turnstileSecret });
  if (result.ok) return { ok: true };
  return { ok: false, status: result.status, message: W1_CHECK_FAILED };
}
