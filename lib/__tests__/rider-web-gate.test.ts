/**
 * Rider web hardening (review P2-A): the /api/rider/* limits. Riders who share one public address (carrier NAT,
 * a hub's Wi-Fi) each get their own bucket, keyed by their session or sign-in cookie; the address has a wide
 * ceiling. A per-minute refusal answers `slow_down` (W3), never `too_many` (S-W64's hour). The limiter runs for
 * real (in-memory store); the switch and the service client are stood in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
process.env.TOKEN_ENCRYPTION_KEY ||= 'rider-gate-test-key-0123456789abcdef0123456789abcdef';
import { NextRequest } from 'next/server';

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({}) }));
vi.mock('@/lib/rider-dispatch/server', async (orig) => ({ ...(await orig<Record<string, unknown>>()), riderDispatchOn: async () => true }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Record<string, unknown> = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});

import { riderGate } from '@/lib/rider-dispatch/web-http';
import { RIDER_SESSION_COOKIE, RIDER_LOGIN_COOKIE } from '@/lib/rider-dispatch/web';

let ipSerial = 0;
const freshIp = () => `10.77.${Math.floor(ipSerial / 250)}.${(ipSerial++ % 250) + 1}`;
const token = (n: number) => `${String(n).padStart(6, '0')}${'a'.repeat(37)}`; // 43 characters, like a real token
const req = (ip: string, cookie?: string) => new NextRequest('http://localhost/api/rider/session', {
  headers: { 'x-real-ip': ip, ...(cookie ? { cookie } : {}) },
});
const pass = async (r: NextRequest) => {
  const g = await riderGate(r, { change: false });
  return g instanceof Response ? { status: g.status, body: await g.json() } : 'ok';
};

describe('rider web limits (P2-A)', () => {
  beforeEach(() => { vi.useRealTimers(); });

  it('20 riders on one address each keep their own 60 a minute', async () => {
    const ip = freshIp();
    for (let rider = 0; rider < 20; rider += 1) {
      const cookie = `${RIDER_SESSION_COOKIE}=${token(rider)}`;
      for (let i = 0; i < 20; i += 1) expect(await pass(req(ip, cookie))).toBe('ok');
    }
  });

  it('one rider past 60 a minute is refused with slow_down; the next rider on the address is not', async () => {
    const ip = freshIp();
    const a = `${RIDER_SESSION_COOKIE}=${token(9001)}`;
    for (let i = 0; i < 60; i += 1) expect(await pass(req(ip, a))).toBe('ok');
    expect(await pass(req(ip, a))).toEqual({ status: 429, body: { state: 'slow_down' } });
    expect(await pass(req(ip, `${RIDER_SESSION_COOKIE}=${token(9002)}`))).toBe('ok');
  });

  it('a sign-in in progress is keyed by its sign-in cookie; no cookie falls back to the address', async () => {
    const ip = freshIp();
    const login = `${RIDER_LOGIN_COOKIE}=11111111-1111-4111-8111-${String(ipSerial).padStart(12, '0')}.browser`;
    for (let i = 0; i < 60; i += 1) expect(await pass(req(ip))).toBe('ok');
    expect(await pass(req(ip))).toEqual({ status: 429, body: { state: 'slow_down' } });
    expect(await pass(req(ip, login))).toBe('ok');
  });

  it('the address ceiling (600 a minute) still holds across many cookies', async () => {
    const ip = freshIp();
    for (let i = 0; i < 600; i += 1) expect(await pass(req(ip, `${RIDER_SESSION_COOKIE}=${token(20_000 + i)}`))).toBe('ok');
    expect(await pass(req(ip, `${RIDER_SESSION_COOKIE}=${token(29_999)}`))).toEqual({ status: 429, body: { state: 'slow_down' } });
  });
});
