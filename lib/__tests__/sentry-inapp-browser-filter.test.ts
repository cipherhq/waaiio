/**
 * The browser Sentry config drops errors from the script that Instagram's iPhone
 * in-app browser adds to our pages, and nothing else. Runs the real config's
 * options through Sentry's own event filter.
 */
import { execFileSync } from 'node:child_process';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const init = vi.hoisted(() => vi.fn());
vi.mock('@sentry/nextjs', async importActual => ({ ...(await importActual<object>()), init }));

type Event = { message?: string; exception?: { values: { type?: string; value?: string }[] } };
let dropped: (event: Event) => boolean;

beforeAll(async () => {
  await import('@/sentry.client.config');
  const options = init.mock.calls[0][0];
  const { eventFiltersIntegration } = await import('@sentry/nextjs');
  const filter = eventFiltersIntegration();
  dropped = event => filter.processEvent!(event as never, {}, { getOptions: () => options } as never) === null;
});

const typeError = (value: string): Event => ({ exception: { values: [{ type: 'TypeError', value }] } });

describe('Sentry: Instagram in-app browser script errors', () => {
  it.each([
    "undefined is not an object (evaluating 'window.webkit.messageHandlers')",
    "undefined is not an object (evaluating 'window.webkit.messageHandlers.pcmReceiver')",
  ])('drops: %s', value => {
    expect(dropped(typeError(value))).toBe(true);
  });

  it.each([
    "undefined is not an object (evaluating 'window.webkit')",
    "undefined is not an object (evaluating 'order.items')",
    "null is not an object (evaluating 'form.messageHandlers')",
    "Cannot read properties of undefined (reading 'map')",
    'Hydration failed because the server rendered HTML did not match the client',
  ])('keeps: %s', value => {
    expect(dropped(typeError(value))).toBe(false);
  });

  it('keeps other messages', () => {
    expect(dropped({ message: 'checkout failed' })).toBe(false);
  });

  it('our own code never uses that bridge (if it ever does, the filter must go)', () => {
    const files = execFileSync('git', ['ls-files', '--', 'app', 'components', 'lib', 'hooks', 'public'], { encoding: 'utf8' });
    expect(files).toContain('components/');
    let hits = '';
    try {
      hits = execFileSync('git', ['grep', '-lE', 'webkit[.?]+messageHandlers', '--', 'app', 'components', 'lib', 'hooks', 'public', ':!lib/__tests__/sentry-inapp-browser-filter.test.ts'], { encoding: 'utf8' });
    } catch (e) {
      expect((e as { status?: number }).status).toBe(1); // 1 = no match
    }
    expect(hits).toBe('');
  });
});
