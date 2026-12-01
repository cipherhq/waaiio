/** Server-only switch for a merchant connecting their own WhatsApp number.
 * Needs BOTH the env var and the connect mode. The mode is 'off' in code until the
 * database mode row exists, so the env var alone cannot turn it on.
 * Independent of the broad channel-operations switch, which is not read here.
 */
type OwnNumberConnectMode = 'off' | 'everyone';

function ownNumberConnectMode(): OwnNumberConnectMode {
  return 'off';
}

/** The env half only. Confirming an email needs just this: the mode cannot open for a shop before its
 * owner has a confirmed email. */
export function ownNumberEnvOn(): boolean {
  return process.env.ENABLE_OWN_NUMBER_CONNECT === 'true';
}

export function ownNumberConnectEnabled(): boolean {
  return ownNumberEnvOn() && ownNumberConnectMode() === 'everyone';
}

export const OWN_NUMBER_CONNECT_UNAVAILABLE = {
  code: 'OWN_NUMBER_CONNECT_UNAVAILABLE',
  error: 'Connecting your own WhatsApp number is coming soon. Nothing has changed for your shop.',
  message: 'Connecting your own WhatsApp number is coming soon. Nothing has changed for your shop.',
} as const;

/** Body of the 410 from the removed set-up routes (typed number, old sign-up, number request). */
export const OWN_NUMBER_ROUTE_REMOVED = {
  code: 'OWN_NUMBER_ROUTE_REMOVED',
  error: 'This way of setting up a WhatsApp number is no longer available.',
  message: 'This way of setting up a WhatsApp number is no longer available.',
} as const;
