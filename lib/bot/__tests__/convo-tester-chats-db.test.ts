/**
 * #1665 slice 4: the conversation tester's twenty chats (scripts/bot-convo-tester/chats.ts) run,
 * in their fixed order, against the real app in process on a disposable PostgreSQL with the QA-shop
 * seed (#1666). Every customer message is a signed POST to the real Meta webhook route; every reply
 * is read back through the real capture store and read-back route (slices 1–3); every payment goes
 * through the real payment webhook route with the provider's signed event.
 *
 * What is not real: the providers' HTTP APIs (a test-mode stand-in below), Supabase Auth and Storage
 * (stand-ins), and the clock. Nothing leaves the process except read receipts, which are asserted.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createPgSupabase } from '@/lib/__tests__/helpers/pg-supabase';
import { STAGING_SHARED_WHATSAPP_CHANNEL } from '@/lib/channels/staging-whatsapp-routing';
import { STAGING_SUPABASE_REF } from '@/lib/supabase/project-refs';
import { applySeed, type EnsureOwner } from '@/scripts/qa-shops/seed';
import { QA_SHOPS } from '@/scripts/qa-shops/shops';
import { createHttpDeps, type FetchLike } from '@/scripts/bot-convo-tester/transport';
import { CANARY, CANARY_BUTTON, CHATS } from '@/scripts/bot-convo-tester/chats';
import { runChats } from '@/scripts/bot-convo-tester/runner';
import type { CapturedReply, ChatResult } from '@/scripts/bot-convo-tester/types';

Object.assign(globalThis, { AsyncLocalStorage });

const URL_ = process.env.TEST_DATABASE_URL;
if (!URL_) throw new Error('TEST_DATABASE_URL is required for the conversation tester harness');

const m = vi.hoisted(() => ({ service: null as unknown }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), addBreadcrumb: vi.fn(), setTag: vi.fn(), withScope: vi.fn() }));

const pool = new pg.Pool({ connectionString: URL_, max: 20 });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
/**
 * The database stand-in has no Supabase Auth. createUser does what GoTrue does on this schema: one
 * auth.users row (phone stored without "+", confirmed), after which the app's own trigger
 * (handle_new_user) makes the profile. A phone or email already registered answers an error, as GoTrue does.
 */
async function createUser(attrs: { phone?: string; email?: string; phone_confirm?: boolean }) {
  const phone = attrs.phone ? attrs.phone.replace(/^\+/, '') : null;
  const taken = await q('SELECT 1 FROM auth.users WHERE (phone IS NOT NULL AND phone = $1) OR (email IS NOT NULL AND email = $2)', [phone, attrs.email ?? null]);
  if (taken.length) return { data: { user: null }, error: { message: 'A user with this phone number has already been registered', status: 422 } };
  const id = randomUUID();
  await q('INSERT INTO auth.users (id, email, phone, phone_confirmed_at) VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END)', [id, attrs.email ?? null, phone, !!attrs.phone_confirm]);
  return { data: { user: { id, phone, email: attrs.email ?? null } }, error: null };
}
/** Storage stand-in: uploads succeed and signed links point at a harness host (the receipt PDF's link is captured, never fetched). */
const storage = {
  from: (bucket: string) => ({
    upload: async (path: string) => ({ data: { path }, error: null }),
    createSignedUrl: async (path: string) => ({ data: { signedUrl: `https://storage.harness.test/${bucket}/${path}` }, error: null }),
    getPublicUrl: (path: string) => ({ data: { publicUrl: `https://storage.harness.test/${bucket}/${path}` } }),
  }),
};
const pgClient = createPgSupabase(pool);
const pgRpc = pgClient.rpc;
/** The bot chains `.single()` / `.maybeSingle()` on rpc calls (PostgREST builder); the shared stand-in returns a plain promise. */
const rpc = (name: string, args?: Record<string, unknown>) => {
  const p = pgRpc(name, args);
  const one = () => p.then(r => ({ ...r, data: Array.isArray(r.data) ? r.data[0] ?? null : r.data }));
  return Object.assign(p, { single: one, maybeSingle: one });
};
m.service = Object.assign(pgClient, { rpc, auth: { admin: { createUser } }, storage });

// Provider keys are read when their modules load, so they are set before any app import runs.
vi.hoisted(() => {
  process.env.PAYSTACK_SECRET_KEY = ['sk', 'test', 'harness'].join('_');
  process.env.STRIPE_SECRET_KEY = ['sk', 'test', 'harness'].join('_');
  process.env.STRIPE_WEBHOOK_SECRET = ['whsec', 'harness'].join('_');
});

/**
 * No network: Meta is only reached by read receipts for the harness's own synthetic message ids
 * (asserted below). The payment providers answer as their test modes do, from this stand-in, which
 * remembers each transaction it opened so the harness's pay step can complete it.
 */
const outbound: string[] = [];
const stripeSessions = new Map<string, Record<string, unknown>>();
let stripeCustomers = 0;
const paystackTx = new Map<string, { amount: number; currency: string; email: string; status: 'pending' | 'success' | 'failed' }>();
vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: { body?: string }) => {
  const url = String(input);
  if (url === 'https://api.paystack.co/transaction/initialize') {
    const b = JSON.parse(init?.body ?? '{}');
    paystackTx.set(b.reference, { amount: b.amount, currency: b.currency, email: b.email, status: 'pending' });
    return Response.json({ status: true, message: 'Authorization URL created', data: { authorization_url: `https://checkout.paystack.com/harness-${b.reference}`, access_code: `ac_${b.reference}`, reference: b.reference } });
  }
  const verify = /^https:\/\/api\.paystack\.co\/transaction\/verify\/(.+)$/.exec(url);
  if (verify) {
    const ref = decodeURIComponent(verify[1]), tx = paystackTx.get(ref);
    return Response.json(tx ? { status: true, data: { reference: ref, amount: tx.amount, currency: tx.currency, status: tx.status } } : { status: false, message: 'Transaction reference not found' });
  }
  if (url === 'https://api.stripe.com/v1/checkout/sessions') {
    const f = new URLSearchParams(init?.body ?? '');
    const metadata: Record<string, string> = {};
    let amount = 0, currency = '';
    for (const [k, v] of f) {
      const md = /^metadata\[(.+)\]$/.exec(k);
      if (md) metadata[md[1]] = v;
      const li = /^line_items\[(\d+)\]\[price_data\]\[unit_amount\]$/.exec(k);
      if (li) amount += Number(v) * Number(f.get(`line_items[${li[1]}][quantity]`) ?? '1');
      if (/^line_items\[\d+\]\[price_data\]\[currency\]$/.test(k)) currency = v;
    }
    const n = stripeSessions.size + 1, id = `cs_test_harness_${n}`;
    const session = { id, object: 'checkout.session', customer: f.get('customer') ?? `cus_test_harness_session_${n}`, url: `https://checkout.stripe.com/c/pay/${id}`, payment_intent: `pi_test_harness_${n}`,
      amount_total: amount, currency, metadata, payment_status: 'unpaid', status: 'open', livemode: false, mode: 'payment' };
    stripeSessions.set(id, session);
    return Response.json(session);
  }
  const stripeGet = /^https:\/\/api\.stripe\.com\/v1\/checkout\/sessions\/([^/?]+)/.exec(url);
  if (stripeGet && stripeSessions.has(stripeGet[1])) {
    const session = stripeSessions.get(stripeGet[1])!;
    // The hosted checkout's "save card" box is left unticked, as the staging tester leaves it.
    if (url.includes('expand[]=payment_intent.payment_method') || url.includes('expand%5B%5D=payment_intent.payment_method')) {
      return Response.json({ ...session, payment_intent: { id: session.payment_intent, payment_method: { id: 'pm_test_harness_card', allow_redisplay: 'unspecified',
        card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2034, fingerprint: 'harness' } } } });
    }
    return Response.json(session);
  }
  if (url === 'https://api.stripe.com/v1/customers') return Response.json({ id: `cus_test_harness_${++stripeCustomers}`, object: 'customer', livemode: false });
  const intent = /^https:\/\/api\.stripe\.com\/v1\/payment_intents\/(pi_test_harness_(\d+))/.exec(url);
  const session = intent && stripeSessions.get(`cs_test_harness_${intent[2]}`);
  if (intent && session) {
    const amount = session.amount_total as number, currency = session.currency as string;
    return Response.json({ id: intent[1], object: 'payment_intent', livemode: false, amount, currency, status: session.payment_status === 'paid' ? 'succeeded' : 'requires_payment_method',
      payment_method: 'pm_test_harness_card', latest_charge: { id: `ch_test_harness_${intent[2]}`, amount, currency, paid: session.payment_status === 'paid',
        payment_method_details: { type: 'card', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2034, funding: 'credit' } },
        balance_transaction: { amount, currency, fee: 0, exchange_rate: null } } });
  }
  outbound.push(`${url} ${String(init?.body ?? '').slice(0, 160)}`);
  return new Response(JSON.stringify({ error: 'no network in the harness' }), { status: 503 });
}));

const SECRET = 'harness-app-secret';
const TOKEN_T = 'harness-convo-tester-read-token';
const TOKEN_L = 'harness-live-robot-read-token';
const PNID = '100000000001';

let webhook: (r: NextRequest) => Promise<Response>;
let reader: (r: NextRequest) => Promise<Response>;
const inProcess: FetchLike = async (url, init) => {
  const req = new NextRequest(url, { method: 'POST', headers: init.headers, body: init.body });
  const res = url.endsWith('/api/webhook/meta-cloud') ? await webhook(req) : await reader(req);
  return { ok: res.ok, status: res.status, json: () => res.json() };
};

beforeAll(async () => {
  vi.stubEnv('META_APP_SECRET', SECRET);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', `https://${STAGING_SUPABASE_REF}.supabase.co`);
  vi.stubEnv('WHATSAPP_CAPTURE_STAGING', 'on');
  vi.stubEnv('BOT_CAPTURE_READ_TOKEN_CONVO_TESTER', TOKEN_T);
  vi.stubEnv('BOT_CAPTURE_READ_TOKEN_LIVE_ROBOT', TOKEN_L);
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://staging.waaiio.com');
  const added = new Set(readdirSync('supabase/catalog-deltas').flatMap(f => JSON.parse(readFileSync(`supabase/catalog-deltas/${f}`, 'utf8')).changes)
    .filter((c: { identity: string; operation: string }) => c.operation === 'add' && c.identity.startsWith('table:public.')).map((c: { identity: string }) => c.identity.slice(13)));
  for (const { relname } of await q(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`)) {
    if (!added.has(relname)) await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON public."${relname}" TO service_role`);
  }
  await q(`INSERT INTO whatsapp_channels (id, country_code, phone_number, phone_number_id, waba_id, channel_type, business_id, is_active, connection_status, provider, meta_access_token)
           VALUES ($1, 'US', $2, $3, 'waba', 'shared', NULL, true, 'active', 'meta_cloud', 'key')`,
    [STAGING_SHARED_WHATSAPP_CHANNEL.id, STAGING_SHARED_WHATSAPP_CHANNEL.phoneDigits, PNID]);
  // Fee policy on, as on hosted environments; synthetic rates only.
  const [{ config_snapshot: previous }] = await q('SELECT config_snapshot FROM platform_config_versions ORDER BY effective_from DESC LIMIT 1');
  await q('INSERT INTO platform_config_versions (config_snapshot, effective_from) VALUES ($1, clock_timestamp())', [JSON.stringify({ ...previous, fee_policy_enabled: true,
    pricing_tiers: { free: { feePercentage: 3, feeFlat: 0 }, growth: { feePercentage: 0, feeFlat: 0 }, business: { feePercentage: 0, feeFlat: 0 } } })]);
  // Direct bank transfer (F11) needs an admin-set minimum per country; synthetic value below QA Kitchen's prices.
  await q(`INSERT INTO platform_settings (key, value) VALUES ('minimum_bank_transfer', '{"NG": 100}')
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  const ensureOwner: EnsureOwner = async (_k, { email }) => {
    const id = randomUUID();
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email]);
    return id;
  };
  const creds = Object.fromEntries(Object.keys(QA_SHOPS).map(k => [k, { email: `qa-${k}@example.test`, password: 'synthetic-password-1' }])) as Parameters<typeof applySeed>[2];
  await applySeed(m.service as never, ensureOwner, creds);
  webhook = (await import('@/app/api/webhook/meta-cloud/route')).POST as never;
  reader = (await import('@/app/api/internal/bot-captures/route')).POST as never;
  paystackWebhook = (await import('@/app/api/payments/webhook/route')).POST as never;
  stripeWebhook = (await import('@/app/api/payments/stripe-webhook/route')).POST as never;
}, 120_000);
afterAll(async () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); await pool.end(); });

/**
 * The harness's F10 pay step: the provider's own signed webhook for the link the bot sent, posted to
 * the real payment route, as the provider sends it after a test-card payment.
 */
let paystackWebhook: (r: NextRequest) => Promise<Response>;
let stripeWebhook: (r: NextRequest) => Promise<Response>;
async function pay(_phone: string, card: 'success' | 'decline' | 'expire', previous: CapturedReply[]) {
  const text = previous.map(r => r.text ?? '').join('\n');
  // The newest link of either provider wins: a chat's earlier links stay in `previous` (every reply so far).
  const link = [...text.matchAll(/https:\/\/checkout\.stripe\.com\/c\/pay\/(cs_test_harness_\d+)|https:\/\/checkout\.paystack\.com\/harness-([A-Za-z0-9-]+)/g)].at(-1);
  if (link?.[1]) {
    const id = link[1], session = stripeSessions.get(id);
    if (!session) throw new Error('unknown payment link');
    if (card === 'decline') return; // a declined card never completes the session: Stripe sends no event
    // Expiry: Stripe closes the unpaid session and sends checkout.session.expired.
    if (card === 'expire') Object.assign(session, { status: 'expired' });
    else Object.assign(session, { payment_status: 'paid', status: 'complete' });
    const type = card === 'expire' ? 'checkout.session.expired' : 'checkout.session.completed';
    const body = JSON.stringify({ id: `evt_harness_${type}_${id}`, type, livemode: false, data: { object: session } });
    const t = Math.floor(Date.now() / 1000);
    const sig = `t=${t},v1=${createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET!).update(`${t}.${body}`).digest('hex')}`;
    const res = await stripeWebhook(new NextRequest('https://staging.waaiio.com/api/payments/stripe-webhook', { method: 'POST', body,
      headers: { 'content-type': 'application/json', 'stripe-signature': sig } }));
    if (!res.ok) throw new Error(`payment webhook answered ${res.status}`);
    return;
  }
  if (!link?.[2]) throw new Error('no payment link in the replies so far');
  if (card === 'expire') throw new Error('the harness expires Stripe links only');
  const ref = link[2], tx = paystackTx.get(ref);
  if (!tx) throw new Error('unknown payment link');
  if (card === 'decline') { tx.status = 'failed'; return; }
  tx.status = 'success';
  const body = JSON.stringify({ event: 'charge.success', data: { id: Date.now(), reference: ref, amount: tx.amount, currency: tx.currency, status: 'success',
    channel: 'card', paid_at: new Date().toISOString(), customer: { email: tx.email }, authorization: { reusable: false, channel: 'card' }, metadata: {} } });
  const res = await paystackWebhook(new NextRequest('https://staging.waaiio.com/api/payments/webhook', { method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-paystack-signature': createHmac('sha512', process.env.PAYSTACK_SECRET_KEY!).update(body).digest('hex') } }));
  if (!res.ok) throw new Error(`payment webhook answered ${res.status}`);
}

let clock = 0;
const deps = () => ({ pay, ...createHttpDeps({ fetch: inProcess, origin: 'https://staging.waaiio.com', signingKey: SECRET, readToken: TOKEN_T, phoneNumberId: PNID,
  runId: 'harness-1', now: () => (clock += 1000), sleep: async () => undefined }) });

const dump = (r: ChatResult) => r.transcript.map(t => `> ${JSON.stringify(t.sent)}\n${t.replies.map(x =>
  `  [${x.type}] ${x.text?.slice(0, 200).replace(/\n/g, ' / ') ?? ''} ${JSON.stringify(x.buttons?.map(b => b.id) ?? x.rows?.map(row => row.id) ?? [])}`).join('\n')}`).join('\n');

/**
 * Chats that fail on a bot defect found by this slice, pinned to the exact step and reason so the
 * run stays honest: the test goes red if the defect changes or is fixed (then move the chat back).
 */
const KNOWN_BOT_DEFECTS: Record<string, { step: number; reason: string }> = {
  // Table reservation: a second "back" goes forward to the guests step instead of back to dates.
  c09: { step: 8, reason: 'missing an id starting date_' },
};

describe('conversation tester chats, in process (#1665 slice 4)', () => {
  let results: ChatResult[];
  beforeAll(async () => {
    results = await runChats([...CHATS], deps(), { settleMs: 1000, pollMs: 1, turnTimeoutMs: 5000, inProcess: true });
  }, 600_000);

  it('runs all twenty chats in their fixed order (F15)', () => {
    expect(results.map(r => r.id)).toEqual(CHATS.map(c => c.id));
  });

  for (const chat of CHATS) {
    const known = KNOWN_BOT_DEFECTS[chat.id];
    it(known ? `${chat.id}: still fails at its known bot defect (step ${known.step})` : `${chat.id}: ${chat.title}`, () => {
      const r = results.find(x => x.id === chat.id)!;
      if (known) expect({ result: r.result, step: r.step, reason: r.reason }, dump(r)).toEqual({ result: 'failed', ...known });
      else expect({ result: r.result, step: r.step, reason: r.reason }, dump(r)).toEqual({ result: 'passed', step: undefined, reason: undefined });
    });
  }

  it('a number new to the platform gets the first-time welcome with the updates opt-in (F13)', () => {
    const c01 = results.find(r => r.id === 'c01')!;
    const welcome = c01.transcript.find(t => t.sent.kind === 'text' && t.sent.text === 'QA-BOUTIQUE')!.replies;
    expect(welcome.some(r => r.type === 'list' && r.rows?.some(row => row.id === `updates_yes:welcome:${QA_SHOPS.boutique.id}`))).toBe(true);
    expect(c01.transcript.some(t => t.sent.kind === 'button' && t.sent.id === 'browse_menu')).toBe(false);
  });

  it('c12: after the declined checkout expires, retry_payment sends a new checkout session (in-process only)', () => {
    const c12 = results.find(r => r.id === 'c12')!;
    const links = c12.transcript.flatMap(t => t.replies).flatMap(r => [...(r.text ?? '').matchAll(/checkout\.stripe\.com\/c\/pay\/(cs_test_harness_\d+)/g)].map(m => m[1]));
    expect(new Set(links).size, dump(c12)).toBe(2);
    expect(stripeSessions.get(links[0])?.status).toBe('expired');
  });

  it('B4 canary: c00 fails at step 1 against the real bot, naming the button it expected (never a runner error)', async () => {
    const [c00] = await runChats([CANARY], deps(), { settleMs: 1000, pollMs: 1, turnTimeoutMs: 5000, inProcess: true });
    expect({ result: c00.result, step: c00.step, reason: c00.reason }, dump(c00)).toEqual({ result: 'failed', step: 1, reason: `missing button id ${CANARY_BUTTON}` });
  });

  it('nothing leaves the process except read receipts for the tester\'s own message ids', () => {
    expect(outbound.length).toBeGreaterThan(0);
    for (const o of outbound) {
      expect(o).toMatch(new RegExp(`^https://graph\\.facebook\\.com/v[\\d.]+/${PNID}/messages \\{"messaging_product":"whatsapp","status":"read","message_id":"wamid\\.convo-tester\\.harness-1\\.`));
    }
  });
});
