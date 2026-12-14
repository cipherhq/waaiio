// Waaiio Delivery PR-5b (M618): the per-minute desk timer route. It runs the desk timer (stop checks, reconciliation,
// alerts, Owner report) also while waaiio_delivery_enabled is off, so jobs that already exist keep reaching the desk
// and the money is still reconciled; a bad cron secret runs nothing; a failure answers 503. The timer itself is proven
// in waaiio-delivery-618.pg.test.ts and waaiio-delivery-desk-alerts.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  on: true,
  authError: null as unknown,
  run: vi.fn(async () => ({ stops: 0, alertsSent: 1 })),
  quiet: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));

vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => h.authError }));
vi.mock('@/lib/logger', () => ({ logger: { ...h.quiet, withContext: () => h.quiet } }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({}) }));
vi.mock('@/lib/waaiio-delivery/jobs/sender', () => ({ waaiioDeliveryOn: vi.fn(async () => h.on) }));
vi.mock('@/lib/waaiio-delivery/desk-alerts', () => ({ runDeskTimer: h.run }));

import { GET } from '@/app/api/cron/waaiio-delivery-desk/route';

const req = {} as NextRequest;

beforeEach(() => { h.on = true; h.authError = null; h.run.mockClear(); });

describe('the desk timer cron', () => {
  it('runs the desk timer', async () => {
    expect(await (await GET(req)).json()).toEqual({ enabled: true, stops: 0, alertsSent: 1 });
    expect(h.run).toHaveBeenCalledWith(expect.anything(), 40_000);
  });

  it('keeps running while the switch is off', async () => {
    h.on = false;
    expect(await (await GET(req)).json()).toEqual({ enabled: false, stops: 0, alertsSent: 1 });
    expect(h.run).toHaveBeenCalledTimes(1);
  });

  it('a failed run answers 503', async () => {
    h.run.mockRejectedValueOnce(new Error('boom'));
    expect((await GET(req)).status).toBe(503);
  });

  it('a bad cron secret runs nothing', async () => {
    h.authError = new Response('no', { status: 401 });
    expect((await GET(req)).status).toBe(401);
    expect(h.run).not.toHaveBeenCalled();
  });
});
