/**
 * Item 3 (2026-12-08): after an admin rejects a customer's refund request, the
 * shop owner is emailed the reason (Owner Q1 A, Q2 A, Q5 A) and the customer is
 * told on WhatsApp, or by email when their 24-hour window has closed (Q3 B,
 * Q6 A, Q7 C), in their own language within the shop's plan (Q9 B, Q10 A). A
 * customer whose details the shop deleted still gets WhatsApp (Q11).
 *
 * The real reject route, the real shop-email function, the real customer
 * notifier, the real language helpers, flow copy and email lookup run against an
 * in-memory client. Mocked: the email transport, the WhatsApp channel resolver
 * and its sender, the window read, the customer suspension and email-block
 * reads, the step-up, the audit writer, Sentry, and translation (never called).
 * The real route on real PostgreSQL is in refund-request-decide-588.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, unknown>;
type Mail = { to: string; subject: string; html: string; noRetry?: boolean; idempotencyKey?: string };
type Buttons = { to: string; body: string; buttons: Array<{ id: string; title: string }>; footer?: string; messageCategory?: string; noRetry?: boolean };

const st = vi.hoisted(() => ({
  db: null as unknown,
  role: 'admin',
  mails: [] as Mail[],
  failMailTo: new Set<string>(),
  audits: [] as Array<{ action: string; actorId?: string; entityType?: string; entityId?: string; details?: Record<string, unknown> }>,
  auditError: null as null | string,
  resolved: true,
  resolverThrows: false,
  resolverCalls: [] as string[],
  buttons: [] as Buttons[],
  texts: [] as Array<{ to: string; text: string }>,
  sendError: null as unknown,
  window: 'open' as 'open' | 'closed' | 'unknown',
  windowCalls: [] as Array<[string | undefined, string]>,
  suspension: 'clear' as 'clear' | 'suspended' | 'unknown',
  suspensionCalls: [] as string[],
  blocked: false,
  blockCalls: [] as Array<Record<string, unknown>>,
  translateCalls: 0,
  channelId: 'chan-own',
}));

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/email/client', () => ({
  sendEmail: async (m: Mail) => { st.mails.push(m); return { success: !st.failMailTo.has(m.to) }; },
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => st.db }));
vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: async (_r: unknown, opts?: { requiredRole?: string }) =>
    (opts?.requiredRole ?? 'admin') === st.role ? { userId: ADMIN, role: st.role } : null,
}));
vi.mock('@/lib/admin-step-up', async orig => ({ ...(await orig() as object), consumeStepUp: async () => undefined }));
vi.mock('@/lib/admin-audit', () => ({
  logAdminAudit: async (e: (typeof st.audits)[number]) => { st.audits.push(e); return st.auditError ? { error: st.auditError } : {}; },
}));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    async resolveByBusinessId(businessId: string) {
      st.resolverCalls.push(businessId);
      if (st.resolverThrows) throw new Error('resolver exploded');
      if (!st.resolved) return null;
      return {
        channel: { id: st.channelId },
        sender: {
          sendButtons: async (m: Buttons) => { if (st.sendError) throw st.sendError; st.buttons.push(m); return { success: true }; },
          sendText: async (m: { to: string; text: string }) => { st.texts.push(m); return { success: true }; },
        },
      };
    }
  },
}));
vi.mock('@/lib/forms/form-send', async orig => ({
  ...(await orig() as object),
  serviceWindowState: async (_db: unknown, channelId: string | undefined, phone: string) => { st.windowCalls.push([channelId, phone]); return st.window; },
}));
vi.mock('@/lib/customer-suspension', async orig => ({
  ...(await orig() as object),
  proactiveSuspensionStatus: async (_db: unknown, phone: string) => { st.suspensionCalls.push(phone); return st.suspension; },
}));
vi.mock('@/lib/customer-block', async orig => ({
  ...(await orig() as object),
  customerEmailSendBlocked: async (_db: unknown, input: Record<string, unknown>) => { st.blockCalls.push(input); return st.blocked; },
}));
vi.mock('@/lib/bot/translate', async orig => ({
  ...(await orig() as object),
  translateBotResponse: async (text: string) => { st.translateCalls++; return text; },
}));

import * as Sentry from '@sentry/nextjs';
import { createHash } from 'node:crypto';
import { MetaApiError } from '@/lib/channels/meta-api-error';
import { POST as decide } from '@/app/api/admin/refund-requests/[id]/decide/route';
import { fillFlowCopy, getFlowCopy, _FLOW_COPY_FOR_TESTS, PLACEHOLDER_SCHEMA, OWNER_REVIEW_ITEMS } from '@/lib/bot/flows/flow-localization';
import { getEffectiveLanguages, CERTIFIED_LANGUAGES, SUPPORTED_LANGUAGES } from '@/lib/bot/language-policy';
import { resolveProactiveLocalization } from '@/lib/payments/proactive-localization';
import { lookupStoreCustomerEmail, resolveStoreCustomerEmail } from '@/lib/bot/flows/shared/customer-email';
import { notifyWaitlistOnSlotOpen } from '@/lib/waitlist/auto-notify';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const REQ = '0e000000-0000-4000-8000-000000000001';
const BIZ = '0b000000-0000-4000-8000-000000000001';
const OTHER_BIZ = '0b000000-0000-4000-8000-000000000002';
const PAY = '0a000000-0000-4000-8000-000000000001';
const OWNER = '0c000000-0000-4000-8000-000000000001';
const DIGITS = '2348012345678';
const PLUS = `+${DIGITS}`;
const WHY = 'Duplicate of an earlier request';
const tomb = (phone: string) => `deleted_${createHash('sha256').update(phone).digest('hex').slice(0, 16)}`;

// ─── In-memory client ───────────────────────────────────────────────

class FakeDb {
  tables: Record<string, Row[]> = {};
  /** Fails a read: key is `table` or `table:columns`. */
  errors: Record<string, { message: string }> = {};
  writes: Array<{ table: string; op: string }> = [];
  from(table: string) { return new Query(this, table); }
}
class Query {
  private filters: Array<(r: Row) => boolean> = [];
  private cols = '';
  private lim?: number;
  private ord?: [string, boolean];
  private mode: 'many' | 'maybe' | 'single' = 'many';
  private upd?: Row;
  constructor(private db: FakeDb, private table: string) {}
  select(cols = '*') { this.cols = cols; return this; }
  eq(c: string, v: unknown) { this.filters.push(r => r[c] === v); return this; }
  in(c: string, vs: unknown[]) { this.filters.push(r => vs.includes(r[c])); return this; }
  is(c: string, v: unknown) { this.filters.push(r => (r[c] ?? null) === v); return this; }
  gte(c: string, v: string) { this.filters.push(r => String(r[c]) >= v); return this; }
  lte(c: string, v: string) { this.filters.push(r => String(r[c]) <= v); return this; }
  or(expr: string) {
    const parts = expr.split(',').map(p => { const [c, , ...v] = p.split('.'); return [c, v.join('.')] as const; });
    this.filters.push(r => parts.some(([c, v]) => String(r[c]) === v));
    return this;
  }
  order(c: string, o?: { ascending?: boolean }) { this.ord = [c, o?.ascending !== false]; return this; }
  limit(n: number) { this.lim = n; return this; }
  maybeSingle() { this.mode = 'maybe'; return this; }
  single() { this.mode = 'single'; return this; }
  update(v: Row) { this.upd = v; return this; }
  insert() { this.db.writes.push({ table: this.table, op: 'insert' }); return Promise.resolve({ data: null, error: null }); }
  upsert() { this.db.writes.push({ table: this.table, op: 'upsert' }); return Promise.resolve({ data: null, error: null }); }
  delete() { this.db.writes.push({ table: this.table, op: 'delete' }); return this; }
  then<T>(res: (v: { data: unknown; error: unknown }) => T, rej?: (e: unknown) => T) { return Promise.resolve(this.run()).then(res, rej); }
  private run(): { data: unknown; error: unknown } {
    const err = this.db.errors[`${this.table}:${this.upd ? 'update' : this.cols}`] ?? (this.upd ? undefined : this.db.errors[this.table]);
    if (err) return { data: null, error: err };
    let rows = (this.db.tables[this.table] ?? []).filter(r => this.filters.every(f => f(r)));
    if (this.upd) {
      this.db.writes.push({ table: this.table, op: 'update' });
      rows.forEach(r => Object.assign(r, this.upd));
      return { data: rows.map(r => ({ id: r.id })), error: null };
    }
    if (this.ord) {
      const [c, asc] = this.ord;
      rows = [...rows].sort((a, b) => (String(a[c] ?? '') < String(b[c] ?? '') ? -1 : 1) * (asc ? 1 : -1));
    }
    if (this.lim !== undefined) rows = rows.slice(0, this.lim);
    if (this.mode === 'many') return { data: rows, error: null };
    if (!rows[0] && this.mode === 'single') return { data: null, error: { code: 'PGRST116', message: 'no rows' } };
    return { data: rows[0] ?? null, error: null };
  }
}

let db: FakeDb;
function seed(over: {
  tier?: string; whitelabel?: boolean | null; suspended?: boolean | null; name?: string; currency?: string; amount?: number;
  customerName?: string | null; phone?: string; payBiz?: string; ownerEmail?: string | null; languages?: string[] | null; status?: string;
} = {}) {
  // Each seed is one fresh run: recordings start empty.
  for (const list of [st.mails, st.audits, st.resolverCalls, st.buttons, st.texts, st.windowCalls, st.suspensionCalls, st.blockCalls]) list.length = 0;
  db = new FakeDb();
  db.tables = {
    refund_requests: [{
      id: REQ, business_id: BIZ, payment_id: PAY, amount: over.amount ?? 5000, status: over.status ?? 'pending',
      customer_phone: over.phone ?? DIGITS, customer_name: over.customerName === undefined ? 'Ada' : over.customerName,
    }],
    payments: [{ id: PAY, business_id: over.payBiz ?? BIZ, currency: over.currency ?? 'NGN', amount: 5000 }],
    businesses: [{
      id: BIZ, name: over.name ?? 'Mama Put', owner_id: OWNER, subscription_tier: over.tier ?? 'business',
      is_whitelabel: over.whitelabel ?? false, messaging_suspended: over.suspended === undefined ? false : over.suspended,
      notify_email_enabled: false,
    }],
    profiles: [{ id: OWNER, email: over.ownerEmail === undefined ? 'owner@shop.test' : over.ownerEmail, notify_email_enabled: false }],
    customer_profiles: [],
    bot_sessions: [],
    ai_conversation_config: over.languages === undefined ? [] : [{ business_id: BIZ, enabled_languages: over.languages }],
    bookings: [],
    reservations: [],
  };
  st.db = db;
}
const shopPick = (lang: string, phone = PLUS) => db.tables.customer_profiles.push({ business_id: BIZ, phone, preferred_language: lang, email: null, deleted_at: null, updated_at: '2026-12-01' });
const customerWide = (lang: string) => db.tables.profiles.push({ id: 'cust-profile', phone: PLUS, preferred_response_language: lang });
const session = (lang: string) => db.tables.bot_sessions.push({
  whatsapp_number: DIGITS, business_id: BIZ, is_active: true, expires_at: '2999-01-01T00:00:00Z', created_at: '2026-12-08', session_data: { _detected_language: lang },
});
const storedEmail = (email: string, phone = PLUS, extra: Row = {}) => db.tables.customer_profiles.push({ business_id: BIZ, phone, email, deleted_at: null, updated_at: '2026-12-02', ...extra });

const post = (body: unknown, id = REQ) => decide(new NextRequest(`https://admin.test/api/admin/refund-requests/${id}/decide`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}), { params: Promise.resolve({ id }) });
const reject = (reason = WHY) => post({ decision: 'reject', reason, stepUpId: 'step-1' });

const shopMails = () => st.mails.filter(m => m.to === 'owner@shop.test');
const customerMails = () => st.mails.filter(m => m.to !== 'owner@shop.test');
const noticeRow = () => {
  const rows = st.audits.filter(a => a.action === 'refund_request_customer_notified');
  expect(rows).toHaveLength(1);
  return rows[0];
};
const notified = () => noticeRow().details;
const sentryOps = () => vi.mocked(Sentry.captureException).mock.calls.map(c => (c[1] as { tags?: { op?: string } })?.tags?.op);

beforeEach(() => {
  Object.assign(st, {
    role: 'admin', auditError: null, resolved: true, resolverThrows: false, sendError: null, window: 'open',
    suspension: 'clear', blocked: false, translateCalls: 0, channelId: 'chan-own',
  });
  seed();
  st.failMailTo.clear();
  vi.mocked(Sentry.captureException).mockClear();
});

// ─── Shop email ─────────────────────────────────────────────────────

describe('shop email (F1–F4, S1, S5)', () => {
  it('one email to the owner: subject and body are the approved sentence, in the payment currency, once, keyed', async () => {
    const res = await reject();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, status: 'rejected' });
    expect(db.tables.refund_requests[0]).toMatchObject({ status: 'rejected', admin_notes: WHY, reviewed_by: ADMIN });
    const [mail] = shopMails();
    expect(shopMails()).toHaveLength(1);
    const sentence = `A refund request from Ada for ₦5,000 was rejected: ${WHY}.`;
    expect(mail.subject).toBe(sentence);
    expect(mail.html).toContain(`>${sentence}<`);
    expect(mail).toMatchObject({ noRetry: true, idempotencyKey: `refund-request-rejected/${REQ}` });
    expect(mail.html).not.toContain(DIGITS);
    expect(mail.subject).not.toContain(DIGITS);
    // The first audit row is unchanged.
    expect(st.audits.find(a => a.action === 'refund_request_rejected')?.details).toEqual({ payment_id: PAY, business_id: BIZ, amount: 5000, reason: WHY });
  });

  it('"a customer" when the name is empty; dollars and pounds in their own currency', async () => {
    seed({ customerName: '  ', currency: 'USD', amount: 20 });
    await reject();
    expect(shopMails()[0].subject).toBe(`A refund request from a customer for $20 was rejected: ${WHY}.`);
    seed({ customerName: null, currency: 'GBP', amount: 15 });
    st.mails.length = 0;
    await reject();
    expect(shopMails()[0].subject).toBe(`A refund request from a customer for £15 was rejected: ${WHY}.`);
  });

  it('M597 (item 4): a £15.50 request is rejected, audited and emailed at £15.50', async () => {
    seed({ currency: 'GBP', amount: 15.5 });
    await reject();
    expect(shopMails()[0].subject).toContain('for £15.50 was rejected');
    expect(st.audits.find(a => a.action === 'refund_request_rejected')?.details).toMatchObject({ amount: 15.5 });
  });

  it('the reason and the customer name arrive as text, never markup; the subject has no line breaks and is at most 200 characters', async () => {
    seed({ customerName: '<a href=x>Ada</a>' });
    await reject('<a href=x>click</a>\nnow');
    const { html, subject } = shopMails()[0];
    expect(html).not.toMatch(/<a[\s>]/);
    expect(html).toContain('&lt;a href=x&gt;Ada&lt;/a&gt;');
    expect(html).toContain('&lt;a href=x&gt;click&lt;/a&gt;');
    expect(subject).not.toMatch(/[\r\n]/);
    seed();
    st.mails.length = 0;
    await reject('x'.repeat(500));
    expect(shopMails()[0].subject.length).toBe(200);
  });

  it('sent even though the shop switched email notifications off (Q2 A)', async () => {
    expect(db.tables.businesses[0].notify_email_enabled).toBe(false);
    await reject();
    expect(shopMails()).toHaveLength(1);
  });

  it('a payment of another shop is never used: no shop email, no customer notice, payment_unreadable', async () => {
    seed({ payBiz: OTHER_BIZ });
    expect((await reject()).status).toBe(200);
    expect(st.mails).toEqual([]);
    expect(st.resolverCalls).toEqual([]);
    expect(st.buttons).toEqual([]);
    expect(notified()).toEqual({ business_id: BIZ, customer_notified: 'not_told', why: 'payment_unreadable' });
    expect(sentryOps()).toContain('refund_request.reject_email');
  });

  it('no owner email, or a failed send: reported, the decision stands, the customer is still told', async () => {
    seed({ ownerEmail: null });
    expect((await reject()).status).toBe(200);
    expect(shopMails()).toEqual([]);
    expect(sentryOps()).toContain('refund_request.reject_email');
    expect(notified()).toMatchObject({ customer_notified: 'whatsapp' });

    seed();
    st.audits.length = 0;
    vi.mocked(Sentry.captureException).mockClear();
    st.failMailTo.add('owner@shop.test');
    expect((await reject()).status).toBe(200);
    expect(db.tables.refund_requests[0].status).toBe('rejected');
    expect(st.audits.map(a => a.action)).toEqual(['refund_request_rejected', 'refund_request_customer_notified']);
    expect(sentryOps()).toEqual(['refund_request.reject_email']);
  });
});

// ─── Decision gate ──────────────────────────────────────────────────

describe('nothing is sent when nothing was rejected (F6, F7)', () => {
  const nothingSent = () => {
    expect(st.mails).toEqual([]);
    expect(st.buttons).toEqual([]);
    expect(st.resolverCalls).toEqual([]);
    expect(st.audits.filter(a => a.action === 'refund_request_customer_notified')).toEqual([]);
  };

  it('a second reject gets 409 and sends nothing more', async () => {
    await reject();
    st.mails.length = 0; st.buttons.length = 0; st.resolverCalls.length = 0; st.audits.length = 0;
    expect((await reject()).status).toBe(409);
    nothingSent();
  });

  it('400, 403, 404, 409 (processing) and 500 send nothing', async () => {
    expect((await post({ decision: 'reject', reason: ' ', stepUpId: 's' })).status).toBe(400);
    st.role = 'finance';
    expect((await reject()).status).toBe(403);
    st.role = 'admin';
    expect((await post({ decision: 'reject', reason: WHY, stepUpId: 's' }, '0e000000-0000-4000-8000-0000000000ff')).status).toBe(404);
    seed({ status: 'processing' });
    expect((await reject()).status).toBe(409);
    seed();
    db.errors['refund_requests:update'] = { message: 'boom' };
    expect((await reject()).status).toBe(500);
    nothingSent();
  });
});

// ─── Customer notice: WhatsApp ──────────────────────────────────────

describe('customer WhatsApp (F8, F9, F13, F14)', () => {
  it('window open: one service message with the next-steps menu, digits-only, once', async () => {
    seed({ tier: 'growth' });
    await reject();
    expect(st.resolverCalls).toEqual([BIZ]);
    expect(st.windowCalls).toEqual([['chan-own', DIGITS]]);
    expect(st.buttons).toEqual([{
      to: DIGITS,
      body: 'Your refund request for ₦5,000 at Mama Put was not approved. If you have questions, please contact Mama Put.\n\nWhat would you like to do next?',
      buttons: [{ id: `menu:${BIZ}`, title: 'View Options' }],
      footer: 'Powered by Waaiio.com',
      messageCategory: 'service',
      noRetry: true,
      billingPurpose: 'refund',
    }]);
    expect(customerMails()).toEqual([]);
    expect(noticeRow()).toMatchObject({
      actorId: ADMIN, entityType: 'refund_request', entityId: REQ,
      details: { business_id: BIZ, customer_notified: 'whatsapp' },
    });
  });

  it('a white-label shop has no footer; a "+" phone is sent digits-only everywhere', async () => {
    seed({ whitelabel: true, phone: PLUS });
    await reject();
    expect(st.buttons[0].footer).toBeUndefined();
    expect(st.buttons[0].to).toBe(DIGITS);
    expect(st.suspensionCalls).toEqual([DIGITS]);
    expect(st.windowCalls[0][1]).toBe(DIGITS);
  });

  it('the admin reason never reaches the customer, in any language, on WhatsApp or by email', async () => {
    const marker = 'REASON-MARKER-7731';
    for (const lang of SUPPORTED_LANGUAGES) {
      for (const window of ['open', 'closed'] as const) {
        seed();
        session(lang);
        storedEmail('ada@example.com');
        st.window = window;
        st.buttons.length = 0; st.mails.length = 0;
        await reject(marker);
        const out = [...st.buttons.map(b => JSON.stringify(b)), ...customerMails().map(m => m.subject + m.html)];
        expect(out).toHaveLength(1);
        expect(out[0]).not.toContain(marker);
      }
    }
  });

  it('translate() is never called', async () => {
    seed();
    session('yo');
    await reject();
    expect(st.translateCalls).toBe(0);
  });
});

// ─── Language (Q9 B, Q10 A) ─────────────────────────────────────────

describe('customer language, as production stores it (F11, S12)', () => {
  const bodyFor = async (setup: () => void, tier = 'business', languages?: string[]) => {
    seed({ tier, languages });
    setup();
    await reject();
    return st.buttons.at(-1)!;
  };
  const textIn = (lang: string) => fillFlowCopy(lang, 'refund.rejected', { amount: '₦5,000', shop: 'Mama Put' }, { allowUncertified: true });

  it('(1) Premium, chat expired, shop pick yo under +digits → the yo line, menu and button', async () => {
    const msg = await bodyFor(() => shopPick('yo'));
    expect(msg.body).toBe(`${textIn('yo')}\n\n${getFlowCopy('yo', 'menu.what_next')}`);
    expect(msg.buttons[0].title).toBe(getFlowCopy('yo', 'nav.view_options'));
    expect(msg.body).not.toContain('Your refund request');
  });

  it('(2) customer-wide ig and no shop pick → English (Owner decision A, 2026-12-14: the customer-wide language no longer switches proactive messages)', async () => {
    expect((await bodyFor(() => customerWide('ig'))).body.startsWith(textIn('en'))).toBe(true);
  });

  it('(3) shop pick pcm wins over customer-wide ig', async () => {
    expect((await bodyFor(() => { shopPick('pcm'); customerWide('ig'); })).body.startsWith(textIn('pcm'))).toBe(true);
  });

  it('(4) an active chat in yo → yo', async () => {
    expect((await bodyFor(() => session('yo'))).body.startsWith(textIn('yo'))).toBe(true);
  });

  it('(5) nothing stored → English', async () => {
    expect((await bodyFor(() => undefined)).body.startsWith(textIn('en'))).toBe(true);
  });

  it('(6) Starter shop, shop pick yo → English', async () => {
    expect((await bodyFor(() => shopPick('yo'), 'free')).body.startsWith(textIn('en'))).toBe(true);
  });

  it('(7) Growth configured [pcm]: shop pick yo → English; shop pick pcm → pcm', async () => {
    expect((await bodyFor(() => shopPick('yo'), 'growth', ['pcm'])).body.startsWith(textIn('en'))).toBe(true);
    expect((await bodyFor(() => shopPick('pcm'), 'growth', ['pcm'])).body.startsWith(textIn('pcm'))).toBe(true);
  });

  it('(8) Growth [pcm]: a shop pick it does not allow gives English, never the customer-wide pcm (Owner decision A, 2026-12-14)', async () => {
    expect((await bodyFor(() => { shopPick('yo'); customerWide('pcm'); }, 'growth', ['pcm'])).body.startsWith(textIn('en'))).toBe(true);
  });

  it('(9) both phone forms hold a shop pick → the +digits row wins', async () => {
    expect((await bodyFor(() => { shopPick('ig', DIGITS); shopPick('yo', PLUS); })).body.startsWith(textIn('yo'))).toBe(true);
  });

  it('(10) the shop-pick read fails → no pick, English (never the customer-wide language; Owner decision A, 2026-12-14)', async () => {
    const msg = await bodyFor(() => {
      shopPick('yo'); customerWide('ig');
      db.errors['customer_profiles:phone, preferred_language'] = { message: 'down' };
    });
    expect(msg.body.startsWith(textIn('en'))).toBe(true);
  });

  it('Q9: a Premium shop\'s ha customer gets the ha body, ha menu line and ha button; fr likewise', async () => {
    for (const lang of ['ha', 'fr']) {
      const msg = await bodyFor(() => shopPick(lang));
      expect(msg.body).toBe(`${textIn(lang)}\n\n${getFlowCopy(lang, 'menu.what_next', { allowUncertified: true })}`);
      expect(msg.buttons[0].title).toBe(getFlowCopy(lang, 'nav.view_options', { allowUncertified: true }));
      expect(msg.body).not.toBe(textIn('en'));
    }
  });

  it('Q9: a Starter shop\'s ha customer gets English', async () => {
    expect((await bodyFor(() => shopPick('ha'), 'free')).body.startsWith(textIn('en'))).toBe(true);
  });

  it('every proactive message now resolves the same way: the waitlist path for a ha or yo shop pick resolves ha or yo (Owner decision A, 2026-12-14)', async () => {
    for (const lang of ['ha', 'yo']) {
      seed();
      shopPick(lang);
      expect((await resolveProactiveLocalization(db as never, DIGITS, BIZ)).language).toBe(lang);
      db.tables.waitlist_entries = [{ id: 'w1', business_id: BIZ, status: 'waiting', customer_phone: DIGITS, customer_name: 'Ada', service_id: null, created_at: '2026-12-01' }];
      st.texts.length = 0;
      await notifyWaitlistOnSlotOpen({ supabase: db as never, businessId: BIZ, businessName: 'Mama Put', date: '2026-12-20' });
      expect(st.texts).toHaveLength(1);
    }
  });

  it('resolveProactiveLocalization: only with allowUncertified does a Premium shop pick of fr resolve to fr', async () => {
    seed();
    shopPick('fr');
    expect((await resolveProactiveLocalization(db as never, DIGITS, BIZ, { allowUncertified: true })).language).toBe('fr');
    expect((await resolveProactiveLocalization(db as never, DIGITS, BIZ)).language).toBe('en');
  });
});

describe('language opt-ins are off by default (F11 parity)', () => {
  it('fillFlowCopy / getFlowCopy: tw and fr only with the option; English otherwise', () => {
    const v = { amount: '₦5,000', shop: 'Mama Put' };
    expect(fillFlowCopy('tw', 'refund.rejected', v, { allowUncertified: true })).toContain('Wɔannye wo sika');
    expect(fillFlowCopy('fr', 'refund.rejected', v, { allowUncertified: true })).toContain("n'a pas été approuvée");
    expect(fillFlowCopy('tw', 'refund.rejected', v)).toBe(fillFlowCopy('en', 'refund.rejected', v));
    expect(fillFlowCopy('fr', 'refund.rejected', v)).toBe(fillFlowCopy('en', 'refund.rejected', v));
    expect(getFlowCopy('tw', 'nav.view_options')).toBe('View Options');
  });

  it('getEffectiveLanguages: free and growth identical with the option for every list, including mixed; business = all 8', () => {
    const lists = [null, [], ['en'], ['pcm'], ['yo', 'ig'], ['ha', 'yo', 'ig'], ['ha', 'tw', 'fr', 'es'], ['pcm', 'yo', 'ig'], ['xx']];
    for (const tier of ['free', 'growth', 'weird', '']) for (const cfg of lists) {
      expect(getEffectiveLanguages(tier, cfg, { allowUncertified: true })).toEqual(getEffectiveLanguages(tier, cfg));
    }
    expect(getEffectiveLanguages('growth', ['fr', 'yo', 'ig'], { allowUncertified: true }).allowedLanguages).toEqual(['en', 'yo', 'ig']);
    const widened = getEffectiveLanguages('business', null, { allowUncertified: true });
    expect(widened.allowedLanguages).toEqual([...SUPPORTED_LANGUAGES]);
    expect(widened.allowedLanguages.filter(l => CERTIFIED_LANGUAGES.includes(l))).toEqual(getEffectiveLanguages('business', null).allowedLanguages);
    expect(CERTIFIED_LANGUAGES).toEqual(['en', 'pcm', 'yo', 'ig', 'ha']);
  });

  it('every language has refund.rejected with exactly {amount} and {shop}; pcm, ha, tw, fr, es are listed for native review', () => {
    expect(PLACEHOLDER_SCHEMA.get('refund.rejected')).toEqual(['amount', 'shop']);
    for (const lang of SUPPORTED_LANGUAGES) {
      const text = _FLOW_COPY_FOR_TESTS[lang]['refund.rejected'];
      expect(text, lang).toBeTruthy();
      expect([...new Set(text.match(/\{[a-zA-Z]+\}/g))].sort(), lang).toEqual(['{amount}', '{shop}']);
      expect(text.normalize('NFC'), lang).toBe(text);
    }
    expect(OWNER_REVIEW_ITEMS.filter(i => i.key === 'refund.rejected').map(i => i.locale).sort()).toEqual(['es', 'fr', 'ha', 'pcm', 'tw']);
  });
});

// ─── Customer notice: email when the window has closed ──────────────

describe('customer email when the window has closed (F12, S11)', () => {
  beforeEach(() => { st.window = 'closed'; });

  it('profile email under +digits: one email in the customer\'s language, escaped, with lang, shop header, English wrapper', async () => {
    seed({ name: 'Mama <b>Put</b>' });
    shopPick('yo');
    storedEmail('Ada@Example.com');
    await reject();
    expect(st.buttons).toEqual([]);
    const [mail] = customerMails();
    expect(customerMails()).toHaveLength(1);
    const sentence = fillFlowCopy('yo', 'refund.rejected', { amount: '₦5,000', shop: 'Mama <b>Put</b>' }, { allowUncertified: true });
    expect(mail).toMatchObject({ to: 'ada@example.com', subject: sentence, noRetry: true, idempotencyKey: `refund-request-rejected-customer/${REQ}` });
    expect(mail.html).toContain('<div lang="yo">');
    expect(mail.html).not.toContain('<b>Put</b>');
    expect(mail.html).toContain('Mama &lt;b&gt;Put&lt;/b&gt;');
    expect(mail.html).toContain('via ');
    expect(st.blockCalls).toEqual([{ send: 'refund_request_rejected', businessId: BIZ, email: 'ada@example.com', phone: DIGITS }]);
    expect(notified()).toEqual({ business_id: BIZ, customer_notified: 'email', why: 'window_closed' });
  });

  it('white-label: no "via waaiio" in the header', async () => {
    seed({ whitelabel: true });
    storedEmail('ada@example.com');
    await reject();
    expect(customerMails()[0].html).not.toMatch(/via <span/);
  });

  it('an email only in an old booking or reservation is found and used', async () => {
    for (const table of ['bookings', 'reservations']) {
      seed();
      st.window = 'closed';
      db.tables[table].push({ business_id: BIZ, guest_phone: PLUS, guest_email: 'old@example.com', created_at: '2026-10-01' });
      st.mails.length = 0; st.audits.length = 0;
      await reject();
      expect(customerMails().map(m => m.to)).toEqual(['old@example.com']);
    }
  });

  const outcome = async (setup: () => void) => {
    seed();
    st.window = 'closed';
    setup();
    await reject();
    return notified();
  };

  it('a deleted customer (tombstone) whose old booking still holds an email: customer_deleted, no email', async () => {
    const d = await outcome(() => {
      db.tables.customer_profiles.push({ business_id: BIZ, phone: tomb(PLUS), email: null, deleted_at: '2026-11-01', updated_at: '2026-11-01' });
      db.tables.bookings.push({ business_id: BIZ, guest_phone: PLUS, guest_email: 'old@example.com', created_at: '2026-10-01' });
    });
    expect(d).toMatchObject({ customer_notified: 'not_told', why: 'customer_deleted' });
    expect(customerMails()).toEqual([]);
  });

  it('a tombstone on +digits plus an active digits row holding an email: found (today\'s behaviour, pinned)', async () => {
    const d = await outcome(() => {
      db.tables.customer_profiles.push({ business_id: BIZ, phone: tomb(PLUS), email: null, deleted_at: '2026-11-01', updated_at: '2026-11-01' });
      storedEmail('alias@example.com', DIGITS);
    });
    expect(d).toMatchObject({ customer_notified: 'email', why: 'window_closed' });
    expect(customerMails().map(m => m.to)).toEqual(['alias@example.com']);
  });

  it('conflicting addresses on the two phone forms: email_conflict', async () => {
    expect(await outcome(() => { storedEmail('a@example.com', PLUS); storedEmail('b@example.com', DIGITS); }))
      .toMatchObject({ customer_notified: 'not_told', why: 'email_conflict' });
    expect(customerMails()).toEqual([]);
  });

  it('a profile read error, a history read error or a thrown lookup: email_lookup_failed, reported', async () => {
    expect(await outcome(() => { db.errors['customer_profiles:phone,email,deleted_at'] = { message: 'x' }; }))
      .toMatchObject({ why: 'email_lookup_failed' });
    expect(await outcome(() => { db.errors.bookings = { message: 'x' }; })).toMatchObject({ why: 'email_lookup_failed' });
    expect(await outcome(() => {
      const from = db.from.bind(db);
      db.from = (t: string) => { if (t === 'bookings') throw new Error('thrown'); return from(t); };
    })).toMatchObject({ why: 'email_lookup_failed' });
    expect(sentryOps()).toContain('refund_request.reject_customer');
    expect(customerMails()).toEqual([]);
  });

  it('no email anywhere, or a phone that is not a valid number: no_email', async () => {
    expect(await outcome(() => undefined)).toMatchObject({ customer_notified: 'not_told', why: 'no_email' });
    seed({ phone: '12345' });
    st.window = 'closed';
    await reject();
    expect(notified()).toMatchObject({ why: 'no_email' });
  });

  it('a blocked email, or a failed block read (helper says true): email_blocked, nothing sent', async () => {
    expect(await outcome(() => { storedEmail('ada@example.com'); st.blocked = true; })).toMatchObject({ why: 'email_blocked' });
    expect(customerMails()).toEqual([]);
  });

  it('a failed email send: email_failed', async () => {
    expect(await outcome(() => { storedEmail('ada@example.com'); st.failMailTo.add('ada@example.com'); })).toMatchObject({ why: 'email_failed' });
  });

  it('window unknown: window_unknown, nothing sent, reported', async () => {
    expect(await outcome(() => { storedEmail('ada@example.com'); st.window = 'unknown'; })).toMatchObject({ customer_notified: 'not_told', why: 'window_unknown' });
    expect(st.buttons).toEqual([]);
    expect(customerMails()).toEqual([]);
  });

  it('no channel: no_channel, no WhatsApp and no email, no window read', async () => {
    expect(await outcome(() => { storedEmail('ada@example.com'); st.resolved = false; })).toMatchObject({ why: 'no_channel' });
    expect(st.windowCalls).toEqual([]);
    expect(customerMails()).toEqual([]);
  });

  it('131047 during the WhatsApp send: the email path (window_closed_on_send), or no_email without an address', async () => {
    expect(await outcome(() => { st.window = 'open'; storedEmail('ada@example.com'); st.sendError = new MetaApiError('closed', 400, 131047); }))
      .toEqual({ business_id: BIZ, customer_notified: 'email', why: 'window_closed_on_send' });
    expect(customerMails()).toHaveLength(1);
    expect(await outcome(() => { st.window = 'open'; st.sendError = new MetaApiError('closed', 400, 131047); })).toMatchObject({ why: 'no_email' });
  });

  it('any other WhatsApp error: send_failed, no email, reported', async () => {
    expect(await outcome(() => { st.window = 'open'; storedEmail('ada@example.com'); st.sendError = new MetaApiError('bad', 400, 100); }))
      .toMatchObject({ customer_notified: 'not_told', why: 'send_failed' });
    expect(customerMails()).toEqual([]);
    expect(sentryOps()).toContain('refund_request.reject_customer');
  });
});

// ─── Checks before any customer send ────────────────────────────────

describe('checks before any customer send (F15, S7b)', () => {
  const outcome = async (setup: () => void, window: 'open' | 'closed' = 'open') => {
    seed();
    st.window = window;
    storedEmail('ada@example.com');
    setup();
    await reject();
    return notified();
  };

  it('shop row unreadable: shop_unreadable', async () => {
    expect(await outcome(() => { db.errors['businesses:name, subscription_tier, is_whitelabel, messaging_suspended'] = { message: 'x' }; }))
      .toMatchObject({ why: 'shop_unreadable' });
  });

  it('the shop\'s emergency stop (true or null): shop_suspended, with the window open or closed, nothing sent', async () => {
    for (const suspended of [true, null]) for (const window of ['open', 'closed'] as const) {
      expect(await outcome(() => { db.tables.businesses[0].messaging_suspended = suspended; }, window)).toMatchObject({ why: 'shop_suspended' });
      expect(st.buttons).toEqual([]);
      expect(customerMails()).toEqual([]);
      st.audits.length = 0; st.mails.length = 0;
    }
  });

  it('an empty phone: bad_phone, reported', async () => {
    expect(await outcome(() => { db.tables.refund_requests[0].customer_phone = '+'; })).toMatchObject({ why: 'bad_phone' });
    expect(sentryOps()).toContain('refund_request.reject_customer');
  });

  it('a suspended customer, or an unreadable status: suspended / suspension_unknown; no channel or window read', async () => {
    expect(await outcome(() => { st.suspension = 'suspended'; st.resolved = false; })).toMatchObject({ why: 'suspended' });
    expect(st.resolverCalls).toEqual([]);
    expect(st.windowCalls).toEqual([]);
    expect(await outcome(() => { st.suspension = 'unknown'; })).toMatchObject({ why: 'suspension_unknown' });
    expect(st.buttons).toEqual([]);
  });

  it('Q11: a customer whose details the shop deleted still gets WhatsApp; with the window closed, no email', async () => {
    const deleted = () => db.tables.customer_profiles.splice(0, 1, { business_id: BIZ, phone: tomb(PLUS), email: null, deleted_at: '2026-11-01', updated_at: '2026-11-01' });
    expect(await outcome(deleted, 'open')).toMatchObject({ customer_notified: 'whatsapp' });
    expect(st.buttons).toHaveLength(1);
    st.buttons.length = 0;
    expect(await outcome(deleted, 'closed')).toMatchObject({ why: 'customer_deleted' });
    expect(customerMails()).toEqual([]);
  });

  it('a notifier that throws: the decision stands, not_told/error, reported', async () => {
    const res = await (async () => { seed(); st.resolverThrows = true; return reject(); })();
    expect(res.status).toBe(200);
    expect(db.tables.refund_requests[0].status).toBe('rejected');
    expect(notified()).toEqual({ business_id: BIZ, customer_notified: 'not_told', why: 'error' });
    expect(sentryOps()).toContain('refund_request.reject_customer');
  });
});

// ─── Audit and custody ──────────────────────────────────────────────

describe('audit row and both custody routes (S1b, S4)', () => {
  it('an audit write error is reported; the response is unchanged', async () => {
    st.auditError = 'insert failed';
    const res = await reject();
    expect(res.status).toBe(200);
    expect(sentryOps()).toContain('refund_request.reject_customer_audit');
  });

  it('merchant-connected (split) and Waaiio-owned shops: identical shop email and customer notice; no money writes', async () => {
    const run = async (payment: Row) => {
      seed();
      Object.assign(db.tables.payments[0], payment);
      await reject();
      return { shop: shopMails()[0].subject, customer: st.buttons[0].body, writes: db.writes.filter(w => w.table !== 'refund_requests') };
    };
    const connected = await run({ gateway: 'paystack', split_code: 'SPL_x', subaccount_code: 'ACCT_x', settlement_route: 'merchant_connected' });
    st.mails.length = 0; st.buttons.length = 0;
    const owned = await run({ gateway: 'stripe', settlement_route: 'waaiio_owned' });
    expect(connected.shop).toBe(owned.shop);
    expect(connected.customer).toBe(owned.customer);
    expect(connected.writes).toEqual([]);
    expect(owned.writes).toEqual([]);
  });
});

// ─── Email lookup statuses (unit) ───────────────────────────────────

describe('lookupStoreCustomerEmail statuses; resolveStoreCustomerEmail unchanged', () => {
  const both = async () => [await lookupStoreCustomerEmail(db as never, BIZ, PLUS), await resolveStoreCustomerEmail(db as never, BIZ, PLUS)];

  it('found / deleted / conflict / none / error map to email or null exactly as before', async () => {
    seed(); storedEmail('a@example.com');
    expect(await both()).toEqual([{ status: 'found', email: 'a@example.com' }, 'a@example.com']);
    seed(); db.tables.customer_profiles.push({ business_id: BIZ, phone: PLUS, email: null, deleted_at: '2026-11-01', updated_at: '2026-11-01' });
    expect(await both()).toEqual([{ status: 'deleted' }, null]);
    seed(); storedEmail('a@example.com', PLUS); storedEmail('b@example.com', DIGITS);
    expect(await both()).toEqual([{ status: 'conflict' }, null]);
    seed();
    expect(await both()).toEqual([{ status: 'none' }, null]);
    seed(); db.errors['customer_profiles:phone,email,deleted_at'] = { message: 'x' };
    expect(await both()).toEqual([{ status: 'error' }, null]);
    seed(); db.errors.reservations = { message: 'x' };
    expect(await both()).toEqual([{ status: 'error' }, null]);
    expect(await lookupStoreCustomerEmail(db as never, BIZ, 'not-a-phone')).toEqual({ status: 'none' });
    expect(await lookupStoreCustomerEmail(db as never, '', PLUS)).toEqual({ status: 'none' });
    expect(await resolveStoreCustomerEmail(db as never, BIZ, 'not-a-phone')).toBeNull();
  });
});
