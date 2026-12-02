/**
 * M563 one switch stops everyone's paid WhatsApp alerts — real PostgreSQL tests (#1193 Q18 = A,
 * Owner 2026-11-29: "Stop everyone's (Recommended)").
 *
 * Runs against the full migration history (CI migration shard database). Proves:
 * - switching off stops every WhatsApp number of the business (owner and staff), not charged,
 *   reason 'alerts_off'; staff and the owner stay listed and keep their agreements;
 * - the owner's own tick switches alerts back on and every number resumes;
 * - email alerts are never paused (F3); another business is unaffected (S4);
 * - RLS, grants and function attributes (S2, S3, DB-002 re-stated).
 *
 * FAILS, never skips, without a database:
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_test npx vitest run lib/__tests__/merchant-alerts-563-db.test.ts
 */
import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import { beforeAll, describe, expect, it } from 'vitest';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M563 merchant alert tests');

const psql = (sql: string) => execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, { input: sql, encoding: 'utf-8', timeout: 30000 }).trim();
function psqlError(sql: string): string {
  try { execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, { input: sql, encoding: 'utf-8', timeout: 30000, stdio: 'pipe' }); return ''; }
  catch (e: unknown) { return String((e as { stderr?: string }).stderr || e); }
}
const svc = (sql: string) => psql(`SET ROLE service_role; ${sql}`);
const json = (sql: string) => JSON.parse(svc(sql));

const run = randomUUID().slice(0, 8);
const OWNER = randomUUID();
const OTHER = randomUUID();
const BIZ = randomUUID();
const BIZ_B = randomUUID();
const SHARED = randomUUID();
const OWNER_PHONE = '+2348071110001';
const STAFF_PHONE = '+2348071110002';
const B_PHONE = '+2348071110003';

function agree(biz: string, user: string, address: string, kind: 'own' | 'other') {
  return json(`SELECT public.svc_record_merchant_alert_agreement('${biz}', '${user}', '${address}', '${kind}', 'merchant-alerts-paid-v1', 1300, 'NGN', '${SHARED}', true);`);
}
function staff(biz: string, address: string, channel: 'whatsapp' | 'email' = 'whatsapp') {
  return psql(`INSERT INTO merchant_notification_recipients (business_id, label, channel, address, events, verified_at, consent_version, whatsapp_channel_id)
    VALUES ('${biz}', 'Staff', '${channel}', '${address}', ARRAY['payment']::text[], clock_timestamp(), 'merchant-alerts-v1', ${channel === 'whatsapp' ? `'${SHARED}'` : 'NULL'}) RETURNING id;`);
}
function enqueue(biz: string): Array<{ id: string; recipient: string; channel: string }> {
  const ids = svc(`SELECT public.svc_enqueue_merchant_alert('${biz}', 'renewal_failed', 'alert_events', NULL, 'renewal_failed:${randomUUID()}:1', 'T', 'R', 'D');`)
    .replace(/[{}]/g, '').split(',').filter(Boolean);
  return ids.map(id => {
    const [recipient, channel] = psql(`SELECT recipient_id || '|' || channel FROM merchant_notification_deliveries WHERE id='${id}';`).split('|');
    return { id, recipient, channel };
  });
}
function fence(id: string) {
  const claim = json(`SELECT public.svc_claim_merchant_alert('${id}');`);
  return json(`SELECT public.svc_fence_merchant_alert('${id}', '${claim.claim_token}');`);
}

describe('M563 one switch stops everyone (real PostgreSQL)', () => {
  let staffId = '';
  let emailId = '';
  beforeAll(() => {
    psql(`GRANT SELECT, INSERT, UPDATE ON public.orders, public.bookings, public.reservations, public.payments, public.whatsapp_channels,
      public.platform_config_versions, public.businesses, public.customer_subscriptions, public.whatsapp_config TO service_role;`);
    for (const [id, email] of [[OWNER, `o563-${run}@test.com`], [OTHER, `p563-${run}@test.com`]]) {
      psql(`INSERT INTO auth.users (id, email) VALUES ('${id}', '${email}') ON CONFLICT (id) DO NOTHING;
            INSERT INTO profiles (id, email) VALUES ('${id}', '${email}') ON CONFLICT (id) DO NOTHING;`);
    }
    for (const [id, owner] of [[BIZ, OWNER], [BIZ_B, OTHER]]) {
      psql(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone)
        VALUES ('${id}', 'Shop ${run}', 'shop-563-${id.slice(0, 8)}', '${owner}', 'NG', '1 Test', 'T', 'T', '+1');`);
    }
    psql(`INSERT INTO whatsapp_channels (id, country_code, phone_number, channel_type, is_active, provider, phone_number_id)
          VALUES ('${SHARED}', 'NG', '+2340000563${run.replace(/\\D/g, '1').slice(0, 3).padEnd(3, '1')}', 'shared', true, 'meta_cloud', 'pn563-${run}');`);
    const pricing = { NGN: { default_cost_minor: 500, default_spend_cap_minor: 100000000, rates: { NG: { utility: 1300, '*': 500 } } } };
    psql(`INSERT INTO platform_config_versions (config_snapshot, effective_from, created_by)
      VALUES ('${JSON.stringify({ messaging_financial_gate: true, messaging_pricing: pricing })}'::jsonb, clock_timestamp(), '${OWNER}');`);
    expect(agree(BIZ, OWNER, OWNER_PHONE, 'own')).toMatchObject({ recorded: true, verified: true });
    expect(agree(BIZ, OWNER, STAFF_PHONE, 'other')).toMatchObject({ recorded: true });
    staffId = staff(BIZ, STAFF_PHONE);
    emailId = staff(BIZ, `books-${run}@example.com`, 'email');
    expect(agree(BIZ_B, OTHER, B_PHONE, 'own')).toMatchObject({ recorded: true });
  });

  it('S2/S3: settings table RLS on, owner read only; functions invoker, service_role only', () => {
    expect(psql(`SELECT relrowsecurity FROM pg_class WHERE oid='public.merchant_alert_settings'::regclass;`)).toBe('t');
    expect(psql(`SELECT has_table_privilege('authenticated','public.merchant_alert_settings','INSERT') OR has_table_privilege('authenticated','public.merchant_alert_settings','UPDATE');`)).toBe('f');
    for (const fn of ['svc_merchant_alerts_off(uuid)', 'svc_fence_merchant_alert(uuid,uuid)', 'svc_record_merchant_alert_agreement(uuid,uuid,text,text,text,integer,text,uuid,boolean)']) {
      expect(psql(`SELECT NOT prosecdef AND 'search_path=public, pg_temp' = ANY(proconfig) AND has_function_privilege('service_role', oid, 'EXECUTE')
        AND NOT has_function_privilege('authenticated', oid, 'EXECUTE') FROM pg_proc WHERE oid='public.${fn}'::regprocedure;`)).toBe('t');
    }
    expect(psqlError(`SET ROLE authenticated; SELECT public.svc_merchant_alerts_off('${BIZ}');`)).toContain('permission denied');
  });

  it('Q18: one switch-off stops the owner and every staff WhatsApp number; nobody is removed; email continues', () => {
    expect(svc(`SELECT public.svc_merchant_alerts_off('${BIZ}');`)).toBe('2');
    const rows = enqueue(BIZ);
    const wa = rows.filter(r => r.channel === 'whatsapp');
    expect(wa.length).toBe(2);
    for (const r of wa) expect(fence(r.id)).toMatchObject({ dispatched: false, reason: 'alerts_off' });
    const email = rows.find(r => r.recipient === emailId)!;
    expect(fence(email.id)).toMatchObject({ dispatched: true });
    // Staff and owner stay listed with their agreements.
    expect(psql(`SELECT count(*) FROM merchant_notification_recipients WHERE business_id='${BIZ}' AND revoked_at IS NULL AND verified_at IS NOT NULL;`)).toBe('3');
    expect(psql(`SELECT count(*) FROM merchant_alert_agreements WHERE business_id='${BIZ}' AND revoked_at IS NULL;`)).toBe('2');
  });

  it('S4: another business is unaffected', () => {
    const [row] = enqueue(BIZ_B);
    expect(fence(row.id)).toMatchObject({ dispatched: true });
  });

  it('Q18: the owner switching back on (own tick) resumes every number, staff included', () => {
    expect(agree(BIZ, OWNER, OWNER_PHONE, 'own')).toMatchObject({ recorded: true });
    expect(psql(`SELECT paused_at IS NULL FROM merchant_alert_settings WHERE business_id='${BIZ}';`)).toBe('t');
    const wa = enqueue(BIZ).filter(r => r.channel === 'whatsapp');
    expect(wa.map(r => r.recipient)).toContain(staffId);
    for (const r of wa) expect(fence(r.id)).toMatchObject({ dispatched: true });
  });

  it('switching off twice keeps the first time; a staff agreement alone does not switch back on', () => {
    svc(`SELECT public.svc_merchant_alerts_off('${BIZ}');`);
    const first = psql(`SELECT paused_at FROM merchant_alert_settings WHERE business_id='${BIZ}';`);
    svc(`SELECT public.svc_merchant_alerts_off('${BIZ}');`);
    expect(psql(`SELECT paused_at FROM merchant_alert_settings WHERE business_id='${BIZ}';`)).toBe(first);
    agree(BIZ, OWNER, '+2348071110009', 'other');
    expect(psql(`SELECT paused_at IS NOT NULL FROM merchant_alert_settings WHERE business_id='${BIZ}';`)).toBe('t');
  });
});
