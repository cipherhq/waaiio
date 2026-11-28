/**
 * Stand-in for Cloudflare's window.turnstile in rendered tests: each render
 * is recorded so a test can hand a widget a pass, expire it or fail it.
 */
import { vi } from 'vitest';

export type FakeWidget = {
  callback: (t: string) => void;
  'expired-callback': () => void;
  'error-callback': () => void;
  sitekey: string;
  action: string;
};

export function installFakeTurnstile() {
  const widgets: FakeWidget[] = [];
  const api = {
    render: vi.fn((_el: HTMLElement, opts: FakeWidget) => { widgets.push(opts); return `w${widgets.length}`; }),
    reset: vi.fn(),
    remove: vi.fn(),
  };
  (window as unknown as { turnstile: typeof api }).turnstile = api;
  return { api, widgets, uninstall: () => { delete (window as unknown as { turnstile?: unknown }).turnstile; } };
}
