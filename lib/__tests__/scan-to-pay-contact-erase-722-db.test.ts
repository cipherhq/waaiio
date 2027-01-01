/**
 * M722 — customer delete clears Scan to Pay contact details (#1764, Owner 2027-01-01 "Clear on request").
 * Real PostgreSQL with every migration replayed, calling public.svc_erase_scan_to_pay_contacts as the
 * route does (service_role). Proves:
 * - the customer's name, phone and email go from this shop's Scan to Pay payments, matched with or
 *   without "+", in every payment status;
 * - every other column and metadata key, the fee row and the payout figures are unchanged;
 * - another shop's payment with the same phone, a non-Scan-to-Pay payment with the same phone,
 *   another customer's Scan to Pay payment, and phones that share a suffix or prefix are untouched
 *   (exact match only);
 * - a second run changes nothing; a bad phone is refused; anon and authenticated can't call it;
 * - the function attributes, owner and exact ACL, and the rollback (drop, then re-apply).
 * - the "Ask to wait" check (Owner 2027-01-01) that the route runs first: true only while one of this
 *   customer's Scan to Pay payments at this shop has a confirmation manifest and neither
 *   confirmation_sent_at nor a terminal reason; false once sent, once ended, with no manifest, and
 *   for another shop, another customer or a non-Scan-to-Pay payment.
 * - M722's own guard: it locks the customer's matching payments, re-checks, and refuses with 55006
 *   (nothing changed) while one has a manifest or a claim under 5 minutes old and is neither sent nor
 *   ended; a worker holding the row lock makes it wait, and its manifest then makes it refuse.
 * Erasing a pending payment and then finalizing it is proven in scan-to-pay-fee-settlement-db.test.ts.
 *
 * Fails, never skips, without a disposable local database:
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_test npx vitest run lib/__tests__/scan-to-pay-contact-erase-722-db.test.ts
 */
import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, q, as, user, shop } from './fixtures/late-payment-world';
import { supabaseOverPg } from './helpers/supabase-over-pg';
import { scanToPayConfirmationInFlight, PAGE } from '@/lib/customers/scan-to-pay-in-flight';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}
afterAll(async () => { await pool.end(); });

type Row = Record<string, any>;
const ROOT = join(__dirname, '..', '..');
const psqlFile = (file: string) =>
  execSync(`psql "${process.env.TEST_DATABASE_URL}" -tAXq -v ON_ERROR_STOP=1 -f "${join(ROOT, file)}"`, { encoding: 'utf-8', stdio: 'pipe', timeout: 60000 });
const ERASE = `SELECT public.svc_erase_scan_to_pay_contacts($1, $2) AS n`;
const CONTACT = ['customer_name', 'customer_phone', 'customer_email'];

async function erase(biz: string, phone: string): Promise<number> {
  const out = await as('service_role', ERASE, [biz, phone]);
  if (!out.ok) throw new Error(`erase failed: ${out.code} ${out.message}`);
  return out.rows[0].n as number;
}

/** A payment as the pay-link route writes it (Scan to Pay) or, with link: false, any other payment. */
async function pay(biz: string, o: { phone: string; status?: string; link?: boolean; extra?: Row }): Promise<string> {
  const id = randomUUID();
  const meta: Row = {
    ...(o.link === false ? {} : { payment_link_id: randomUUID() }),
    customer_name: 'Ada Test', customer_phone: o.phone, customer_email: 'ada@example.test',
    payment_origin: 'platform', ...o.extra,
  };
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, metadata)
    VALUES ($1::uuid, $2, 100, 'NGN', 'paystack', 'm722-' || $1::text, $3::payment_status, $4::jsonb)`,
  [id, biz, o.status ?? 'pending', JSON.stringify(meta)]);
  return id;
}
const row = async (id: string) => (await q(`SELECT to_jsonb(p) AS r FROM public.payments p WHERE id = $1`, [id]))[0].r as Row;
const fees = async (id: string) => (await q(`SELECT COALESCE(jsonb_agg(to_jsonb(f) ORDER BY f.id), '[]') AS f FROM public.platform_fees f WHERE payment_id = $1`, [id]))[0].f;
const figures = async (biz: string) => (await q(`SELECT private.payout_figures($1, 'NGN') AS f`, [biz]))[0].f as Row;
/** The row with the three contact keys removed: everything the erase must leave byte-identical. */
const kept = (r: Row) => {
  const metadata = { ...r.metadata };
  for (const k of CONTACT) delete metadata[k];
  return { ...r, metadata };
};

let owner = '';
beforeAll(async () => {
  // The CI database does not replay Supabase's default privileges; mirror the service role's table access.
  await q(`GRANT SELECT, UPDATE ON public.payments TO service_role`);
  owner = await user();
});

describe('M722 svc_erase_scan_to_pay_contacts (real PostgreSQL)', () => {
  it('clears the three contact fields on this shop\'s Scan to Pay payments, with or without "+", in every status', async () => {
    const s = await shop(owner);
    const phone = '2348031110001';
    const ids = [
      await pay(s, { phone: `+${phone}`, status: 'success', extra: { note: 'kept' } }),
      await pay(s, { phone: `+${phone}`, status: 'pending' }),
      await pay(s, { phone, status: 'failed' }),
      await pay(s, { phone: `+${phone}`, status: 'refunded' }),
    ];
    const before = await Promise.all(ids.map(row));
    expect(await erase(s, `+${phone}`)).toBe(4);
    for (const [i, id] of ids.entries()) {
      const after = await row(id);
      for (const k of CONTACT) expect(after.metadata).not.toHaveProperty(k);
      expect(after).toEqual(kept(before[i]));
    }
    expect((await row(ids[0])).metadata.note).toBe('kept');
  });

  it('leaves the fee row and the payout figures exactly as they were', async () => {
    const s = await shop(owner);
    const phone = '2348031110002';
    const p = await pay(s, { phone: `+${phone}`, status: 'success' });
    await q(`UPDATE public.payments SET finalization_completed_at = now() WHERE id = $1`, [p]);
    await q(`INSERT INTO public.platform_fees (business_id, payment_id, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, tier, is_direct_transfer)
      VALUES ($1, $2, 100, 3, 0, 3, 0, 'free', false)`, [s, p]);
    const [feeBefore, figBefore] = [await fees(p), await figures(s)];
    expect(Number(figBefore.sales)).toBeGreaterThan(0);
    expect(await erase(s, phone)).toBe(1);
    expect(await fees(p)).toEqual(feeBefore);
    expect(await figures(s)).toEqual(figBefore);
  });

  it('never touches another shop, a non-Scan-to-Pay payment or another customer', async () => {
    const s = await shop(owner), other = await shop(owner);
    const phone = '2348031110003';
    const elsewhere = await pay(other, { phone: `+${phone}` });
    const notScan = await pay(s, { phone: `+${phone}`, link: false });
    const someoneElse = await pay(s, { phone: '+2348031119999' });
    // Exact match only: phones that share a suffix or a prefix with this one are another customer.
    const sameSuffix = await pay(s, { phone: `+9${phone}` });
    const suffixOf = await pay(s, { phone: `+${phone.slice(1)}` });
    const samePrefix = await pay(s, { phone: `+${phone}7` });
    const others = [elsewhere, notScan, someoneElse, sameSuffix, suffixOf, samePrefix];
    const untouched = await Promise.all(others.map(row));
    const mine = await pay(s, { phone: `+${phone}` });
    expect(await erase(s, phone)).toBe(1);
    expect(await Promise.all(others.map(row))).toEqual(untouched);
    expect((await row(mine)).metadata).not.toHaveProperty('customer_phone');
  });

  it('a second run changes nothing; a bad phone or a missing shop is refused', async () => {
    const s = await shop(owner);
    const phone = '2348031110004';
    const p = await pay(s, { phone: `+${phone}` });
    expect(await erase(s, phone)).toBe(1);
    const once = await row(p);
    expect(await erase(s, phone)).toBe(0);
    expect(await row(p)).toEqual(once);
    for (const [biz, bad] of [[s, 'not a phone'], [s, ''], [s, '12'], [s, `++${phone}`], [s, `%${phone.slice(3)}`], [null, phone]] as const) {
      const out = await as('service_role', ERASE, [biz, bad]);
      expect(out).toMatchObject({ ok: false, code: '22023' });
    }
  });

  it('anon and authenticated can\'t call it; it is SECURITY INVOKER with an empty search_path', async () => {
    const s = await shop(owner);
    for (const role of ['anon', 'authenticated']) {
      expect(await as(role, ERASE, [s, '2348031110005'])).toMatchObject({ ok: false, code: '42501' });
    }
    const [d] = await q(`SELECT prosecdef, proconfig, proowner::regrole::text AS owner,
        (SELECT array_agg(e ORDER BY e) FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
           || ':' || a.privilege_type AS e FROM aclexplode(proacl) a) x) AS acl
      FROM pg_proc WHERE oid = 'public.svc_erase_scan_to_pay_contacts(uuid,text)'::regprocedure`);
    // Supabase applies migrations as postgres, and so do CI and this test's database.
    expect(d).toEqual({ prosecdef: false, proconfig: ['search_path=""'], owner: 'postgres', acl: ['postgres:EXECUTE', 'service_role:EXECUTE'] });
  });

  describe('"Ask to wait": a confirmation in flight (Owner 2027-01-01)', () => {
    const inFlight = (biz: string, digits: string) => scanToPayConfirmationInFlight(supabaseOverPg(pool), biz, digits);
    const manifest = (paymentId: string) => q(`INSERT INTO public.payment_terminal_manifests (payment_id, initialization_state, expected_effect_count,
      expected_semantic_hash, initialized_at) VALUES ($1, 'initialized', 4, 'test', now())`, [paymentId]);

    it('refuses while a succeeded payment has a manifest but is neither sent nor ended', async () => {
      const s = await shop(owner);
      const p = await pay(s, { phone: '+2348031120001', status: 'success' });
      expect(await inFlight(s, '2348031120001')).toBe(false); // no manifest yet: the erase is safe
      await manifest(p);
      expect(await inFlight(s, '2348031120001')).toBe(true);
      const stored = await pay(s, { phone: '2348031120002', status: 'success' }); // stored without "+"
      await manifest(stored);
      expect(await inFlight(s, '2348031120002')).toBe(true);
    });

    it('allows the delete once the confirmation has been sent', async () => {
      const s = await shop(owner);
      const p = await pay(s, { phone: '+2348031120003', status: 'success' });
      await manifest(p);
      await q(`UPDATE public.payments SET confirmation_sent_at = now() WHERE id = $1`, [p]);
      expect(await inFlight(s, '2348031120003')).toBe(false);
    });

    it('allows the delete once a terminal reason is set', async () => {
      const s = await shop(owner);
      const p = await pay(s, { phone: '+2348031120004', status: 'success' });
      await manifest(p);
      await q(`UPDATE public.payments SET confirmation_terminal_reason = 'not_deliverable' WHERE id = $1`, [p]);
      expect(await inFlight(s, '2348031120004')).toBe(false);
    });

    it('finds the in-flight payment past the first page of unconfirmed payments', async () => {
      const s = await shop(owner);
      const phone = '+2348031120006';
      // More unconfirmed payments than one page, all with ids below the in-flight one.
      await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, metadata)
        SELECT ('00000000-' || substr($1::text, 1, 4) || '-4000-8000-' || lpad(g::text, 12, '0'))::uuid, $1::uuid, 100, 'NGN', 'paystack', 'm722-page-' || $1::text || '-' || g, 'pending',
          jsonb_build_object('payment_link_id', gen_random_uuid(), 'customer_phone', $2::text)
        FROM generate_series(1, $3::int) g`, [s, phone, PAGE * 2 + 5]);
      const p = await pay(s, { phone, status: 'success' });
      expect(p > `00000000-${s.slice(0, 4)}-4000-8000-999999999999`).toBe(true);
      expect(await inFlight(s, '2348031120006')).toBe(false);
      await manifest(p);
      expect(await inFlight(s, '2348031120006')).toBe(true);
    });

    it('refuses while a claim is under 5 minutes old with no manifest yet; a claim older than 5 minutes does not', async () => {
      const s = await shop(owner);
      const p = await pay(s, { phone: '+2348031120007', status: 'success' });
      await q(`UPDATE public.payments SET confirmation_processing_at = now() - interval '1 minute' WHERE id = $1`, [p]);
      expect(await inFlight(s, '2348031120007')).toBe(true);
      await q(`UPDATE public.payments SET confirmation_processing_at = now() - interval '6 minutes' WHERE id = $1`, [p]);
      expect(await inFlight(s, '2348031120007')).toBe(false);
    });

    it('ignores another shop, another customer and a non-Scan-to-Pay payment', async () => {
      const s = await shop(owner), other = await shop(owner);
      for (const p of [
        await pay(other, { phone: '+2348031120005', status: 'success' }),
        await pay(s, { phone: '+2348031120009', status: 'success' }),
        await pay(s, { phone: '+2348031120005', status: 'success', link: false }),
      ]) await manifest(p);
      expect(await inFlight(s, '2348031120005')).toBe(false);
    });
  });

  describe('M722 itself asks to wait: lock, re-check, then erase (Owner 2027-01-01, #1780)', () => {
    const inFlightManifest = (paymentId: string) => q(`INSERT INTO public.payment_terminal_manifests (payment_id, initialization_state,
      expected_effect_count, expected_semantic_hash, initialized_at) VALUES ($1, 'initialized', 4, 'test', now())`, [paymentId]);
    const contactKeys = async (id: string) => { const m = (await row(id)).metadata; return CONTACT.filter((k) => k in m); };

    it('refuses with 55006, changing none of the customer\'s payments, while one has a manifest and is neither sent nor ended', async () => {
      const s = await shop(owner);
      const a = await pay(s, { phone: '+2348031130001', status: 'success' });
      const b = await pay(s, { phone: '2348031130001' });
      await inFlightManifest(a);
      const out = await as('service_role', ERASE, [s, '2348031130001']);
      expect(out).toMatchObject({ ok: false, code: '55006' });
      expect(await contactKeys(a)).toEqual(CONTACT);
      expect(await contactKeys(b)).toEqual(CONTACT);
    });

    it('refuses while a confirmation claim is under 5 minutes old and has no manifest yet; erases once the claim is older', async () => {
      const s = await shop(owner);
      const p = await pay(s, { phone: '+2348031130002', status: 'success' });
      await q(`UPDATE public.payments SET confirmation_processing_at = now() - interval '1 minute', confirmation_claim_token = gen_random_uuid() WHERE id = $1`, [p]);
      expect(await as('service_role', ERASE, [s, '2348031130002'])).toMatchObject({ ok: false, code: '55006' });
      expect(await contactKeys(p)).toEqual(CONTACT);
      await q(`UPDATE public.payments SET confirmation_processing_at = now() - interval '6 minutes' WHERE id = $1`, [p]);
      expect(await erase(s, '2348031130002')).toBe(1);
      expect(await contactKeys(p)).toEqual([]);
    });

    it('erases once the confirmation has been sent, or once a terminal reason is set', async () => {
      const s = await shop(owner);
      const sent = await pay(s, { phone: '+2348031130003', status: 'success' });
      const ended = await pay(s, { phone: '+2348031130003', status: 'success' });
      await inFlightManifest(sent); await inFlightManifest(ended);
      await q(`UPDATE public.payments SET confirmation_sent_at = now() WHERE id = $1`, [sent]);
      await q(`UPDATE public.payments SET confirmation_terminal_reason = 'not_deliverable' WHERE id = $1`, [ended]);
      expect(await erase(s, '2348031130003')).toBe(2);
    });

    it('waits for a confirmation holding the payment row, then refuses once it has written its manifest', async () => {
      const s = await shop(owner);
      const p = await pay(s, { phone: '+2348031130004', status: 'success' });
      // A confirmation worker: it locks the payment row as claim_payment_confirmation and
      // initialize_terminal_effects do, and writes its manifest before committing.
      const worker = await pool.connect();
      try {
        await worker.query('BEGIN');
        await worker.query(`SELECT 1 FROM public.payments WHERE id = $1 FOR UPDATE`, [p]);
        const erasing = as('service_role', ERASE, [s, '2348031130004']);
        await new Promise((r) => setTimeout(r, 300)); // the erase is now waiting on the row lock
        await worker.query(`INSERT INTO public.payment_terminal_manifests (payment_id, initialization_state, expected_effect_count,
          expected_semantic_hash, initialized_at) VALUES ($1, 'initialized', 4, 'test', now())`, [p]);
        await worker.query('COMMIT');
        expect(await erasing).toMatchObject({ ok: false, code: '55006' });
      } finally { worker.release(); }
      expect(await contactKeys(p)).toEqual(CONTACT);
    });

    it('never erases a matching payment created (and claimed) after its lock; a later run clears it once confirmed', async () => {
      const s = await shop(owner);
      const p1 = await pay(s, { phone: '+2348031130005', status: 'success' });
      const p2 = randomUUID();
      const worker = await pool.connect();
      try {
        await worker.query('BEGIN');
        await worker.query(`SELECT 1 FROM public.payments WHERE id = $1 FOR UPDATE`, [p1]);
        const erasing = as('service_role', ERASE, [s, '2348031130005']);
        await new Promise((r) => setTimeout(r, 300)); // the erase's lock scan is waiting on p1
        await worker.query(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, metadata,
          confirmation_processing_at, confirmation_claim_token)
          VALUES ($1::uuid, $2, 100, 'NGN', 'paystack', 'm722-late-' || $1::text, 'success', $3::jsonb, now(), gen_random_uuid())`,
        [p2, s, JSON.stringify({ payment_link_id: randomUUID(), customer_name: 'Ada Test', customer_phone: '+2348031130005', customer_email: 'ada@example.test' })]);
        await worker.query('COMMIT');
        expect(await erasing).toMatchObject({ ok: true, rows: [{ n: 1 }] });
      } finally { worker.release(); }
      expect(await contactKeys(p1)).toEqual([]);
      expect(await contactKeys(p2)).toEqual(CONTACT); // created after the lock, and mid-confirmation
      expect(await as('service_role', ERASE, [s, '2348031130005'])).toMatchObject({ ok: false, code: '55006' });
      await q(`UPDATE public.payments SET confirmation_sent_at = now() WHERE id = $1`, [p2]);
      expect(await erase(s, '2348031130005')).toBe(1);
      expect(await contactKeys(p2)).toEqual([]);
    });
  });

  it('the rollback drops the function; re-applying M722 restores it (run last)', async () => {
    psqlFile('docs/ops/722-scan-to-pay-contact-erase-rollback.sql');
    psqlFile('docs/ops/722-scan-to-pay-contact-erase-rollback.sql');
    expect((await q(`SELECT to_regprocedure('public.svc_erase_scan_to_pay_contacts(uuid,text)') AS f`))[0].f).toBeNull();
    psqlFile('supabase/migrations/722_scan_to_pay_contact_erase.sql');
    const s = await shop(owner);
    const p = await pay(s, { phone: '+2348031110006' });
    expect(await erase(s, '2348031110006')).toBe(1);
    expect((await row(p)).metadata).not.toHaveProperty('customer_email');
  });
});
