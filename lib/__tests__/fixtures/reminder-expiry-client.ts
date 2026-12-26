/**
 * The one mutable handle the #1573 subscription-reminder tests share with their
 * module mocks (lib/__tests__/subscription-reminder-throttle.pg.test.ts).
 *
 * A `vi.mock` factory is hoisted above the test file's own setup, so it cannot
 * close over a client built in `beforeAll`. It imports this object instead and
 * reads `client.service` when the route actually calls it, by which time the
 * pool exists. Same device as `h` in fixtures/refund-fix-world.ts.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const client: { service: any } = { service: null };
