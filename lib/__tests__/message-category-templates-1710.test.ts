/**
 * #1710 PR B: a shop's template sends name the template's real Meta category. The send guard
 * refuses a business send with no category, so before this every template below was refused
 * and the route fell back to free text (which Meta refuses outside the 24-hour window).
 *
 * - sendWithTemplate (polls, surveys, event and opt-in invites): looks the category up once per
 *   channel and template through resolveTemplateCategory; unknown → no template, the fallback runs.
 * - waitlist Notify: the opening template carries its category; a failed customer no longer uses
 *   up one of the N places, so customers further down still get told.
 * - Source check: every template send in the fixed files names a category (guard, not behaviour).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createMemoryDb } from './helpers/memory-db';

const h = vi.hoisted(() => ({
  category: vi.fn(),
  sent: [] as Array<Record<string, unknown>>,
  failTo: new Set<string>(),
  db: null as any,
  cloud: { id: 'cloud' } as object | undefined,
}));

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/bot/automation/sealed-rule-actions', () => ({ resolveTemplateCategory: (...a: unknown[]) => h.category(...a) }));

const record = (kind: string) => async (m: Record<string, unknown>) => {
  h.sent.push({ kind, ...m });
  if (h.failTo.has(String(m.to))) throw new Error('send refused');
  return { success: true, messageId: 'wamid.x' };
};
const sender = { sendTemplate: record('template'), sendText: record('text'), sendButtons: record('buttons') };

vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class { async resolveByBusinessId() { return { channel: { id: 'ch-1' }, sender, cloud: h.cloud }; } },
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/api-auth', () => ({ authenticateRequest: async () => ({ user: { id: 'owner-1' }, service: h.db }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/channels/send-or-email', () => ({
  findCustomerEmail: async () => null,
  sendOrEmail: async (o: { sender: typeof sender; to: string; text: string; messageCategory?: string }) => {
    try { await o.sender.sendText({ to: o.to, text: o.text, messageCategory: o.messageCategory }); return { whatsapp: 'sent', email: 'no_address' }; }
    catch { return { whatsapp: 'failed', email: 'no_address' }; }
  },
}));

const { sendWithTemplate } = await import('@/lib/channels/send-with-template');

beforeEach(() => {
  h.category.mockReset(); h.sent.length = 0; h.failTo.clear(); h.cloud = { id: 'cloud' };
});

describe('#1710 sendWithTemplate names the template category', () => {
  const followUpFn = vi.fn(async (s: typeof sender, to: string) => { await s.sendButtons({ to, body: 'b', messageCategory: 'service' }); });

  it('sends the template with the category Meta gives, then the follow-up', async () => {
    h.category.mockResolvedValue('marketing');
    const cloud = {};
    const r = await sendWithTemplate({ sender: sender as never, cloud: cloud as never, to: '1', templateName: 'feedback_request', templateParams: ['a'], followUpFn: followUpFn as never });
    expect(r.sent).toBe(true);
    expect(h.sent[0]).toMatchObject({ kind: 'template', templateName: 'feedback_request', messageCategory: 'marketing' });
    expect(h.sent[1]).toMatchObject({ kind: 'buttons' });
  });

  it('an unknown category sends no template; the follow-up goes on its own', async () => {
    h.category.mockResolvedValue(null);
    const r = await sendWithTemplate({ sender: sender as never, cloud: {} as never, to: '1', templateName: 't', templateParams: [], followUpFn: followUpFn as never });
    expect(r.sent).toBe(true);
    expect(h.sent.map(s => s.kind)).toEqual(['buttons']);
  });

  it('a failed lookup is treated as unknown', async () => {
    h.category.mockRejectedValue(new Error('meta down'));
    const r = await sendWithTemplate({ sender: sender as never, cloud: {} as never, to: '1', templateName: 't', templateParams: [], templateOnly: true });
    expect(r.sent).toBe(false);
    expect(h.sent).toEqual([]);
  });

  it('no channel account to ask: no template', async () => {
    const r = await sendWithTemplate({ sender: sender as never, to: '1', templateName: 't', templateParams: [], templateOnly: true });
    expect(r.sent).toBe(false);
    expect(h.category).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
  });

  it('looks the category up once per channel and template, not once per customer', async () => {
    h.category.mockResolvedValue('utility');
    const cloud = {};
    for (const to of ['1', '2', '3']) await sendWithTemplate({ sender: sender as never, cloud: cloud as never, to, templateName: 'x', templateParams: [], templateOnly: true });
    expect(h.category).toHaveBeenCalledTimes(1);
    expect(h.sent.filter(s => s.kind === 'template')).toHaveLength(3);
  });
});

const BIZ = '11111111-1111-4111-8111-111111111111';
const entry = (n: number) => ({ id: `w${n}`, business_id: BIZ, customer_phone: `+234800000000${n}`, customer_name: `C${n}`, status: 'waiting', created_at: `2026-11-0${n}T00:00:00Z` });

async function notify(body: Record<string, unknown>, entries: ReturnType<typeof entry>[]) {
  h.db = createMemoryDb({ businesses: [{ id: BIZ, name: 'Biz' }], waitlist_entries: entries });
  vi.resetModules();
  const { POST } = await import('@/app/api/waitlist/notify/route');
  const { NextRequest } = await import('next/server');
  const res = await POST(new NextRequest('https://app.test/api/waitlist/notify', { method: 'POST', body: JSON.stringify({ businessId: BIZ, ...body }) }));
  return { res: await res.json(), rows: h.db.tables.waitlist_entries as Array<{ id: string; status: string }> };
}

describe('#1710 waitlist Notify', () => {
  it('the opening template carries its Meta category', async () => {
    h.category.mockResolvedValue('utility');
    await notify({ entryId: 'w1' }, [entry(1)]);
    expect(h.sent[0]).toMatchObject({ kind: 'template', templateName: 'booking_confirmation', messageCategory: 'utility' });
  });

  it('unknown category: no template, the service text goes instead', async () => {
    h.category.mockResolvedValue(null);
    const { rows } = await notify({ entryId: 'w1' }, [entry(1)]);
    expect(h.sent.map(s => s.kind)).toEqual(['text']);
    expect(rows[0].status).toBe('notified');
  });

  it('customers who cannot be reached do not use up the places: the next ones in line are told', async () => {
    h.category.mockResolvedValue(null);
    h.failTo.add('2348000000001'); h.failTo.add('2348000000002');
    const { res, rows } = await notify({ count: 2 }, [entry(1), entry(2), entry(3), entry(4), entry(5)]);
    expect(res.notified_count).toBe(2);
    expect(Object.fromEntries(rows.map(r => [r.id, r.status]))).toEqual({ w1: 'waiting', w2: 'waiting', w3: 'notified', w4: 'notified', w5: 'waiting' });
  });

  it('stops at the number asked for when everyone is reachable (unchanged)', async () => {
    h.category.mockResolvedValue(null);
    const { res, rows } = await notify({ count: 2 }, [entry(1), entry(2), entry(3)]);
    expect(res.notified_count).toBe(2);
    expect(rows.map(r => r.status)).toEqual(['notified', 'notified', 'waiting']);
  });
});

const FIXED = [
  'app/api/waitlist/notify/route.ts', 'app/api/contracts/revoke/route.ts', 'app/api/contracts/bulk-send/route.ts',
  'app/api/contracts/resend/route.ts', 'app/api/promotions/winners/contact/route.ts',
  'app/api/promotions/verification/send/route.ts', 'lib/promotions/fulfillment-notification.ts', 'lib/channels/send-with-template.ts',
];
const CALLERS = ['app/api/polls/[id]/send/route.ts', 'app/api/surveys/[id]/send/route.ts', 'app/api/events/invite/route.ts', 'app/api/invite-optin/route.ts'];

function args(file: string, call: RegExp): string[] {
  const s = readFileSync(file, 'utf8'); const out: string[] = [];
  for (const m of s.matchAll(call)) {
    let i = m.index! + m[0].length; let depth = 1;
    while (i < s.length && depth) { depth += s[i] === '(' ? 1 : s[i] === ')' ? -1 : 0; i++; }
    out.push(s.slice(m.index! + m[0].length, i - 1));
  }
  return out;
}

describe('#1710 template sends name a category (source check)', () => {
  it.each(FIXED)('%s: every sendTemplate names messageCategory', file => {
    const calls = args(file, /\.sendTemplate\??\.?\s*\(/g);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter(a => !a.includes('messageCategory'))).toEqual([]);
  });
  it.each(CALLERS)('%s: every sendWithTemplate passes the channel account', file => {
    const calls = args(file, /\bsendWithTemplate\s*\(/g);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter(a => !/\bcloud\s*:/.test(a))).toEqual([]);
  });
});
