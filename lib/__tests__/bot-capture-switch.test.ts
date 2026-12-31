/**
 * #1665 r7 S2/S3 — the staging capture switch at the real `MetaCloudService` messages boundary.
 * Only `fetch` (Meta), the service client's `.rpc` (the capture store), the logger and Sentry are
 * stubbed; the service, the switch and the reserved-range check are the real code.
 *
 *  - S2: a `/messages` send is captured only when the recipient is in +1 202 555 0100–0199, the
 *    flag is exactly `on` and the server's own Supabase ref is staging (8-way truth table).
 *    Production or unknown ref with the flag on sends to Meta and logs an error.
 *  - S2: every send method and every non-message call; a real number always goes to Meta.
 *  - S3(d): a production server with the flag variable set at all logs + raises Sentry once.
 *  - S3(e): flag unset → the capture store is never touched.
 *  - S5: a capture carries the run id and business id in force (request-scoped labels).
 *  - S5: a template keeps its name, body, header and button parameter values (an OTP code is readable).
 *  - Capture failure throws and never falls back to Meta.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
// Next.js puts AsyncLocalStorage on globalThis on the server; the capture labels use that global.
Object.assign(globalThis, { AsyncLocalStorage });

const m = vi.hoisted(() => ({
  logs: [] as Array<[string, unknown[]]>,
  sentry: [] as unknown[][],
  rpcs: [] as Array<[string, Record<string, unknown>]>,
  rpcError: null as null | { code: string; message: string },
}));
vi.mock('@/lib/logger', () => {
  const at = (level: string) => (...a: unknown[]) => { m.logs.push([level, a]); };
  const logger: Record<string, unknown> = { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@sentry/nextjs', () => ({ captureMessage: (...a: unknown[]) => { m.sentry.push(a); } }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      m.rpcs.push([name, args]);
      return m.rpcError ? { data: null, error: m.rpcError } : { data: 1, error: null };
    },
  }),
}));

import { MetaCloudService } from '@/lib/channels/meta-cloud';
import { CAPTURE_FLAG, isCapturedMessageId, resetCaptureTripwireForTests } from '@/lib/bot-capture/capture-switch';
import { withCaptureBusiness, withCaptureRun } from '@/lib/bot-capture/capture-context';
import { PRODUCTION_SUPABASE_REF, STAGING_SUPABASE_REF } from '@/lib/supabase/project-refs';

const STAGING_URL = `https://${STAGING_SUPABASE_REF}.supabase.co`;
const PRODUCTION_URL = `https://${PRODUCTION_SUPABASE_REF}.supabase.co`;
const OTHER_URL = 'https://abcdefghijklmnopqrst.supabase.co';
const RESERVED = '+12025550101';
const REAL = '+2348012345678';

let metaCalls: string[] = [];
const service = () => new MetaCloudService({ accessToken: 'test-token', phoneNumberId: '123456', wabaId: '654321' });
const errors = () => m.logs.filter(([level]) => level === 'error').map(([, a]) => String(a[0]));

function setServer({ flag, url }: { flag?: string; url?: string }) {
  if (flag === undefined) delete process.env[CAPTURE_FLAG]; else process.env[CAPTURE_FLAG] = flag;
  if (url === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL; else process.env.NEXT_PUBLIC_SUPABASE_URL = url;
}

const saved = { flag: process.env[CAPTURE_FLAG], url: process.env.NEXT_PUBLIC_SUPABASE_URL };
beforeEach(() => {
  Object.assign(m, { logs: [], sentry: [], rpcs: [], rpcError: null });
  metaCalls = [];
  resetCaptureTripwireForTests();
  vi.stubGlobal('fetch', async (url: string) => {
    metaCalls.push(String(url));
    return Response.json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.real' }], data: [], id: 'media-1' });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  setServer({ flag: saved.flag, url: saved.url });
});

describe('S2 truth table: range × flag × staging ref', () => {
  const cases: Array<[boolean, boolean, boolean]> = [];
  for (const inRange of [true, false]) for (const flagOn of [true, false]) for (const staging of [true, false]) cases.push([inRange, flagOn, staging]);

  it.each(cases)('in range %s, flag on %s, staging ref %s', async (inRange, flagOn, staging) => {
    setServer({ flag: flagOn ? 'on' : 'off', url: staging ? STAGING_URL : PRODUCTION_URL });
    const { messageId } = await service().sendText({ to: inRange ? RESERVED : REAL, text: 'hi' });
    const captured = inRange && flagOn && staging;
    expect(isCapturedMessageId(messageId)).toBe(captured);
    expect(metaCalls).toHaveLength(captured ? 0 : 1);
    expect(m.rpcs.map(([n]) => n)).toEqual(captured ? ['record_bot_capture'] : []);
  });
});

describe('S2 refused captures', () => {
  it('production ref with the flag on and a reserved number sends to Meta and logs an error', async () => {
    setServer({ flag: 'on', url: PRODUCTION_URL });
    expect((await service().sendText({ to: RESERVED, text: 'hi' })).messageId).toBe('wamid.real');
    expect(metaCalls).toHaveLength(1);
    expect(m.rpcs).toEqual([]);
    expect(m.logs).toContainEqual(['error', ['[BOT-CAPTURE] capture refused: this server is not the staging project', { ref: 'production' }]]);
  });

  it.each([OTHER_URL, undefined, 'http://tqjvrzopvtczxfxiwmnz.supabase.co', `${STAGING_URL}.evil.example`, 'not a url'])(
    'an unknown server ref (%s) sends to Meta and logs an error', async url => {
      setServer({ flag: 'on', url });
      expect((await service().sendText({ to: RESERVED, text: 'hi' })).messageId).toBe('wamid.real');
      expect(m.rpcs).toEqual([]);
      expect(m.logs).toContainEqual(['error', ['[BOT-CAPTURE] capture refused: this server is not the staging project', { ref: 'unknown' }]]);
    });

  it.each(['On', 'ON', 'true', '1', ' on', 'on ', ''])('flag value %j is not "on": sends to Meta', async flag => {
    setServer({ flag, url: STAGING_URL });
    await service().sendText({ to: RESERVED, text: 'hi' });
    expect(metaCalls).toHaveLength(1);
    expect(m.rpcs).toEqual([]);
  });
});

describe('S2 range edges (staging, flag on)', () => {
  beforeEach(() => setServer({ flag: 'on', url: STAGING_URL }));
  it.each([
    ['+12025550100', true], ['+12025550199', true], ['12025550150', true], ['+1 (202) 555-0123', true], ['001 202 555 0142', true],
    ['+12025550200', false], ['+12025550099', false], ['+120255501000', false], ['+1202555010', false], [REAL, false], ['', false],
  ])('%s captured: %s', async (to, captured) => {
    const { messageId } = await service().sendText({ to, text: 'hi' });
    expect(isCapturedMessageId(messageId)).toBe(captured);
    expect(metaCalls).toHaveLength(captured ? 0 : 1);
  });
});

describe('S2 every message kind, and calls that are not messages (staging, flag on)', () => {
  beforeEach(() => setServer({ flag: 'on', url: STAGING_URL }));

  it('stores text, buttons, list, image, document, audio and template with their ids', async () => {
    const s = service();
    await s.sendText({ to: RESERVED, text: 'Welcome' });
    await s.sendButtons({ to: RESERVED, bodyText: 'Choose', footerText: 'Powered by Waaiio', buttons: [{ id: 'menu_shop', title: 'Shop' }, { id: 'menu_help', title: 'Help' }] });
    await s.sendList({ to: RESERVED, headerText: 'Menu', bodyText: 'Pick one', footerText: 'Foot', buttonText: 'Open',
      sections: [{ title: 'A', rows: [{ id: 'row_1', title: 'One', description: 'First' }, { id: 'row_2', title: 'Two' }] }] });
    await s.sendImage({ to: RESERVED, imageUrl: 'https://example.test/a.png', caption: 'Look' });
    await s.sendDocument({ to: RESERVED, documentUrl: 'https://example.test/r.pdf', filename: 'r.pdf' });
    await s.sendAudio({ to: RESERVED, audioUrl: 'https://example.test/v.ogg' });
    await s.sendTemplate({ to: RESERVED, templateName: 'order_update' });
    expect(metaCalls.filter(u => u.endsWith('/messages'))).toEqual([]);
    const stored = m.rpcs.map(([, a]) => [a.p_message_type, a.p_text, a.p_header, a.p_footer, a.p_buttons, a.p_rows, a.p_media_url]);
    expect(stored).toEqual([
      ['text', 'Welcome', null, null, null, null, null],
      ['buttons', 'Choose', null, 'Powered by Waaiio', [{ id: 'menu_shop', title: 'Shop' }, { id: 'menu_help', title: 'Help' }], null, null],
      ['list', 'Pick one', 'Menu', 'Foot', null, [{ id: 'row_1', title: 'One', description: 'First' }, { id: 'row_2', title: 'Two' }], null],
      ['image', 'Look', null, null, null, null, 'https://example.test/a.png'],
      ['document', null, null, null, null, null, 'https://example.test/r.pdf'],
      ['audio', null, null, null, null, null, 'https://example.test/v.ogg'],
      ['template', null, 'order_update', null, null, null, null],
    ]);
    for (const [, a] of m.rpcs) expect([a.p_recipient, a.p_phone_number_id]).toEqual([RESERVED, '123456']);
  });

  it('S5: an authentication (OTP) template stores its code, readable from text and the copy-code button', async () => {
    await service().sendAuthenticationTemplate({ to: RESERVED, templateName: 'waaiio_login_otp', languageCode: 'en_US', code: '482913' });
    expect(metaCalls).toEqual([]);
    expect(m.rpcs).toHaveLength(1);
    const [name, a] = m.rpcs[0];
    expect(name).toBe('record_bot_capture');
    expect(a).toMatchObject({
      p_recipient: RESERVED, p_message_type: 'template', p_header: 'waaiio_login_otp', p_text: '482913',
      p_footer: null, p_buttons: [{ id: 'url:0', title: '482913' }], p_rows: null, p_media_url: null,
      p_run_id: null, p_business_id: null,
    });
  });

  it('S5: a template with header, body, URL and quick-reply parameters keeps every value in order', async () => {
    await service().sendTemplate({
      to: RESERVED, templateName: 'order_ready', components: [
        { type: 'header', parameters: [{ type: 'text', text: 'Ada Shop' }] },
        { type: 'body', parameters: [{ type: 'text', text: 'ORD-1001' }, { type: 'text', text: '12 Jan' }] },
        { type: 'button', sub_type: 'url', index: 0, parameters: [{ type: 'text', text: 'r/abc123' }] },
        { type: 'button', sub_type: 'quick_reply', index: 1, parameters: [{ type: 'payload', payload: 'track_ORD-1001' }] },
      ],
    });
    expect(metaCalls).toEqual([]);
    const a = m.rpcs[0][1];
    expect([a.p_message_type, a.p_header, a.p_text, a.p_footer, a.p_buttons]).toEqual([
      'template', 'order_ready', 'ORD-1001\n12 Jan', 'Ada Shop',
      [{ id: 'url:0', title: 'r/abc123' }, { id: 'quick_reply:1', title: 'track_ORD-1001' }],
    ]);
  });

  it('the authentication template to a real number goes to Meta with its components and stores nothing', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      metaCalls.push(String(url));
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.real' }] }), { status: 200 });
    }));
    const r = await service().sendAuthenticationTemplate({ to: REAL, templateName: 'waaiio_login_otp', languageCode: 'en_US', code: '482913' });
    expect(r.messageId).toBe('wamid.real');
    expect(m.rpcs).toEqual([]);
    expect(JSON.stringify(bodies[0])).toContain('482913');
  });

  it('S5: a capture stores the run id and business id in force; outside any run both are null', async () => {
    const BIZ = '22222222-2222-4222-8222-222222222222';
    await withCaptureRun('gh-9001-2', () => withCaptureBusiness(BIZ, () => service().sendText({ to: RESERVED, text: 'a' })));
    await withCaptureRun('gh-9001-2', () => service().sendText({ to: RESERVED, text: 'b' }));
    await withCaptureBusiness(BIZ, () => service().sendText({ to: RESERVED, text: 'c' }));
    await service().sendText({ to: RESERVED, text: 'd' });
    expect(m.rpcs.map(([, a]) => [a.p_text, a.p_run_id, a.p_business_id])).toEqual([
      ['a', 'gh-9001-2', BIZ], ['b', 'gh-9001-2', null], ['c', null, BIZ], ['d', null, null],
    ]);
  });

  it('S5: a malformed run id or a business id that is not a uuid is stored as null, never sent to the store', async () => {
    await withCaptureRun('bad run id!', () => withCaptureBusiness('not-a-uuid', () => service().sendText({ to: RESERVED, text: 'x' })));
    expect(m.rpcs.map(([, a]) => [a.p_run_id, a.p_business_id])).toEqual([[null, null]]);
  });

  it('the same sends to a real number all go to Meta and store nothing', async () => {
    const s = service();
    await s.sendText({ to: REAL, text: 'Welcome' });
    await s.sendButtons({ to: REAL, bodyText: 'Choose', buttons: [{ id: 'b', title: 'B' }] });
    await s.sendTemplate({ to: REAL, templateName: 'order_update' });
    expect(metaCalls.filter(u => u.endsWith('/123456/messages'))).toHaveLength(3);
    expect(m.rpcs).toEqual([]);
  });

  it('a read receipt and other non-message calls are never captured', async () => {
    const s = service();
    await s.markAsRead('wamid.incoming');
    await s.getBusinessProfile();
    expect(metaCalls).toHaveLength(2);
    expect(m.rpcs).toEqual([]);
  });
});

describe('S3 tripwire and switch-off', () => {
  it('a production server with the flag variable set logs an error and raises Sentry once per process', async () => {
    setServer({ flag: 'off', url: PRODUCTION_URL });
    await service().sendText({ to: REAL, text: 'a' });
    await service().sendText({ to: REAL, text: 'b' });
    expect(errors().filter(e => e.includes('is set on a production server'))).toHaveLength(1);
    expect(m.sentry).toEqual([[`${CAPTURE_FLAG} set on production`, { level: 'error', tags: { area: 'bot_capture' } }]]);
    expect(metaCalls).toHaveLength(2);
  });

  it('no tripwire on staging, or on production with the variable unset', async () => {
    setServer({ flag: 'on', url: STAGING_URL });
    await service().sendText({ to: REAL, text: 'a' });
    setServer({ url: PRODUCTION_URL });
    await service().sendText({ to: REAL, text: 'b' });
    expect(m.sentry).toEqual([]);
    expect(errors()).toEqual([]);
  });

  it('with the flag unset, a reserved number on staging goes to Meta and the store is never touched', async () => {
    setServer({ url: STAGING_URL });
    await service().sendText({ to: RESERVED, text: 'hi' });
    await service().sendButtons({ to: RESERVED, bodyText: 'x', buttons: [{ id: 'a', title: 'A' }] });
    expect(metaCalls).toHaveLength(2);
    expect(m.rpcs).toEqual([]);
    expect(m.logs).toEqual([]);
  });
});

describe('capture store failure', () => {
  it('throws and never falls back to Meta', async () => {
    setServer({ flag: 'on', url: STAGING_URL });
    m.rpcError = { code: '42501', message: 'permission denied' };
    await expect(service().sendText({ to: RESERVED, text: 'hi' })).rejects.toThrow('Captured send could not be stored');
    expect(metaCalls).toEqual([]);
  });
});
