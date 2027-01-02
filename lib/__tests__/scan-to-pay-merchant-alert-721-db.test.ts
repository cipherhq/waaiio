/**
 * M721 Scan to Pay shop alert — real PostgreSQL tests (#1760 r6 S16b, Owner-approved 2027-01-01).
 *
 * Runs against the full migration history (CI oracle database). Proves:
 * - a finalized Scan to Pay payment whose payment link belongs to the payment's own business gets
 *   exactly the existing 'payment' alert: one row per eligible recipient, and for the owner's
 *   WhatsApp the M562 key new:payments:<id> (S16b);
 * - the first-finalization gate is unchanged: pending, failed and later updates add nothing;
 * - a malformed link id, an unknown link or another business's link gives no alert, and the
 *   payment write always succeeds (S16b, Owner decision 2026-11-05);
 * - the WhatsApp "Payment received" switch is honoured; email is unchanged;
 * - payments with a linked booking, order, invoice or campaign are classified as before;
 * - function attributes, ACL and the four triggers are unchanged (S16b (a)-(d));
 * - the rollback restores the M511 body exactly, and re-applying M721 restores the M721 body.
 *
 * FAILS, never skips, without a database:
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_test npx vitest run lib/__tests__/scan-to-pay-merchant-alert-721-db.test.ts
 */
import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { beforeAll, describe, expect, it } from 'vitest';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M721 Scan to Pay alert tests');

const ROOT = join(__dirname, '..', '..');
const M511 = join(ROOT, 'supabase/migrations/511_merchant_notifications.sql');
const M721 = join(ROOT, 'supabase/migrations/721_scan_to_pay_merchant_alert.sql');
// M723 (Waaiio Pay) later rewrites capture_merchant_notification in place: roll it back first, reapply it last.
const M723 = join(ROOT, 'supabase/migrations/723_waaiio_pay_table_bills.sql');
const M723_ROLLBACK = join(ROOT, 'docs/ops/723-waaiio-pay-table-bills-rollback.sql');
// M727 (Waaiio Pay slice 2a) builds on M723's tables and columns: roll it back before M723, reapply it after.
const M727 = join(ROOT, 'supabase/migrations/727_waaiio_pay_table_ordering.sql');
const M727_ROLLBACK = join(ROOT, 'docs/ops/727-waaiio-pay-table-ordering-rollback.sql');
const ROLLBACK = join(ROOT, 'docs/ops/721-scan-to-pay-merchant-alert-rollback.sql');

function psql(sql: string): string {
  return execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, { input: sql, encoding: 'utf-8', timeout: 30000 }).trim();
}
function psqlFile(file: string): void {
  execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1 -f "${file}"`, { encoding: 'utf-8', timeout: 60000, stdio: 'pipe' });
}
const json = (sql: string) => JSON.parse(psql(`SET ROLE service_role; ${sql}`));

const run = randomUUID().slice(0, 8);
const OWNER = randomUUID();
const OTHER_OWNER = randomUUID();
const BIZ = randomUUID();
const BIZ_B = randomUUID();
const SHARED = randomUUID();
const OWNER_PHONE = `+23481${run.replace(/\D/g, '').padEnd(8, '2').slice(0, 8)}`;
let EMAIL = '';
let LINK = '';
let LINK_B = '';

function rows(where: string): Array<Record<string, string>> {
  return JSON.parse(psql(`SELECT COALESCE(json_agg(d ORDER BY created_at), '[]') FROM (SELECT * FROM merchant_notification_deliveries WHERE ${where}) d;`));
}
const ownerRecipient = () => psql(`SELECT id FROM merchant_notification_recipients WHERE business_id='${BIZ}' AND is_owner AND revoked_at IS NULL;`);

/** A Scan to Pay payment as the pay-link route writes it: no linked entity, the link id in metadata. */
function scanPayment(opts: { linkId?: string | null; biz?: string; status?: string; metadata?: Record<string, unknown> } = {}): string {
  const meta = opts.metadata ?? (opts.linkId === null ? {} : { payment_link_id: opts.linkId ?? LINK, payment_origin: 'scan_to_pay' });
  return psql(`INSERT INTO payments (amount, currency, gateway, gateway_reference, status, business_id, metadata)
    VALUES (100, 'NGN', 'paystack', 'gw-${randomUUID()}', '${opts.status ?? 'pending'}', '${opts.biz ?? BIZ}', '${JSON.stringify(meta).replace(/'/g, "''")}'::jsonb) RETURNING id;`);
}
const finalize = (id: string) => psql(`UPDATE payments SET status='success', finalization_completed_at = now() WHERE id='${id}';`);
const bodyMd5 = () => psql(`SELECT md5(prosrc) FROM pg_proc WHERE oid='public.capture_merchant_notification()'::regprocedure;`);

describe('M721 Scan to Pay shop alert (real PostgreSQL)', () => {
  beforeAll(() => {
    // The CI database does not replay Supabase's default privileges; mirror them for what M562 reads.
    psql(`GRANT SELECT, INSERT, UPDATE ON public.orders, public.bookings, public.reservations, public.payments, public.whatsapp_channels,
      public.platform_config_versions, public.businesses, public.customer_subscriptions, public.whatsapp_config TO service_role;`);
    for (const [id, email] of [[OWNER, `owner-721-${run}@test.com`], [OTHER_OWNER, `other-721-${run}@test.com`]]) {
      psql(`INSERT INTO auth.users (id, email) VALUES ('${id}', '${email}') ON CONFLICT (id) DO NOTHING;
            INSERT INTO profiles (id, email) VALUES ('${id}', '${email}') ON CONFLICT (id) DO NOTHING;`);
    }
    for (const [id, owner] of [[BIZ, OWNER], [BIZ_B, OTHER_OWNER]]) {
      psql(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, subscription_tier)
        VALUES ('${id}', 'Shop ${run}', 'shop-721-${id.slice(0, 8)}', '${owner}', 'NG', '1 Test', 'T', 'T', '+1', 'free');`);
    }
    psql(`INSERT INTO whatsapp_channels (id, country_code, phone_number, channel_type, is_active, provider, phone_number_id)
          VALUES ('${SHARED}', 'NG', '+2340001${run.slice(0, 4).replace(/\D/g, '3').padEnd(4, '3')}', 'shared', true, 'meta_cloud', 'pn-721-${run}');`);
    const pricing = { NGN: { default_cost_minor: 500, default_spend_cap_minor: 100000000, rates: { NG: { utility: 1300, service: 0, '*': 500 } } } };
    psql(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
      VALUES ('${JSON.stringify({ messaging_financial_gate: true, messaging_pricing: pricing })}'::jsonb, clock_timestamp(), '${OWNER}');`);
    // The owner's proven number becomes a verified WhatsApp recipient (the M562 agreement path).
    const agreed = json(`SELECT public.svc_record_merchant_alert_agreement('${BIZ}', '${OWNER}', '${OWNER_PHONE}', 'own', 'merchant-alerts-paid-v1', 1300, 'NGN', '${SHARED}', true);`);
    expect(agreed).toMatchObject({ recorded: true, verified: true });
    psql(`UPDATE businesses SET metadata = jsonb_set(COALESCE(metadata,'{}'), '{notification_preferences,payment_received}', '{"email":true,"whatsapp":true}') WHERE id='${BIZ}';`);
    EMAIL = psql(`INSERT INTO merchant_notification_recipients (business_id, label, channel, address, events, verified_at, consent_version)
      VALUES ('${BIZ}', 'Books', 'email', 'books-721-${run}@example.com', ARRAY['payment']::text[], clock_timestamp(), 'merchant-alerts-v1') RETURNING id;`);
    LINK = psql(`INSERT INTO payment_links (business_id, title) VALUES ('${BIZ}', 'Counter') RETURNING id;`);
    LINK_B = psql(`INSERT INTO payment_links (business_id, title) VALUES ('${BIZ_B}', 'Other counter') RETURNING id;`);
  });

  it('S16b: a finalized Scan to Pay payment gets one payment alert per eligible recipient, keyed new:payments:<id>', () => {
    const pay = scanPayment();
    expect(rows(`source_id='${pay}'`)).toHaveLength(0); // pending: nothing
    finalize(pay);
    const got = rows(`source_id='${pay}'`);
    expect(got).toHaveLength(2);
    const wa = got.find(r => r.recipient_id === ownerRecipient());
    expect(wa).toMatchObject({ business_id: BIZ, channel: 'whatsapp', event: 'payment', source_table: 'payments',
      alert_kind: 'payment_received', event_key: `new:payments:${pay}` });
    const email = got.find(r => r.recipient_id === EMAIL);
    expect(email).toMatchObject({ channel: 'email', event: 'payment', source_table: 'payments', event_key: null });
    expect((email as unknown as { payload: { title: string } }).payload.title).toBe('Payment received');
  });

  it('first-finalization gate unchanged: a later update, a failed payment and a success without finalization add nothing', () => {
    const pay = scanPayment();
    finalize(pay);
    psql(`UPDATE payments SET refund_amount = 10 WHERE id='${pay}';`);
    psql(`UPDATE payments SET finalization_completed_at = now() WHERE id='${pay}';`);
    expect(rows(`source_id='${pay}'`)).toHaveLength(2);
    const failed = scanPayment();
    psql(`UPDATE payments SET status='failed' WHERE id='${failed}';`);
    expect(rows(`source_id='${failed}'`)).toHaveLength(0);
    const unfinalized = scanPayment();
    psql(`UPDATE payments SET status='success' WHERE id='${unfinalized}';`);
    expect(rows(`source_id='${unfinalized}'`)).toHaveLength(0);
  });

  it('S16b: a malformed link id, an unknown link or another business\'s link gives no alert, and the write succeeds', () => {
    for (const linkId of ['not-a-uuid', "x'; DROP TABLE payments; --", randomUUID(), LINK_B, '']) {
      const pay = scanPayment({ metadata: { payment_link_id: linkId } });
      finalize(pay);
      expect(psql(`SELECT status || ':' || (finalization_completed_at IS NOT NULL) FROM payments WHERE id='${pay}';`)).toBe('success:true');
      expect(rows(`source_id='${pay}'`), linkId).toHaveLength(0);
    }
    // The other business's own link on its own payment is not this shop's alert either.
    const other = scanPayment({ biz: BIZ_B, linkId: LINK_B });
    finalize(other);
    expect(rows(`source_id='${other}' AND business_id='${BIZ}'`)).toHaveLength(0);
  });

  it('a payment with no link id, or a link payment that names an order in metadata, is not a Scan to Pay alert', () => {
    const plain = scanPayment({ linkId: null });
    finalize(plain);
    expect(rows(`source_id='${plain}'`)).toHaveLength(0);
    const withOrder = scanPayment({ metadata: { payment_link_id: LINK, order_id: randomUUID() } });
    finalize(withOrder);
    expect(rows(`source_id='${withOrder}'`)).toHaveLength(0);
  });

  it('WhatsApp "Payment received" off: no WhatsApp row; the email recipient is unchanged', () => {
    psql(`UPDATE businesses SET metadata = jsonb_set(metadata, '{notification_preferences,payment_received,whatsapp}', 'false') WHERE id='${BIZ}';`);
    const pay = scanPayment();
    finalize(pay);
    const got = rows(`source_id='${pay}'`);
    expect(got.filter(r => r.channel === 'whatsapp')).toHaveLength(0);
    expect(got.filter(r => r.recipient_id === EMAIL)).toHaveLength(1);
    psql(`UPDATE businesses SET metadata = jsonb_set(metadata, '{notification_preferences,payment_received,whatsapp}', 'true') WHERE id='${BIZ}';`);
  });

  it('entity payments are classified as before (invoice payment, donation)', () => {
    const invoice = psql(`INSERT INTO invoices (business_id, customer_name) VALUES ('${BIZ}', 'Ada') RETURNING id;`);
    const campaign = psql(`INSERT INTO campaigns (business_id, title) VALUES ('${BIZ}', 'Build') RETURNING id;`);
    for (const [col, id, kind] of [['invoice_id', invoice, 'new_invoice_payment'], ['campaign_id', campaign, 'new_donation']]) {
      const pay = psql(`INSERT INTO payments (amount, gateway_reference, status, ${col}, business_id, metadata)
        VALUES (50, 'gw-${randomUUID()}', 'success', '${id}', '${BIZ}', '${JSON.stringify({ payment_link_id: LINK })}'::jsonb) RETURNING id;`);
      psql(`UPDATE payments SET finalization_completed_at = now() WHERE id='${pay}';`);
      expect(rows(`recipient_id='${ownerRecipient()}' AND source_id='${pay}'`)).toEqual([expect.objectContaining({ alert_kind: kind, event_key: `new:payments:${pay}` })]);
    }
  });

  it('S16b (a)-(d): SECURITY DEFINER, pinned search_path, owner-only EXECUTE, the four triggers enabled', () => {
    expect(psql(`SELECT prosecdef::text || '|' || array_to_string(proconfig, ',') FROM pg_proc WHERE oid='public.capture_merchant_notification()'::regprocedure;`))
      .toBe('true|search_path=public, extensions');
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect(psql(`SELECT has_function_privilege('${role}', 'public.capture_merchant_notification()', 'EXECUTE');`), role).toBe('f');
    }
    expect(psql(`SELECT count(*) FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
      WHERE p.oid='public.capture_merchant_notification()'::regprocedure AND a.grantee=0;`)).toBe('0');
    expect(psql(`SELECT string_agg(c.relname || ':' || t.tgname || ':' || t.tgenabled::text, ',' ORDER BY c.relname) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
      WHERE t.tgfoid='public.capture_merchant_notification()'::regprocedure AND NOT t.tgisinternal;`))
      .toBe('bookings:merchant_booking_alert:O,orders:merchant_order_alert:O,payments:merchant_payment_alert:O,reservations:merchant_reservation_alert:O');
  });

  it('rollback restores the M511 body exactly (no Scan to Pay alert); re-applying M721 restores the M721 body', () => {
    const headMd5 = bodyMd5();
    const hasM723 = psql(`SELECT to_regclass('public.table_bills') IS NOT NULL;`) === 't';
    const hasM727 = psql(`SELECT to_regprocedure('private.table_order_place_727(text,uuid,uuid,jsonb)') IS NOT NULL;`) === 't';
    if (hasM727) psqlFile(M727_ROLLBACK);
    if (hasM723) psqlFile(M723_ROLLBACK);
    try {
      const m721Md5 = bodyMd5();
      const m511Body = /capture_merchant_notification\(\) RETURNS trigger[^$]*\$\$([\s\S]*?)\$\$;/.exec(readFileSync(M511, 'utf8'))?.[1];
      expect(m511Body).toBeTruthy();
      psqlFile(ROLLBACK);
      expect(psql(`SELECT prosrc = $body$${m511Body}$body$ FROM pg_proc WHERE oid='public.capture_merchant_notification()'::regprocedure;`)).toBe('t');
      const before = scanPayment();
      finalize(before);
      expect(rows(`source_id='${before}'`)).toHaveLength(0);
      psqlFile(M721);
      expect(bodyMd5()).toBe(m721Md5);
      const after = scanPayment();
      finalize(after);
      expect(rows(`source_id='${after}'`)).toHaveLength(2);
    } finally {
      // Restore the head even when an assertion above fails: M721 first (idempotent), then M723, then M727.
      psqlFile(M721);
      if (hasM723) psqlFile(M723);
      if (hasM727) psqlFile(M727);
    }
    expect(bodyMd5()).toBe(headMd5);
  });
});
