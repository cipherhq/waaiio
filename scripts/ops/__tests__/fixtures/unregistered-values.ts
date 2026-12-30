// Fixture for scripts/ops/__tests__/provider-registry.test.ts (issue #1664 F7).
// It carries values that are deliberately NOT in docs/ops/provider-registry.json.
// This folder is excluded from the real scan, so these values never fail CI.
export const GRAPH_URL = 'https://graph.facebook.com/v23.0/12345/messages';
export const MODEL = 'claude-sonnet-9-9-20990101';
export const STRIPE_HEADERS = { 'Stripe-Version': '2099-01-01.acacia' };
