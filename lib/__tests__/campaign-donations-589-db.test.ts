/**
 * M589 and bot v1 donations: every paid campaign donation, on every payment
 * path, has exactly one campaign_donations row and moves the campaign once
 * (Owner 2026-12-06 "Yes, fix both"; bank transfers count straight away).
 *
 * Real PostgreSQL against the full migration history (every repo migration,
 * M589 included, applied by scripts/ci-bootstrap-test-db.sh).
 * Runs in CI in "Migration 589 campaign donation tests (dedicated database)".
 * It FAILS, never skips, when TEST_DATABASE_URL is missing.
 *
 * Covered:
 * - M589 catalog: SECURITY DEFINER, search_path, service_role-only EXECUTE;
 *   applies over the exact M532 definition; refuses any other definition.
 * - Bank transfer: one success donation row linked to the payment, total and
 *   donor count up once, whether or not the merchant approves fulfilment;
 *   replay refused with no double count; another shop's campaign refused with
 *   nothing written; a failure while recording rolls the confirmation back;
 *   the 0% bank-transfer fee row is unchanged; non-campaign transfers write no
 *   donation; a transfer offered beside an online checkout is closed and refused
 *   once that online payment succeeds for the same donor (no double count), but
 *   another donor's transfer, and any transfer with a receipt, stay confirmable.
 * - Bot fee-policy v1 payment row: with the donation intent created before
 *   dispatch (what initializePayment now does) the paid donation applies once;
 *   without it, apply_campaign_donation reports donation_not_found (the defect);
 *   a payment of another shop cannot be applied to this campaign.
 * - How paid: the donation's linked payment says bank transfer or the gateway.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for M589 (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const m589 = readFileSync('supabase/migrations/589_bank_transfer_campaign_donations.sql', 'utf8');
const m532 = readFileSync('supabase/migrations/532_merchant_tax_payment_refund_authority.sql', 'utf8');
// M694 changes one value and its comment in the same function, after M589.
const m694 = readFileSync('supabase/migrations/694_bank_transfer_sale_major_units.sql', 'utf8');
// M700 adds the invoice's payment record to the same function, after M694.
const m700 = readFileSync('supabase/migrations/700_invoice_transfer_amount_received.sql', 'utf8');
const SIG = 'public.confirm_nonorder_transfer_atomic(uuid,uuid,uuid,boolean)';

function sql(statement: string): string {
  return execFileSync('psql', [url!, '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1'], {
    input: statement, encoding: 'utf8', timeout: 60_000, stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}
function sqlError(statement: string): string {
  try { sql(statement); } catch (err: any) { return String(err.stderr || err.message); }
  throw new Error('expected the statement to fail');
}
const json = (statement: string) => JSON.parse(sql(statement));

/** The exact CREATE statement M532 left for this function. */
function m532Definition(): string {
  const start = m532.indexOf('CREATE OR REPLACE FUNCTION public.confirm_nonorder_transfer_atomic(');
  const end = m532.indexOf('END; $function$;', start);
  if (start < 0 || end < 0) throw new Error('M532 definition markers changed');
  return m532.slice(start, end + 'END; $function$;'.length);
}

const OWNER = randomUUID();
const OTHER_OWNER = randomUUID();
const BIZ = randomUUID();
const OTHER_BIZ = randomUUID();
const ACTOR = randomUUID();

function campaign(business = BIZ): string {
  const id = randomUUID();
  sql(`INSERT INTO campaigns (id, business_id, title) VALUES ('${id}', '${business}', 'M589 campaign')`);
  return id;
}
function transfer(opts: { campaignId?: string | null; business?: string; amountMinor?: number; phone?: string; name?: string; onlineRef?: string; receipt?: boolean } = {}): string {
  const id = randomUUID();
  const ref = `TRF-${id.slice(0, 8)}`;
  sql(`INSERT INTO pending_transfers (id, business_id, campaign_id, customer_phone, customer_name, expected_amount, currency, reference_code, expires_at, status, metadata, proof_type, proof_image_url, proof_submitted_at)
       VALUES ('${id}', '${opts.business ?? BIZ}', ${opts.campaignId ? `'${opts.campaignId}'` : 'NULL'},
               '${opts.phone ?? '2348012345678'}', '${opts.name ?? 'Ada Donor'}', ${opts.amountMinor ?? 500000}, 'NGN', '${ref}', now() + interval '1 day', 'pending',
               ${opts.onlineRef ? `jsonb_build_object('online_payment_reference', '${opts.onlineRef}')` : `'{}'::jsonb`},
               ${opts.receipt ? `'screenshot', 'receipts/m589.jpg', now()` : 'NULL, NULL, NULL'})`);
  return id;
}
const confirm = (transferId: string, approve = true, business = BIZ) =>
  json(`SELECT ${SIG.replace('(uuid,uuid,uuid,boolean)', '')}('${transferId}', '${business}', '${ACTOR}', ${approve})`);
const totals = (campaignId: string) =>
  json(`SELECT json_build_object('raised', raised_amount::numeric, 'donors', donor_count) FROM campaigns WHERE id='${campaignId}'`);
const donations = (campaignId: string) =>
  json(`SELECT COALESCE(json_agg(json_build_object('payment_id', payment_id, 'donor_phone', donor_phone, 'donor_name', donor_name,
          'amount', amount, 'currency', currency, 'status', status, 'reference_code', reference_code)
          ORDER BY created_at, reference_code), '[]') FROM campaign_donations WHERE campaign_id='${campaignId}'`);

/** A bot fee-policy v1 campaign payment row exactly as initializePayment inserts it. */
function v1Payment(campaignId: string, business = BIZ): string {
  const id = randomUUID();
  const cfg = sql('SELECT id FROM platform_config_versions ORDER BY effective_from DESC LIMIT 1');
  sql(`INSERT INTO payments (id, business_id, campaign_id, amount, currency, gateway, gateway_reference, status,
         payment_authority_version, fee_policy_version, config_version_id, transaction_category, fee_basis, provider_init_state, metadata)
       VALUES ('${id}', '${business}', '${campaignId}', 5000, 'NGN', 'paystack', 'DON-${id.slice(0, 8)}', 'pending', 1, 1, '${cfg}', 'giving',
         '{"payment_routing":"platform","tier":"free","is_in_trial":false,"custom_fee_percentage":null,"custom_fee_flat":null}',
         'pre_dispatch', '{"channel":"whatsapp"}')`);
  return id;
}
const paid = (paymentId: string) => sql(`UPDATE payments SET provider_init_state='dispatched' WHERE id='${paymentId}';
  UPDATE payments SET provider_init_state='provider_confirmed' WHERE id='${paymentId}';
  UPDATE payments SET status='success', paid_at=now() WHERE id='${paymentId}'`);
const apply = (campaignId: string, paymentId: string) => json(`SELECT apply_campaign_donation('${campaignId}', '${paymentId}')`);

beforeAll(() => {
  sql(`
    ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id) VALUES ('${OWNER}'), ('${OTHER_OWNER}'), ('${ACTOR}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO profiles (id, first_name, last_name, email)
    VALUES ('${OWNER}', 'M589', 'Owner', 'm589-${OWNER.slice(0, 8)}@test.local'),
           ('${OTHER_OWNER}', 'M589', 'Other', 'm589-${OTHER_OWNER.slice(0, 8)}@test.local')
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO businesses (id, owner_id, name, slug, address, city, phone, country_code, status, subscription_tier)
    VALUES ('${BIZ}', '${OWNER}', 'M589 Shop', 'm589-${BIZ.slice(0, 8)}', '1 St', 'Lagos', '+2340000589', 'NG', 'active', 'growth'),
           ('${OTHER_BIZ}', '${OTHER_OWNER}', 'M589 Other', 'm589-${OTHER_BIZ.slice(0, 8)}', '2 St', 'Lagos', '+2340000590', 'NG', 'active', 'growth');
  `);
}, 60_000);

describe('M589 catalog', () => {
  it('keeps SECURITY DEFINER, its search_path and service_role-only EXECUTE', () => {
    expect(sql(`SELECT prosecdef FROM pg_proc WHERE oid='${SIG}'::regprocedure`)).toBe('t');
    expect(sql(`SELECT array_to_string(proconfig, ',') FROM pg_proc WHERE oid='${SIG}'::regprocedure`)).toBe('search_path=public');
    expect(sql(`SELECT has_function_privilege('service_role','${SIG}','EXECUTE')::text || has_function_privilege('anon','${SIG}','EXECUTE')::text
                || has_function_privilege('authenticated','${SIG}','EXECUTE')::text || has_function_privilege('public','${SIG}','EXECUTE')::text`))
      .toBe('truefalsefalsefalse');
  });

  it('applies over the exact M532 definition and leaves the same final definition', () => {
    const before = sql(`SELECT md5(pg_get_functiondef('${SIG}'::regprocedure))`);
    const after = sql(`BEGIN;
      ${m532Definition()}
      ${m589}
      ${m694}
      ${m700}
      SELECT md5(pg_get_functiondef('${SIG}'::regprocedure));
      ROLLBACK;`).split('\n').pop();
    expect(after).toBe(before);
  });

  it('refuses to run over any other definition (re-run included)', () => {
    expect(sqlError(m589)).toContain('M589 confirm_nonorder_transfer_atomic source drift');
  });

  it('changes nothing in the M532 definition except the campaign handling', () => {
    const current = sql(`SELECT pg_get_functiondef('${SIG}'::regprocedure)`);
    const removeAdded = current
      .replace(/\n  v_donor_phone text;\n  v_intent jsonb;\n  v_apply jsonb;/, '')
      .replace(/\n  ELSIF v_entity_type = 'campaign' THEN\n[\s\S]*?"reason":"paid_online"[\s\S]*?\n    END IF;/, '')
      .replace(/  -- M589: a merchant-confirmed[\s\S]*?  -- standalone: no entity update needed\n/, '  -- campaign/standalone: no entity update needed\n')
      // M700's five lines.
      .replace(/\n    -- M700: count the money[\s\S]*?'invoice_payment_apply_failed: %', v_apply->>'reason';\n    END IF;/, '')
      // M694's two lines, back to M532's.
      .replace('(major units for transaction_amount)', '(minor units for transaction_amount)')
      .replace('\n    v_payment_amount, 0, 0, 0, 0,', '\n    CASE WHEN v_tax_source IS NOT NULL THEN v_payment_amount ELSE v_transfer.expected_amount END, 0, 0, 0, 0,');
    // pg_get_functiondef ends at `$function$`; the migration statement adds the `;`.
    expect(removeAdded.trim()).toBe(m532Definition().trim().replace(/;$/, ''));
  });
});

describe('merchant-confirmed bank-transfer donation', () => {
  it('records one paid donation linked to the payment and counts it once', () => {
    const c = campaign();
    const t = transfer({ campaignId: c });
    const result = confirm(t, true);
    expect(result).toMatchObject({ confirmed: true, entity_type: 'campaign', approved: true });
    const rows = donations(c);
    expect(rows).toEqual([{
      payment_id: result.payment_id, donor_phone: '+2348012345678', donor_name: 'Ada Donor',
      amount: 5000, currency: 'NGN', status: 'success', reference_code: expect.stringMatching(/^TRF-/),
    }]);
    expect(totals(c)).toEqual({ raised: 5000, donors: 1 });
    // The 0% bank-transfer fee row is unchanged.
    expect(json(`SELECT row_to_json(f) FROM (SELECT fee_total::numeric, fee_percentage::numeric, is_direct_transfer FROM platform_fees WHERE payment_id='${result.payment_id}') f`))
      .toEqual({ fee_total: 0, fee_percentage: 0, is_direct_transfer: true });
    expect(sql(`SELECT count(*) FROM platform_fees WHERE payment_id='${result.payment_id}'`)).toBe('1');
  });

  it('counts straight away even when the merchant does not approve fulfilment', () => {
    const c = campaign();
    const result = confirm(transfer({ campaignId: c, phone: '+2348099990000' }), false);
    expect(result).toMatchObject({ confirmed: true, approved: false });
    expect(donations(c)).toEqual([expect.objectContaining({ status: 'success', donor_phone: '+2348099990000' })]);
    expect(totals(c)).toEqual({ raised: 5000, donors: 1 });
  });

  it('a replayed confirmation is refused and never counts twice', () => {
    const c = campaign();
    const t = transfer({ campaignId: c });
    expect(confirm(t)).toMatchObject({ confirmed: true });
    expect(confirm(t)).toEqual({ confirmed: false, reason: 'status_confirmed' });
    expect(donations(c)).toHaveLength(1);
    expect(totals(c)).toEqual({ raised: 5000, donors: 1 });
  });

  it('two donors to the same campaign each count once', () => {
    const c = campaign();
    confirm(transfer({ campaignId: c, amountMinor: 200000 }));
    confirm(transfer({ campaignId: c, amountMinor: 300000, phone: '2348011112222' }));
    expect(donations(c)).toHaveLength(2);
    expect(totals(c)).toEqual({ raised: 5000, donors: 2 });
  });

  it("another shop's campaign is refused and nothing is written", () => {
    const foreign = campaign(OTHER_BIZ);
    const t = transfer({ campaignId: foreign });
    expect(confirm(t)).toEqual({ confirmed: false, reason: 'campaign_mismatch' });
    expect(sql(`SELECT status FROM pending_transfers WHERE id='${t}'`)).toBe('pending');
    expect(sql(`SELECT count(*) FROM payments WHERE campaign_id='${foreign}'`)).toBe('0');
    expect(donations(foreign)).toEqual([]);
    expect(totals(foreign)).toEqual({ raised: 0, donors: 0 });
  });

  it('a transfer of another shop cannot be confirmed by this shop', () => {
    const c = campaign(OTHER_BIZ);
    const t = transfer({ campaignId: c, business: OTHER_BIZ });
    expect(confirm(t, true, BIZ)).toEqual({ confirmed: false, reason: 'business_mismatch' });
    expect(donations(c)).toEqual([]);
  });

  it('a failure while recording the donation rolls the whole confirmation back', () => {
    const c = campaign();
    const t = transfer({ campaignId: c });
    const err = sqlError(`BEGIN;
      CREATE FUNCTION pg_temp.m589_block() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'blocked by test'; END $$;
      CREATE TRIGGER m589_block BEFORE INSERT ON campaign_donations FOR EACH ROW EXECUTE FUNCTION pg_temp.m589_block();
      SELECT ${SIG.replace('(uuid,uuid,uuid,boolean)', '')}('${t}', '${BIZ}', '${ACTOR}', true);
      COMMIT;`);
    expect(err).toContain('blocked by test');
    expect(sql(`SELECT status FROM pending_transfers WHERE id='${t}'`)).toBe('pending');
    expect(sql(`SELECT count(*) FROM payments WHERE campaign_id='${c}'`)).toBe('0');
    expect(totals(c)).toEqual({ raised: 0, donors: 0 });
    expect(sql(`SELECT count(*) FROM pg_trigger WHERE tgname='m589_block'`)).toBe('0');
  });

  it('a transfer with no campaign writes no donation', () => {
    const before = sql('SELECT count(*) FROM campaign_donations');
    expect(confirm(transfer({ campaignId: null }))).toMatchObject({ confirmed: true, entity_type: 'none' });
    expect(sql('SELECT count(*) FROM campaign_donations')).toBe(before);
  });
});

describe('bot fee-policy v1 campaign payment', () => {
  it('without the donation intent the paid donation cannot be applied (the defect)', () => {
    const c = campaign();
    const p = v1Payment(c);
    paid(p);
    expect(apply(c, p)).toEqual({ applied: false, reason: 'donation_not_found' });
    expect(totals(c)).toEqual({ raised: 0, donors: 0 });
  });

  it('with the intent created before dispatch it applies once, and a replay does not count twice', () => {
    const c = campaign();
    const p = v1Payment(c);
    expect(json(`SELECT ensure_campaign_donation_intent_for_payment('${p}', '+2348012345678', 'Ada', 'DON-BOT1')`))
      .toMatchObject({ created: true, already_existed: false });
    // A retried checkout of the same payment reuses the record.
    expect(json(`SELECT ensure_campaign_donation_intent_for_payment('${p}', '+2348012345678', 'Ada', 'DON-BOT1')`))
      .toMatchObject({ created: false, already_existed: true });
    paid(p);
    expect(apply(c, p)).toMatchObject({ applied: true, is_legacy: false });
    expect(apply(c, p)).toMatchObject({ applied: false, already_applied: true });
    expect(donations(c)).toEqual([expect.objectContaining({ payment_id: p, status: 'success', donor_phone: '+2348012345678' })]);
    expect(totals(c)).toEqual({ raised: 5000, donors: 1 });
  });

  it("a payment of another shop cannot be applied to this shop's campaign", () => {
    const c = campaign();
    const p = v1Payment(c, OTHER_BIZ);
    sql(`SELECT ensure_campaign_donation_intent_for_payment('${p}', '+2348012345678', NULL, 'DON-X')`);
    paid(p);
    expect(apply(c, p)).toEqual({ applied: false, reason: 'business_mismatch' });
    expect(totals(c)).toEqual({ raised: 0, donors: 0 });
  });
});

const gatewayRef = (paymentId: string) => sql(`SELECT gateway_reference FROM payments WHERE id='${paymentId}'`);

describe('bank transfer offered beside an online checkout (Owner 2026-12-06: close the transfer option)', () => {
  it('once the online payment succeeds, the transfer is closed and refused, and the total moves once', () => {
    const c = campaign();
    const p = v1Payment(c);
    sql(`SELECT ensure_campaign_donation_intent_for_payment('${p}', '+2348012345678', 'Ada Donor', 'DON-DUAL')`);
    const t = transfer({ campaignId: c, onlineRef: gatewayRef(p) });
    paid(p);
    expect(apply(c, p)).toMatchObject({ applied: true });
    expect(confirm(t)).toEqual({ confirmed: false, reason: 'paid_online' });
    expect(json(`SELECT json_build_object('status', status, 'reason', rejected_reason) FROM pending_transfers WHERE id='${t}'`))
      .toEqual({ status: 'cancelled', reason: 'paid_online' });
    expect(confirm(t)).toEqual({ confirmed: false, reason: 'status_cancelled' });
    expect(sql(`SELECT count(*) FROM payments WHERE campaign_id='${c}' AND gateway='direct'`)).toBe('0');
    expect(donations(c)).toEqual([expect.objectContaining({ payment_id: p, status: 'success' })]);
    expect(totals(c)).toEqual({ raised: 5000, donors: 1 });
  });

  it('while the online checkout is unpaid, the donor may still pay by transfer, counted once', () => {
    const c = campaign();
    const p = v1Payment(c);
    const t = transfer({ campaignId: c, onlineRef: gatewayRef(p) });
    expect(confirm(t)).toMatchObject({ confirmed: true });
    expect(totals(c)).toEqual({ raised: 5000, donors: 1 });
  });

  it("another donor's transfer that was handed the same checkout survives that online payment", () => {
    // Donor A pays online; donor B was offered the same checkout reference but pays by transfer.
    const c = campaign();
    const p = v1Payment(c);
    sql(`SELECT ensure_campaign_donation_intent_for_payment('${p}', '+2348012345678', 'Ada Donor', 'DON-A')`);
    const donorB = transfer({ campaignId: c, onlineRef: gatewayRef(p), phone: '2348077776666', name: 'Bola Donor' });
    paid(p);
    expect(apply(c, p)).toMatchObject({ applied: true });
    expect(confirm(donorB)).toMatchObject({ confirmed: true, entity_type: 'campaign' });
    expect(donations(c)).toHaveLength(2);
    expect(donations(c).map((d: { donor_phone: string }) => d.donor_phone).sort()).toEqual(['+2348012345678', '+2348077776666']);
    expect(totals(c)).toEqual({ raised: 10000, donors: 2 });
  });

  it("the same donor's transfer with a receipt stays open so the shop sees the double payment (as for bookings)", () => {
    const c = campaign();
    const p = v1Payment(c);
    sql(`SELECT ensure_campaign_donation_intent_for_payment('${p}', '+2348012345678', 'Ada Donor', 'DON-R')`);
    const t = transfer({ campaignId: c, onlineRef: gatewayRef(p), receipt: true });
    paid(p);
    apply(c, p);
    expect(sql(`SELECT status FROM pending_transfers WHERE id='${t}'`)).toBe('pending');
    // The shop may still confirm it; the money really arrived twice and is visible as two donations.
    expect(confirm(t)).toMatchObject({ confirmed: true });
    expect(totals(c)).toEqual({ raised: 10000, donors: 2 });
  });

  it("another shop's successful payment with the same reference never closes this shop's transfer", () => {
    const c = campaign();
    const foreign = v1Payment(campaign(OTHER_BIZ), OTHER_BIZ);
    paid(foreign);
    const t = transfer({ campaignId: c, onlineRef: gatewayRef(foreign) });
    expect(confirm(t)).toMatchObject({ confirmed: true });
    expect(totals(c)).toEqual({ raised: 5000, donors: 1 });
  });
});

describe('how each donation was paid', () => {
  it('the linked payment says bank transfer for a confirmed transfer and the gateway for an online payment', () => {
    const c = campaign();
    confirm(transfer({ campaignId: c }));
    const p = v1Payment(c);
    sql(`SELECT ensure_campaign_donation_intent_for_payment('${p}', '+2348000000001', NULL, 'DON-ONLINE')`);
    paid(p);
    apply(c, p);
    const rows = json(`SELECT json_agg(json_build_object('method', p.payment_method, 'gateway', p.gateway) ORDER BY p.gateway)
                       FROM campaign_donations d JOIN payments p ON p.id = d.payment_id WHERE d.campaign_id='${c}'`);
    expect(rows).toEqual([
      { method: 'bank_transfer', gateway: 'direct' },
      { method: null, gateway: 'paystack' },
    ]);
  });
});
