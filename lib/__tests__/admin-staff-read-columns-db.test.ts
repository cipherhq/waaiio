/**
 * Admin redesign S12a/S12d: the read-only staff routes select fixed field
 * lists. A misspelt or dropped column would make PostgREST fail the whole read
 * (the page would show "Couldn't load"), so this proves, on the fully migrated
 * disposable PostgreSQL, that every listed column exists in its final state.
 * CI: the full-replay step "Admin staff read routes: fixed field lists exist"
 * (database from waaiio_release_oracle, every migration applied).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { PACKAGE_REDEMPTION_FIELDS, PAID_SUMMARY_PAYMENT_FIELDS } from '@/lib/admin-paid-summary';
import * as F from '@/lib/admin-staff-read-fields';
import { PANEL_FEE_FIELDS, PANEL_PAYMENT_INTERNAL_FIELDS, PANEL_PAYOUT_FIELDS, PANEL_REFUND_FIELDS } from '@/lib/admin-payment-panel';

const url = process.env.TEST_DATABASE_URL;
if (process.env.REQUIRE_PG_TESTS === 'true' && !url) throw new Error('Disposable PostgreSQL required');
const suite = url ? describe : describe.skip;

const FIELD_LISTS: Array<[table: string, label: string, list: string]> = [
  ['payments', 'paid summary', PAID_SUMMARY_PAYMENT_FIELDS],
  ['package_redemptions', 'paid summary', PACKAGE_REDEMPTION_FIELDS],
  ['bookings', 'bookings rows', F.ADMIN_BOOKING_FIELDS],
  ['reservations', 'stays rows', F.ADMIN_STAY_FIELDS],
  ['businesses', 'shop lookup', F.ADMIN_BUSINESS_LOOKUP_FIELDS],
  ['profiles', 'customer lookup', F.ADMIN_PROFILE_LOOKUP_FIELDS],
  ['services', 'service lookup', F.ADMIN_SERVICE_LOOKUP_FIELDS],
  ['countries', 'currency lookup', F.ADMIN_COUNTRY_LOOKUP_FIELDS],
  ['businesses', 'accounts rows', F.ADMIN_ACCOUNT_FIELDS],
  ['payments', 'account totals', F.ADMIN_ACCOUNT_PAYMENT_TOTAL_FIELDS],
  ['platform_fees', 'account fee totals', F.ADMIN_ACCOUNT_FEE_TOTAL_FIELDS],
  ['payments', 'payments list', F.ADMIN_PAYMENT_LIST_FIELDS],
  ['payments', 'payment detail', F.ADMIN_PAYMENT_DETAIL_FIELDS],
  ['bookings', 'payment link: booking', F.ADMIN_PAYMENT_LINK_BOOKING_FIELDS],
  ['reservations', 'payment link: stay', F.ADMIN_PAYMENT_LINK_STAY_FIELDS],
  ['orders', 'payment link: order', F.ADMIN_PAYMENT_LINK_ORDER_FIELDS],
  ['profiles', 'payment customer', F.ADMIN_PAYMENT_CUSTOMER_FIELDS],
  ['refund_requests', 'refund requests (finance view)', F.ADMIN_REFUND_REQUEST_FIELDS],
  ['refunds', 'refunds waiting for approval', F.ADMIN_WAITING_REFUND_FIELDS],
  // Step 6 PR-5b: the payment panel's reads (lib/admin-payment-panel.ts).
  ['platform_fees', 'payment panel: fee row', PANEL_FEE_FIELDS],
  ['payments', 'payment panel: server-only payment read', PANEL_PAYMENT_INTERNAL_FIELDS],
  ['refunds', 'payment panel: refunds', PANEL_REFUND_FIELDS],
  ['business_payouts', 'payment panel: last payout', PANEL_PAYOUT_FIELDS],
];

suite('admin staff read service — fixed field lists exist (final schema)', () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: url }); });
  afterAll(async () => { await pool?.end(); });

  for (const [table, label, list] of FIELD_LISTS) {
    it(`public.${table} has every listed column (${label})`, async () => {
      const { rows } = await pool.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
        [table],
      );
      const present = new Set(rows.map(r => r.column_name as string));
      const missing = list.split(',').filter(c => !present.has(c));
      expect(missing).toEqual([]);
    });
  }

  it("payments.status allows the two statuses the summary reads", async () => {
    const { rows } = await pool.query(
      `SELECT e.enumlabel FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typname = 'payment_status'`,
    );
    const labels = rows.map(r => r.enumlabel as string);
    expect(labels).toEqual(expect.arrayContaining(['success', 'refunded']));
  });
});
