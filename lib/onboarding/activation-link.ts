/**
 * The link emailed to an admin-onboarded owner.
 *
 * `generateLink().properties.action_link` goes to Supabase `/auth/v1/verify`, which (for a
 * server-generated link, which has no PKCE verifier) redirects with the session in the URL
 * fragment. `/auth/callback` runs on the server and never sees a fragment, so that link always
 * ended on "Invalid confirmation link". Instead we send the owner straight to our callback with
 * the hashed token; it verifies it with `verifyOtp` and sets the session cookie
 * (Supabase docs: Email Templates → "Redirecting the user to a server-side endpoint").
 */
export type ActivationLinkType = 'invite' | 'recovery';

export function activationLink(appUrl: string, hashedToken: string, type: ActivationLinkType): string {
  const url = new URL('/auth/callback', appUrl);
  url.searchParams.set('token_hash', hashedToken);
  url.searchParams.set('type', type);
  url.searchParams.set('next', '/activate');
  return url.toString();
}
