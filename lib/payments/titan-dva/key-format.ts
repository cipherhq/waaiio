/**
 * Accept restricted credentials only for the isolated test integration.
 * The generic live adapter retains its existing secret-key-only format.
 */
export function isTitanDvaPaystackKey(domain: unknown, key: unknown): key is string {
  if (typeof key !== 'string') return false;
  if (domain === 'test') return /^(?:sk|rk)_test_[A-Za-z0-9]+$/.test(key);
  return domain === 'live' && new RegExp(`^sk_${domain}_[A-Za-z0-9]+$`).test(key);
}
