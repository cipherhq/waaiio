/**
 * #1665 r7 S16/S17 — a staging-captured send through the real sender path (resolver → MetaCloudSender
 * → MetaCloudService). Meta is stubbed at fetch, the database by rows and an `.rpc` recorder.
 *
 *  - S16: a captured send reserves as usual, is recorded accepted with its `captured.` id, and its
 *    reservation is released at once through settle_message_cost('released'): never 'charged', never
 *    marked delivered, and Meta is never called. A real send is unchanged (no release; Meta settles it).
 *  - S17: a captured id needs no delivery wait: it is never registered, and a wait on captured ids
 *    alone is 'settled' at once; a mixed wait still waits on the real id only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
// Next.js puts AsyncLocalStorage on globalThis on the server; the capture labels use that global.
Object.assign(globalThis, { AsyncLocalStorage });

const m = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32);
  return { captures: [] as Array<Record<string, any>>, rows: {} as Record<string, any>, db: null as any, rpcs: [] as Array<[string, unknown]>, updates: [] as Array<[string, Record<string, unknown>]>, tables: [] as string[] };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.db }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.db }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: any = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: () => {} }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: () => {} }));

import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { awaitWhatsAppDelivery, registerDeliveryWait } from '@/lib/channels/delivery-wait';
import { CAPTURE_FLAG, isCapturedMessageId } from '@/lib/bot-capture/capture-switch';
import { withCaptureRun } from '@/lib/bot-capture/capture-context';
import { STAGING_SUPABASE_REF } from '@/lib/supabase/project-refs';
import { encryptToken } from '@/lib/encryption';

type Row = Record<string, any>;
const SHOP = '11111111-1111-4111-8111-111111111111';
const RESERVED = '+12025550101';
const REAL = '+2348012345678';
const channel = (): Row => ({
  id: 'ch', country_code: 'NG', phone_number: '2348000000000', channel_type: 'dedicated', connection_method: 'embedded_signup', business_id: SHOP, is_active: true,
  provider: 'meta_cloud', connection_status: 'active', waba_id: '100000000000002', phone_number_id: '100000000000003', meta_access_token: encryptToken('EAAshopkey'), meta_token_expires_at: null,
});

/** A fake of the app's client: rows filtered by equalities; every update and table read recorded. */
function client() {
  const from = (table: string) => {
    m.tables.push(table);
    const eq: Row = {};
    const b: Row = {};
    for (const name of ['select', 'not', 'is', 'in', 'order', 'limit', 'insert', 'upsert', 'delete']) b[name] = () => b;
    b.update = (vals: Record<string, unknown>) => { m.updates.push([table, vals]); return b; };
    b.eq = (c: string, v: unknown) => { eq[c] = v; return b; };
    const rows = () => {
      const all: Row[] = m.rows[table] ?? [];
      return { data: all.filter(row => Object.entries(eq).every(([c, v]) => !(c in row) || row[c] === v)), error: null as any };
    };
    b.maybeSingle = async () => ({ data: rows().data[0] ?? null, error: null });
    b.single = async () => ({ data: rows().data[0] ?? null, error: null });
    b.then = (ok: any, no: any) => Promise.resolve(rows()).then(ok, no);
    return b;
  };
  const rpc = async (name: string, args: Row) => {
    m.rpcs.push([name, args.p_outcome]);
    if (name === 'check_or_authorize_send') return { data: { authorized: true }, error: null };
    if (name === 'record_bot_capture') { m.captures.push(args); return { data: 7, error: null }; }
    return { data: { settled: true }, error: null };
  };
  return { from, rpc };
}

let metaCalls: string[] = [];
const saved = { flag: process.env[CAPTURE_FLAG], url: process.env.NEXT_PUBLIC_SUPABASE_URL };
beforeEach(() => {
  Object.assign(m, { db: client(), captures: [], rpcs: [], updates: [], tables: [], rows: {
    businesses: [{ id: SHOP, country_code: 'NG', assigned_channel_id: 'ch', whatsapp_channel_id: null, wa_method: 'transfer', messaging_suspended: false }],
    whatsapp_channels: [channel()],
    message_send_attempts: [{ id: 'attempt' }],
  } });
  metaCalls = [];
  process.env[CAPTURE_FLAG] = 'on';
  process.env.NEXT_PUBLIC_SUPABASE_URL = `https://${STAGING_SUPABASE_REF}.supabase.co`;
  vi.stubGlobal('fetch', async (url: string) => {
    metaCalls.push(String(url));
    return Response.json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.real' }] });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  if (saved.flag === undefined) delete process.env[CAPTURE_FLAG]; else process.env[CAPTURE_FLAG] = saved.flag;
  if (saved.url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL; else process.env.NEXT_PUBLIC_SUPABASE_URL = saved.url;
});

const sender = async () => (await new ChannelResolver(m.db).resolveByBusinessId(SHOP))!.sender;
const attemptUpdates = () => m.updates.filter(([t]) => t === 'message_send_attempts').map(([, v]) => v);

describe('S16 metering of a captured send', () => {
  it('reserves, records accepted with the captured id, releases at once, never charges, never calls Meta', async () => {
    const result = await (await sender()).sendText({ to: RESERVED, text: 'hi' });
    expect(isCapturedMessageId(result.messageId)).toBe(true);
    // markAccepted always drains buffered statuses for the id; a captured id has none.
    expect(m.rpcs).toEqual([['check_or_authorize_send', undefined], ['record_bot_capture', undefined],
      ['drain_unmatched_attempt_statuses', undefined], ['settle_message_cost', 'released']]);
    expect(metaCalls).toEqual([]);
    const accepted = attemptUpdates().find(v => v.status === 'accepted');
    expect(accepted?.meta_message_id).toBe(result.messageId);
    expect(attemptUpdates().some(v => v.status === 'delivered')).toBe(false);
  });

  it('S5: the capture is labelled with the business the sender is bound to and the run in force', async () => {
    const s = await sender();
    await withCaptureRun('run-42-1', () => s.sendText({ to: RESERVED, text: 'hi' }));
    await s.sendText({ to: RESERVED, text: 'no run' });
    expect(m.captures.map(a => [a.p_run_id, a.p_business_id])).toEqual([['run-42-1', SHOP], [null, SHOP]]);
  });

  it('a real number on the same server is sent to Meta and left reserved for the webhook to settle', async () => {
    const result = await (await sender()).sendText({ to: REAL, text: 'hi' });
    expect(result.messageId).toBe('wamid.real');
    expect(m.rpcs).toEqual([['check_or_authorize_send', undefined], ['drain_unmatched_attempt_statuses', undefined]]);
    expect(metaCalls.filter(u => u.endsWith('/messages'))).toHaveLength(1);
  });

  it('with the flag off, a reserved number is sent to Meta and not released', async () => {
    process.env[CAPTURE_FLAG] = 'off';
    const result = await (await sender()).sendText({ to: RESERVED, text: 'hi' });
    expect(result.messageId).toBe('wamid.real');
    expect(m.rpcs).toEqual([['check_or_authorize_send', undefined], ['drain_unmatched_attempt_statuses', undefined]]);
  });
});

describe('S17 delivery wait for captured ids', () => {
  it('never registers a captured id', async () => {
    expect(await registerDeliveryWait(m.db, 'captured.abc')).toBe(true);
    expect(m.tables).toEqual([]);
  });

  it('a wait on captured ids alone is settled at once, without reading or writing the wait table', async () => {
    const sleep = vi.fn(async () => {});
    expect(await awaitWhatsAppDelivery(m.db, ['captured.a', 'captured.b'], { sleep })).toBe('settled');
    expect(m.tables).toEqual([]);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('a mixed wait still waits on the real id only', async () => {
    m.rows.whatsapp_delivery_waits = [{ wamid: 'wamid.real', status: 'delivered' }];
    const seen: unknown[] = [];
    const db = m.db;
    const from = db.from;
    db.from = (table: string) => {
      const b = from(table);
      const inner = b.in;
      b.in = (col: string, vals: unknown) => { seen.push(vals); return inner(col, vals); };
      return b;
    };
    expect(await awaitWhatsAppDelivery(db, ['captured.a', 'wamid.real'])).toBe('settled');
    expect(seen.every(v => JSON.stringify(v) === '["wamid.real"]')).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
  });

  it('an empty list is still skipped', async () => {
    expect(await awaitWhatsAppDelivery(m.db, [])).toBe('skipped');
  });
});
