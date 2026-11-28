/**
 * Password re-check for a signed-in person (#1175 F4): the Settings re-check
 * box, payout set-up and disconnect, and Settings > change password with the
 * current password. Server only.
 *
 * In route mode the check goes through the shared sign-in helper: the bot
 * pass, the account pause and the wrong-password count all apply, and no new
 * session is kept, so the person's own session (and its assurance level) is
 * untouched (S9). Before route mode it returns null and the caller keeps its
 * existing check.
 */
import { passwordSignIn } from './password-signin';
import { signinRouteReady, trustedClientAddress } from './signin-config';
import { W1_CHECK_FAILED, W2_PAUSED, W6_TOO_MANY } from './signin-messages';

export type RecheckResult =
  | { ok: true }
  | { ok: false; status: number; code: string; message: string };

export async function recheckPassword(input: {
  email: string;
  password: string;
  captchaToken: unknown;
  forwardCaptchaToken?: unknown;
  headers: Headers;
  /** The caller's wording for a wrong password. */
  wrongPasswordMessage: string;
}): Promise<RecheckResult | null> {
  if (!signinRouteReady()) return null;
  const result = await passwordSignIn({
    email: input.email,
    password: input.password,
    checkToken: input.captchaToken,
    forwardToken: input.forwardCaptchaToken,
    address: trustedClientAddress(input.headers),
    keepSession: false,
  });
  if (result.ok) return { ok: true };
  switch (result.reason) {
    case 'check_failed': return { ok: false, status: 403, code: 'check_failed', message: W1_CHECK_FAILED };
    case 'check_unavailable': return { ok: false, status: 503, code: 'check_unavailable', message: W1_CHECK_FAILED };
    case 'paused': return { ok: false, status: 429, code: 'paused', message: W2_PAUSED };
    case 'address_limited':
    case 'rate_limited': return { ok: false, status: 429, code: 'too_many', message: W6_TOO_MANY };
    case 'invalid_credentials': return { ok: false, status: 403, code: 'invalid_credentials', message: input.wrongPasswordMessage };
    default: return { ok: false, status: 503, code: 'unavailable', message: "We couldn't check that right now. Please try again in a moment." };
  }
}
