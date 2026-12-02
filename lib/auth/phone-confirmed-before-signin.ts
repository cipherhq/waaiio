/**
 * Whether the account's confirmed phone was confirmed before the current
 * session signed in. Server only.
 *
 * A WhatsApp code to the account's confirmed phone stands in for the password
 * only when that phone was already confirmed when this session signed in.
 * A phone confirmed later, from inside the session, does not count: the
 * caller asks for the current password instead.
 *
 * Both times come from Supabase Auth's own clock (the user's
 * phone_confirmed_at and the verified token's `amr` sign-in times), so there
 * is no clock skew between them. `amr` times are whole seconds, so the
 * comparison is in whole seconds: WhatsApp-code sign-in confirms the phone
 * just before it signs in, sometimes within the same second.
 */

export type ClaimsClient = { auth: { getClaims: () => Promise<{ data: { claims?: unknown } | null; error: unknown }> } };

/** When the current session signed in (whole seconds): the earliest `amr` time. Null when it cannot be read. */
export async function sessionSignedInAtSeconds(supabase: ClaimsClient): Promise<number | null> {
  try {
    const { data, error } = await supabase.auth.getClaims();
    const amr = (data?.claims as { amr?: unknown } | undefined)?.amr;
    if (error || !Array.isArray(amr)) return null;
    const times = amr
      .map(entry => (entry && typeof entry === 'object' ? Number((entry as { timestamp?: unknown }).timestamp) : NaN))
      .filter(t => Number.isFinite(t) && t > 0);
    return times.length ? Math.floor(Math.min(...times)) : null;
  } catch {
    return null;
  }
}

/** True only when the user has a confirmed phone and it was confirmed no later than this session's sign-in. Fails closed. */
export async function phoneConfirmedBeforeSignIn(
  supabase: ClaimsClient,
  user: { phone?: string | null; phone_confirmed_at?: string | null },
): Promise<boolean> {
  if (!(user.phone || '').replace(/\D/g, '')) return false;
  const confirmedMs = user.phone_confirmed_at ? Date.parse(user.phone_confirmed_at) : NaN;
  if (!Number.isFinite(confirmedMs)) return false;
  const signedInSeconds = await sessionSignedInAtSeconds(supabase);
  if (signedInSeconds === null) return false;
  return Math.floor(confirmedMs / 1000) <= signedInSeconds;
}
