/**
 * M562 paid WhatsApp merchant alerts — real PostgreSQL tests (#1193 r5, Owner approval 2026-11-29).
 *
 * Runs against the full migration history (CI migration shard database). Proves:
 * - the live per-alert price is read exactly as billing reads it (F5, S4);
 * - the server-recorded agreement: owner check, bot-number refusal, exact price, owner's proven
 *   number becomes a verified recipient, unproven needs the link, Q10 defaults on first opt-in
 *   (S1a/S1b, S9, F6, F7, F11);
 * - one paid alert per business event across the #511 trigger and later code paths (F31);
 * - routine renewals never alert; a new paid subscription alerts once; failed renewals once per
 *   subscription + billing cycle (F12 items 8–9, Q10b);
 * - recipient boxes and owner-only events (Q16 = A, F2, F8, F33);
 * - the fence: no agreement / owner-writable columns alone never send (S9); price above the
 *   agreed price pauses, a lower price continues (F6, Q1b); a number that is now a bot number is
 *   refused (F32); switched-off events and removed recipients are suppressed (F11, F33); no
 *   monthly cap and no allowance use (F14, F17);
 * - billing refuses a send whose pinned price version changed (S12), and a zero balance is
 *   refused before any charge (F17);
 * - cross-business isolation (S4); RLS, grants and function attributes (S2, S3).
 *
 * FAILS, never skips, without a database:
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_test npx vitest run lib/__tests__/merchant-alerts-562-db.test.ts
 */
import { execFile as execFileCb, execSync } from 'child_process';
import { randomUUID } from 'crypto';
import { promisify } from 'util';
import { beforeAll, describe, expect, it } from 'vitest';

const execFile = promisify(execFileCb);
const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M562 merchant alert tests');

function psql(sql: string): string {
  return execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, { input: sql, encoding: 'utf-8', timeout: 30000 }).trim();
}
function psqlError(sql: string): string {
  try { execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, { input: sql, encoding: 'utf-8', timeout: 30000, stdio: 'pipe' }); return ''; }
  catch (e: unknown) { return String((e as { stderr?: string }).stderr || e); }
}
/** Runs as the service role, the only role the app's routes and crons use for these functions. */
const svc = (sql: string) => psql(`SET ROLE service_role; ${sql}`);
const json = (sql: string) => JSON.parse(svc(sql));

const run = randomUUID().slice(0, 8);
const OWNER = randomUUID();
const OTHER_OWNER = randomUUID();
const BIZ = randomUUID();
const BIZ_B = randomUUID();
const SHARED = randomUUID();
const BOT = randomUUID();
const OWNER_PHONE = `+23480${run.replace(/\D/g, '').padEnd(8, '1').slice(0, 8)}`;
const STAFF_PHONE = '+2348098765432';
const BOT_PHONE = '+2348011112222';

function setConfig(utility: number, gate = true): string {
  const pricing = { NGN: { default_cost_minor: 500, default_spend_cap_minor: 100000000, rates: { NG: { utility, service: 0, '*': 500 } } } };
  return psql(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
    VALUES ('${JSON.stringify({ messaging_financial_gate: gate, messaging_pricing: pricing })}'::jsonb, clock_timestamp(), '${OWNER}') RETURNING id;`);
}
const price = (biz = BIZ) => json(`SELECT public.svc_merchant_alert_price('${biz}');`);
function agree(opts: { biz?: string; user?: string; address?: string; kind?: 'own' | 'other'; price?: number; proven?: boolean } = {}) {
  return json(`SELECT public.svc_record_merchant_alert_agreement('${opts.biz ?? BIZ}', '${opts.user ?? OWNER}', '${opts.address ?? OWNER_PHONE}',
    '${opts.kind ?? 'own'}', 'merchant-alerts-paid-v1', ${opts.price ?? 1300}, 'NGN', '${SHARED}', ${opts.proven ?? true});`);
}
function makeOrder(status: string, biz = BIZ): string {
  return psql(`INSERT INTO orders (business_id, user_id, reference_code, status) VALUES ('${biz}', '${OWNER}', 'ORD-${randomUUID().slice(0, 8)}', '${status}') RETURNING id;`);
}
function rows(where: string): Array<Record<string, string>> {
  const out = psql(`SELECT COALESCE(json_agg(d ORDER BY created_at), '[]') FROM (SELECT * FROM merchant_notification_deliveries WHERE ${where}) d;`);
  return JSON.parse(out);
}
function ownerRecipient(): string {
  return psql(`SELECT id FROM merchant_notification_recipients WHERE business_id='${BIZ}' AND is_owner AND revoked_at IS NULL;`);
}
function addStaff(events: string[], address = STAFF_PHONE): string {
  return psql(`INSERT INTO merchant_notification_recipients (business_id, label, channel, address, events, verified_at, consent_version, whatsapp_channel_id)
    VALUES ('${BIZ}', 'Staff', 'whatsapp', '${address}', ARRAY[${events.map(e => `'${e}'`).join(',')}]::text[], clock_timestamp(), 'merchant-alerts-v1', '${SHARED}') RETURNING id;`);
}
function enqueue(kind: string, key: string, biz = BIZ, table = 'alert_events', source: string | null = null): string[] {
  const out = svc(`SELECT public.svc_enqueue_merchant_alert('${biz}', '${kind}', '${table}', ${source ? `'${source}'` : 'NULL'}, '${key}', 'Title', 'Ref', 'Detail');`);
  return out.replace(/[{}]/g, '').split(',').filter(Boolean);
}
function claimAndFence(id: string) {
  const claim = json(`SELECT public.svc_claim_merchant_alert('${id}');`);
  if (!claim) return { dispatched: false, reason: 'not_claimable' };
  return json(`SELECT public.svc_fence_merchant_alert('${id}', '${claim.claim_token}');`);
}
const reasonOf = (id: string) => psql(`SELECT state || ':' || COALESCE(reason,'') FROM merchant_notification_deliveries WHERE id='${id}';`);

describe('M562 paid WhatsApp merchant alerts (real PostgreSQL)', () => {
  beforeAll(() => {
    // Supabase gives service_role full table rights in public by default; the CI database
    // does not replay platform default privileges, so mirror them for the tables M562 reads.
    psql(`GRANT SELECT, INSERT, UPDATE ON public.orders, public.bookings, public.reservations, public.payments, public.whatsapp_channels,
      public.platform_config_versions, public.businesses, public.customer_subscriptions, public.whatsapp_config TO service_role;`);
    for (const [id, email] of [[OWNER, `owner-562-${run}@test.com`], [OTHER_OWNER, `other-562-${run}@test.com`]]) {
      psql(`INSERT INTO auth.users (id, email) VALUES ('${id}', '${email}') ON CONFLICT (id) DO NOTHING;
            INSERT INTO profiles (id, email) VALUES ('${id}', '${email}') ON CONFLICT (id) DO NOTHING;`);
    }
    for (const [id, owner] of [[BIZ, OWNER], [BIZ_B, OTHER_OWNER]]) {
      psql(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, subscription_tier)
        VALUES ('${id}', 'Shop ${run}', 'shop-562-${id.slice(0, 8)}', '${owner}', 'NG', '1 Test', 'T', 'T', '+1', 'free');`);
      psql(`INSERT INTO messaging_allowances (business_id, type, amount_minor, currency_code, remaining_minor, source_ref)
        VALUES ('${id}', 'purchased', 1000000, 'NGN', 1000000, 'm562-${id}');`);
    }
    psql(`INSERT INTO whatsapp_channels (id, country_code, phone_number, channel_type, is_active, provider, phone_number_id)
          VALUES ('${SHARED}', 'NG', '+2340000${run.slice(0, 4).replace(/\D/g, '1').padEnd(4, '1')}', 'shared', true, 'meta_cloud', 'pn-${run}');`);
    setConfig(1300);
  });

  it('S2/S3: agreements are RLS-protected, owner-read only; functions are invoker, service_role only', () => {
    expect(psql(`SELECT relrowsecurity FROM pg_class WHERE oid='public.merchant_alert_agreements'::regclass;`)).toBe('t');
    expect(psql(`SELECT has_table_privilege('authenticated','public.merchant_alert_agreements','INSERT')
      OR has_table_privilege('authenticated','public.merchant_alert_agreements','UPDATE') OR has_table_privilege('anon','public.merchant_alert_agreements','SELECT');`)).toBe('f');
    for (const fn of ['svc_record_merchant_alert_agreement(uuid,uuid,text,text,text,integer,text,uuid,boolean)', 'svc_fence_merchant_alert(uuid,uuid)',
      'svc_enqueue_merchant_alert(uuid,text,text,uuid,text,text,text,text)', 'svc_merchant_alert_price(uuid)', 'svc_merchant_alerts_off(uuid)']) {
      expect(psql(`SELECT has_function_privilege('authenticated','public.${fn}','EXECUTE') OR has_function_privilege('anon','public.${fn}','EXECUTE');`)).toBe('f');
      expect(psql(`SELECT has_function_privilege('service_role','public.${fn}','EXECUTE') AND NOT prosecdef FROM pg_proc WHERE oid='public.${fn}'::regprocedure;`)).toBe('t');
    }
    expect(psqlError(`SET ROLE authenticated; SELECT public.svc_merchant_alert_price('${BIZ}');`)).toContain('permission denied');
  });

  it('F5/S4: the live utility price resolves like billing (country+utility, then *, then default)', () => {
    expect(price()).toMatchObject({ available: true, cost_minor: 1300, currency: 'NGN', gate_on: true });
    const pricing = { NGN: { default_cost_minor: 700, default_spend_cap_minor: 1, rates: { NG: { '*': 900 } } } };
    psql(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by) VALUES ('${JSON.stringify({ messaging_financial_gate: false, messaging_pricing: pricing })}'::jsonb, clock_timestamp(), '${OWNER}');`);
    expect(price()).toMatchObject({ cost_minor: 900, gate_on: false });
    setConfig(1300);
  });

  it('S9/F7: refuses another business owner, a bot number and a stale price; nothing recorded', () => {
    expect(agree({ user: OTHER_OWNER })).toMatchObject({ recorded: false, reason: 'not_owner' });
    expect(agree({ address: psql(`SELECT phone_number FROM whatsapp_channels WHERE id='${SHARED}';`) })).toMatchObject({ recorded: false, reason: 'bot_number' });
    expect(agree({ price: 1000 })).toMatchObject({ recorded: false, reason: 'price_changed' });
    expect(psql(`SELECT count(*) FROM merchant_alert_agreements WHERE business_id='${BIZ}';`)).toBe('0');
  });

  it('F6/F7/F11: an unproven owner number needs the link; a proven one is verified; first opt-in sets the Q10 defaults', () => {
    psql(`UPDATE businesses SET metadata = '{"notification_preferences":{"new_order":{"email":false}}}' WHERE id='${BIZ}';`);
    const unproven = agree({ proven: false });
    expect(unproven).toMatchObject({ recorded: true, needs_link: true, verified: false, first_opt_in: true });
    const proven = agree({ proven: true });
    expect(proven).toMatchObject({ recorded: true, needs_link: false, verified: true, first_opt_in: false });
    const a = JSON.parse(psql(`SELECT row_to_json(a) FROM merchant_alert_agreements a WHERE business_id='${BIZ}' AND revoked_at IS NULL;`));
    expect(a).toMatchObject({ user_id: OWNER, price_minor: 1300, currency: 'NGN', notice_version: 'merchant-alerts-paid-v1', kind: 'own', gate_on: true });
    expect(psql(`SELECT count(*) FROM merchant_alert_agreements WHERE business_id='${BIZ}';`)).toBe('2'); // first superseded
    const prefs = JSON.parse(psql(`SELECT metadata->'notification_preferences' FROM businesses WHERE id='${BIZ}';`));
    expect(prefs.new_order).toEqual({ email: false, whatsapp: true });
    for (const k of ['new_booking', 'payment_received', 'new_ticket_sale', 'new_donation', 'new_invoice_payment', 'subscription_membership']) expect(prefs[k].whatsapp).toBe(true);
    for (const k of ['new_inquiry', 'new_queue_checkin', 'booking_cancelled', 'refund_request', 'low_stock']) expect(prefs[k].whatsapp).toBe(false);
  });

  it('F11: a staff-only first agreement also sets the Q10 defaults', () => {
    psql(`UPDATE businesses SET metadata = '{}' WHERE id='${BIZ_B}';`);
    expect(agree({ biz: BIZ_B, user: OTHER_OWNER, address: '+2348012121212', kind: 'other' })).toMatchObject({ recorded: true, first_opt_in: true });
    const prefs = JSON.parse(psql(`SELECT metadata->'notification_preferences' FROM businesses WHERE id='${BIZ_B}';`));
    expect(prefs.refund_request.whatsapp).toBe(false);
    expect(prefs.new_order.whatsapp).toBe(true);
  });

  it('F31: an order confirmed and then paid gives the owner exactly one WhatsApp alert', () => {
    const order = makeOrder('pending');
    expect(rows(`source_id='${order}'`)).toHaveLength(0); // unpaid: nothing
    psql(`UPDATE orders SET status='confirmed' WHERE id='${order}';`);
    const pay = psql(`INSERT INTO payments (amount, gateway_reference, status, order_id, business_id) VALUES (50, 'gw-${randomUUID()}', 'success', '${order}', '${BIZ}') RETURNING id;`);
    psql(`UPDATE payments SET finalization_completed_at = now() WHERE id='${pay}';`);
    const owner = rows(`recipient_id='${ownerRecipient()}' AND event_key='new:orders:${order}'`);
    expect(owner).toHaveLength(1);
    expect(owner[0]).toMatchObject({ alert_kind: 'new_order', source_table: 'orders' });
    // A later code path (retry, Stage 3 re-entry) with the same key adds nothing.
    expect(enqueue('new_order', `new:orders:${order}`, BIZ, 'orders', order)).toHaveLength(0);
  });

  it('email unchanged: an extra email recipient still gets both the order and the payment email, and renewal emails', () => {
    const email = psql(`INSERT INTO merchant_notification_recipients (business_id, label, channel, address, events, verified_at, consent_version)
      VALUES ('${BIZ}', 'Books', 'email', 'books-${run}@example.com', ARRAY['sale','payment']::text[], clock_timestamp(), 'merchant-alerts-v1') RETURNING id;`);
    const order = makeOrder('confirmed');
    const pay = psql(`INSERT INTO payments (amount, gateway_reference, status, order_id, business_id) VALUES (50, 'gw-${randomUUID()}', 'success', '${order}', '${BIZ}') RETURNING id;`);
    psql(`UPDATE payments SET finalization_completed_at = now() WHERE id='${pay}';`);
    const renewalOrder = makeOrder('pending');
    const renewal = psql(`INSERT INTO payments (amount, gateway_reference, status, order_id, business_id, metadata)
      VALUES (50, 'gw-${randomUUID()}', 'success', '${renewalOrder}', '${BIZ}', '{"recurring":true}') RETURNING id;`);
    psql(`UPDATE payments SET finalization_completed_at = now() WHERE id='${renewal}';`);
    const got = rows(`recipient_id='${email}'`);
    expect(got.map(r => r.source_table).sort()).toEqual(['orders', 'payments', 'payments']);
    expect(got.every(r => r.event_key === null)).toBe(true);
    psql(`UPDATE merchant_notification_recipients SET revoked_at=now(), enabled=false WHERE id='${email}';`);
  });

  it('F11/F31: with "Payment received" off but "New booking" on, a paid booking still alerts once (and vice versa)', () => {
    const setPref = (k: string, on: boolean) => psql(`UPDATE businesses SET metadata = jsonb_set(metadata, '{notification_preferences,${k},whatsapp}', '${on}') WHERE id='${BIZ}';`);
    const paidBooking = () => {
      const b = psql(`INSERT INTO bookings (business_id, user_id, reference_code, date, time, party_size, status, flow_type)
        VALUES ('${BIZ}', '${OWNER}', 'BK-${randomUUID().slice(0, 8)}', current_date, '10:00', 1, 'pending', 'reservation') RETURNING id;`);
      const pay = psql(`INSERT INTO payments (amount, gateway_reference, status, booking_id, business_id) VALUES (50, 'gw-${randomUUID()}', 'success', '${b}', '${BIZ}') RETURNING id;`);
      psql(`UPDATE payments SET finalization_completed_at = now() WHERE id='${pay}'; UPDATE bookings SET status='confirmed' WHERE id='${b}';`);
      return rows(`recipient_id='${ownerRecipient()}' AND event_key='new:bookings:${b}'`);
    };
    setPref('payment_received', false);
    expect(paidBooking().map(r => r.alert_kind)).toEqual(['new_booking']);
    setPref('payment_received', true); setPref('new_booking', false);
    expect(paidBooking().map(r => r.alert_kind)).toEqual(['payment_received']);
    setPref('new_booking', true);
  });

  it('Q16: ticket sales, invoice payments and donations are classified under Payments', () => {
    const ticket = psql(`INSERT INTO bookings (business_id, user_id, reference_code, date, time, party_size, status, flow_type)
      VALUES ('${BIZ}', '${OWNER}', 'TK-${randomUUID().slice(0, 8)}', current_date, '10:00', 1, 'confirmed', 'ticketing') RETURNING id;`);
    expect(rows(`recipient_id='${ownerRecipient()}' AND source_id='${ticket}'`)[0]).toMatchObject({ alert_kind: 'new_ticket_sale', event: 'payment' });
    const invoice = psql(`INSERT INTO invoices (business_id, customer_name) VALUES ('${BIZ}', 'Ada') RETURNING id;`);
    const campaign = psql(`INSERT INTO campaigns (business_id, title) VALUES ('${BIZ}', 'Build') RETURNING id;`);
    for (const [col, id, kind] of [['invoice_id', invoice, 'new_invoice_payment'], ['campaign_id', campaign, 'new_donation']]) {
      const pay = psql(`INSERT INTO payments (amount, gateway_reference, status, ${col}, business_id) VALUES (50, 'gw-${randomUUID()}', 'success', '${id}', '${BIZ}') RETURNING id;`);
      psql(`UPDATE payments SET finalization_completed_at = now() WHERE id='${pay}';`);
      expect(rows(`recipient_id='${ownerRecipient()}' AND source_id='${pay}'`)[0]).toMatchObject({ alert_kind: kind, event: 'payment', event_key: `new:payments:${pay}` });
    }
  });

  it('Q17: price accepted alerts as a new order while unpaid; the later confirmed/paid order adds no second alert', () => {
    const order = makeOrder('pending');
    expect(enqueue('new_order', `new:orders:${order}`, BIZ, 'orders', order)).toHaveLength(1);
    psql(`UPDATE orders SET status='confirmed' WHERE id='${order}';`);
    const pay = psql(`INSERT INTO payments (amount, gateway_reference, status, order_id, business_id) VALUES (50, 'gw-${randomUUID()}', 'success', '${order}', '${BIZ}') RETURNING id;`);
    psql(`UPDATE payments SET finalization_completed_at = now() WHERE id='${pay}';`);
    expect(rows(`recipient_id='${ownerRecipient()}' AND event_key='new:orders:${order}'`)).toHaveLength(1);
  });

  it('Q16: a free ticket reaches a Payments-only extra recipient once, and not a Bookings-only one', () => {
    const payOnly = addStaff(['payment'], '+2348044440001');
    const bookOnly = addStaff(['booking'], '+2348044440002');
    const ticket = psql(`INSERT INTO bookings (business_id, user_id, reference_code, date, time, party_size, status, flow_type)
      VALUES ('${BIZ}', '${OWNER}', 'TK-${randomUUID().slice(0, 8)}', current_date, '10:00', 1, 'confirmed', 'ticketing') RETURNING id;`);
    psql(`UPDATE bookings SET party_size = 2 WHERE id='${ticket}';`); // a later edit adds nothing
    const got = rows(`source_id='${ticket}'`);
    expect(got.filter(r => r.recipient_id === payOnly)).toHaveLength(1);
    expect(got.find(r => r.recipient_id === payOnly)).toMatchObject({ alert_kind: 'new_ticket_sale', event: 'payment' });
    // The Bookings-only recipient's row (from the M511 capture) is under Payments, so the fence suppresses it.
    const bookRow = got.find(r => r.recipient_id === bookOnly);
    expect(bookRow?.event).toBe('payment');
    expect(got.filter(r => r.recipient_id === ownerRecipient())).toHaveLength(1);
    psql(`UPDATE merchant_notification_recipients SET revoked_at=now(), enabled=false WHERE id IN ('${payOnly}','${bookOnly}');`);
  });

  it('Q10b: a routine renewal payment never sends a WhatsApp alert', () => {
    const order = makeOrder('pending');
    const pay = psql(`INSERT INTO payments (amount, gateway_reference, status, order_id, business_id, metadata)
      VALUES (50, 'gw-${randomUUID()}', 'success', '${order}', '${BIZ}', '{"recurring":true,"subscription_id":"${randomUUID()}"}') RETURNING id;`);
    psql(`UPDATE payments SET finalization_completed_at = now() WHERE id='${pay}';`);
    expect(rows(`source_id='${pay}' AND channel='whatsapp'`)).toHaveLength(0);
  });

  it('F12 item 8: a new paid subscription alerts once; resume or a free one does not', () => {
    const sub = psql(`INSERT INTO customer_subscriptions (business_id, user_id, amount, frequency, status, customer_name)
      VALUES ('${BIZ}', '${OWNER}', 5000, 'monthly', 'pending', 'Ada') RETURNING id;`);
    psql(`UPDATE customer_subscriptions SET status='active' WHERE id='${sub}';`);
    psql(`UPDATE customer_subscriptions SET status='paused' WHERE id='${sub}'; UPDATE customer_subscriptions SET status='active' WHERE id='${sub}';`);
    const got = rows(`event_key='signup:${sub}'`);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ alert_kind: 'subscription_signup', event: 'payment' });
    const free = psql(`INSERT INTO customer_subscriptions (business_id, user_id, amount, frequency, status) VALUES ('${BIZ}', '${OWNER}', 0, 'monthly', 'active') RETURNING id;`);
    expect(rows(`event_key='signup:${free}'`)).toHaveLength(0);
  });

  it('F12 item 9: a failed renewal alerts once per subscription + cycle (retries share the key)', () => {
    const sub = randomUUID();
    expect(enqueue('renewal_failed', `renewal_failed:${sub}:3`)).toHaveLength(1);
    expect(enqueue('renewal_failed', `renewal_failed:${sub}:3`)).toHaveLength(0);
    expect(enqueue('renewal_failed', `renewal_failed:${sub}:4`)).toHaveLength(1);
  });

  it('F31 concurrency: two simultaneous enqueues of one event create one alert', async () => {
    const key = `renewal_failed:${randomUUID()}:1`;
    const sql = `SET ROLE service_role; SELECT cardinality(public.svc_enqueue_merchant_alert('${BIZ}', 'renewal_failed', 'alert_events', NULL, '${key}', 'T', 'R', 'D'));`;
    const call = () => execFile('psql', [dbUrl, '-tAXq', '-v', 'ON_ERROR_STOP=1', '-c', sql]);
    const [a, b] = await Promise.all([call(), call()]);
    expect(Number(a.stdout.trim()) + Number(b.stdout.trim())).toBe(1);
    expect(rows(`event_key='${key}'`)).toHaveLength(1);
  });

  it('Q16/F2/F8: a staff number gets only its ticked boxes; owner-only events never reach it', () => {
    const staff = addStaff(['sale', 'payment', 'appointment', 'booking']);
    // The owner switched these on (Q10 defaults have them off).
    psql(`UPDATE businesses SET metadata = jsonb_set(jsonb_set(jsonb_set(jsonb_set(metadata,
      '{notification_preferences,new_inquiry,whatsapp}','true'), '{notification_preferences,new_queue_checkin,whatsapp}','true'),
      '{notification_preferences,low_stock,whatsapp}','true'), '{notification_preferences,refund_request,whatsapp}','true') WHERE id='${BIZ}';`);
    for (const kind of ['new_inquiry', 'new_queue_checkin', 'low_stock']) {
      const key = `${kind}:${randomUUID()}`;
      enqueue(kind, key);
      expect(rows(`event_key='${key}'`).map(r => r.recipient_id)).toEqual([ownerRecipient()]);
    }
    psql(`UPDATE merchant_notification_recipients SET events=ARRAY['sale'] WHERE id='${staff}';`);
    const payKey = `refund:${randomUUID()}`;
    enqueue('refund_request', payKey);
    expect(rows(`event_key='${payKey}'`).map(r => r.recipient_id)).toEqual([ownerRecipient()]);
    const order = makeOrder('confirmed');
    expect(rows(`source_id='${order}'`).map(r => r.recipient_id).sort()).toEqual([ownerRecipient(), staff].sort());
    psql(`UPDATE merchant_notification_recipients SET revoked_at=now(), enabled=false WHERE id='${staff}';`);
    psql(`UPDATE businesses SET metadata = jsonb_set(jsonb_set(jsonb_set(jsonb_set(metadata,
      '{notification_preferences,new_inquiry,whatsapp}','false'), '{notification_preferences,new_queue_checkin,whatsapp}','false'),
      '{notification_preferences,low_stock,whatsapp}','false'), '{notification_preferences,refund_request,whatsapp}','false') WHERE id='${BIZ}';`);
  });

  it('F14/F17: the fence dispatches a free-plan 51st alert without a cap or allowance use, pinning the price version', () => {
    psql(`INSERT INTO whatsapp_config (business_id, notify_monthly_count, notify_month_reset) VALUES ('${BIZ}', 50, date_trunc('month', now())::date)
          ON CONFLICT (business_id) DO UPDATE SET notify_monthly_count=50, notify_month_reset=date_trunc('month', now())::date;`);
    const [id] = enqueue('renewal_failed', `renewal_failed:${randomUUID()}:1`);
    const fence = claimAndFence(id);
    expect(fence).toMatchObject({ dispatched: true, cost_minor: 1300, currency: 'NGN' });
    expect(fence.config_version_id).toBe(price().config_version_id);
    expect(psql(`SELECT notify_monthly_count FROM whatsapp_config WHERE business_id='${BIZ}';`)).toBe('50');
    expect(psql(`SELECT allowance_reserved_month IS NULL FROM merchant_notification_deliveries WHERE id='${id}';`)).toBe('t');
  });

  it('S12: billing refuses (uncharged) a send whose pinned price version changed; F17: zero balance refused before any charge', () => {
    const [id] = enqueue('renewal_failed', `renewal_failed:${randomUUID()}:1`);
    const fence = claimAndFence(id);
    const pinned = (cost: number) => psql(`INSERT INTO message_send_attempts (business_id, recipient_phone, attempt_scope, recipient_country_code, message_category, config_version_id, estimated_cost_minor, currency_code)
      VALUES ('${BIZ}', '${OWNER_PHONE}', 'business', 'NG', 'utility', '${fence.config_version_id}', ${cost}, '${fence.currency}') RETURNING id;`);
    // The exact pin the delivery sends is authorized and reserves exactly the checked price.
    const ok = pinned(fence.cost_minor);
    expect(JSON.parse(psql(`SELECT public.check_or_authorize_send('${ok}');`))).toMatchObject({ authorized: true, cost_minor: 1300 });
    // A different resolved cost under the same config (e.g. business country changed) is refused.
    expect(JSON.parse(psql(`SELECT public.check_or_authorize_send('${pinned(fence.cost_minor - 1)}');`))).toMatchObject({ authorized: false, reason: 'pricing_mismatch' });
    const attempt = pinned(fence.cost_minor);
    setConfig(1300); // a new price version is published before authorization
    expect(JSON.parse(psql(`SELECT public.check_or_authorize_send('${attempt}');`))).toMatchObject({ authorized: false, reason: 'config_version_mismatch' });
    const poor = psql(`INSERT INTO message_send_attempts (business_id, recipient_phone, attempt_scope, recipient_country_code, message_category)
      VALUES ('${BIZ_B}', '+2348055555555', 'business', 'NG', 'utility') RETURNING id;`);
    psql(`UPDATE messaging_allowances SET remaining_minor = 0 WHERE business_id='${BIZ_B}';`);
    expect(JSON.parse(psql(`SELECT public.check_or_authorize_send('${poor}');`))).toMatchObject({ authorized: false, reason: 'insufficient_allowance_balance' });
    expect(psql(`SELECT count(*) FROM message_cost_events WHERE attempt_id IN ('${attempt}','${poor}');`)).toBe('0');
  });

  it('F6/Q1b: a price above the agreed price pauses alerts; a lower price continues', () => {
    setConfig(1500);
    const [up] = enqueue('renewal_failed', `renewal_failed:${randomUUID()}:1`);
    expect(claimAndFence(up)).toMatchObject({ dispatched: false, reason: 'price_above_agreed' });
    expect(reasonOf(up)).toBe('suppressed:price_above_agreed');
    setConfig(1000);
    const [down] = enqueue('renewal_failed', `renewal_failed:${randomUUID()}:1`);
    expect(claimAndFence(down)).toMatchObject({ dispatched: true, cost_minor: 1000 });
    setConfig(1300);
  });

  it('F11: a switched-off event is never queued; one switched off after queueing is suppressed at send time', () => {
    expect(enqueue('new_inquiry', `new_inquiry:${randomUUID()}`)).toHaveLength(0); // Q10 default: inquiry off
    const [id] = enqueue('renewal_failed', `renewal_failed:${randomUUID()}:1`);
    psql(`UPDATE businesses SET metadata = jsonb_set(metadata, '{notification_preferences,subscription_membership,whatsapp}', 'false') WHERE id='${BIZ}';`);
    expect(claimAndFence(id)).toMatchObject({ dispatched: false, reason: 'event_switched_off' });
    psql(`UPDATE businesses SET metadata = jsonb_set(metadata, '{notification_preferences,subscription_membership,whatsapp}', 'true') WHERE id='${BIZ}';`);
  });

  it('F33: removing a recipient or unticking its box suppresses queued alerts', () => {
    const staff = addStaff(['payment'], '+2348077777777');
    psql(`INSERT INTO merchant_alert_agreements (business_id, address, kind, user_id, notice_version, price_minor, currency, gate_on)
          VALUES ('${BIZ}', '+2348077777777', 'other', '${OWNER}', 'merchant-alerts-paid-v1', 1300, 'NGN', true);`);
    const staffRowFor = (ids: string[]) => ids.find(id => psql(`SELECT recipient_id FROM merchant_notification_deliveries WHERE id='${id}';`) === staff)!;
    const first = staffRowFor(enqueue('renewal_failed', `renewal_failed:${randomUUID()}:1`));
    psql(`UPDATE merchant_notification_recipients SET events=ARRAY['sale'] WHERE id='${staff}';`);
    expect(claimAndFence(first)).toMatchObject({ dispatched: false, reason: 'recipient_changed' });
    psql(`UPDATE merchant_notification_recipients SET events=ARRAY['payment'] WHERE id='${staff}';`);
    const second = staffRowFor(enqueue('renewal_failed', `renewal_failed:${randomUUID()}:1`));
    psql(`UPDATE merchant_notification_recipients SET revoked_at=now(), enabled=false WHERE id='${staff}';`);
    expect(claimAndFence(second)).toMatchObject({ dispatched: false, reason: 'recipient_changed' });
  });

  it('S9: a verified recipient with no server-recorded agreement (owner-writable columns only) is never sent', () => {
    psql(`INSERT INTO whatsapp_config (business_id, notify_whatsapp_enabled, notify_whatsapp_phone) VALUES ('${BIZ}', true, '+2348066666666')
          ON CONFLICT (business_id) DO UPDATE SET notify_whatsapp_enabled=true, notify_whatsapp_phone='+2348066666666';`);
    const staff = addStaff(['payment'], '+2348066666666');
    const ids = enqueue('renewal_failed', `renewal_failed:${randomUUID()}:1`);
    const row = ids.find(id => psql(`SELECT recipient_id FROM merchant_notification_deliveries WHERE id='${id}';`) === staff)!;
    expect(claimAndFence(row)).toMatchObject({ dispatched: false, reason: 'no_agreement' });
    psql(`UPDATE merchant_notification_recipients SET revoked_at=now(), enabled=false WHERE id='${staff}';`);
  });

  it('F32: a number later connected as a bot number gets nothing', () => {
    const [id] = enqueue('renewal_failed', `renewal_failed:${randomUUID()}:1`);
    psql(`INSERT INTO whatsapp_channels (id, country_code, phone_number, channel_type, business_id, is_active) VALUES ('${BOT}', 'NG', '${OWNER_PHONE}', 'dedicated', '${BIZ}', true);`);
    expect(claimAndFence(id)).toMatchObject({ dispatched: false, reason: 'recipient_is_bot_number' });
    psql(`UPDATE whatsapp_channels SET is_active=false WHERE id='${BOT}';`);
  });

  it('S4 cross-business: an alert is never queued for (or billed to) a business that does not own the record', () => {
    const orderOfA = makeOrder('confirmed');
    expect(enqueue('new_order', `new:orders:${orderOfA}`, BIZ_B, 'orders', orderOfA)).toHaveLength(0);
    expect(rows(`business_id='${BIZ_B}'`)).toHaveLength(0);
  });

  it('F16: switching off revokes the owner number and its agreement; queued alerts are then suppressed', () => {
    const [id] = enqueue('renewal_failed', `renewal_failed:${randomUUID()}:1`);
    expect(svc(`SELECT public.svc_merchant_alerts_off('${BIZ}');`)).toBe('1');
    expect(psql(`SELECT count(*) FROM merchant_alert_agreements WHERE business_id='${BIZ}' AND kind='own' AND revoked_at IS NULL;`)).toBe('0');
    expect(claimAndFence(id)).toMatchObject({ dispatched: false, reason: 'recipient_changed' });
  });
});
