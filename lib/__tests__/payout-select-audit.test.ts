import { describe, it, expect } from 'vitest';
/**
 * Payout figure source audit (refund fix PR 4, one sum).
 *
 * Before PR 4 every payout route read platform_fees money columns and added
 * them up in the app (computePlatformHeldTotals), so this test pinned the
 * columns each route selected. That subject no longer exists: every payout
 * figure now comes from the database (private.payout_figures through
 * public.svc_payout_figures, reached via lib/payouts/one-sum.ts), so the same
 * guarantee ("payout amounts are never computed from an incomplete fee row
 * read") is now pinned as:
 *
 *   1. each payout route takes its figures from lib/payouts/one-sum
 *      (payoutFigures), never from computePlatformHeldTotals;
 *   2. no payout route selects platform_fees money columns
 *      (transaction_amount, fee_total, gateway_fee, waived) to add up itself;
 *   3. the only shared platform_fees read (heldSaleCurrencies) keeps the
 *      custody classification fail-closed: it reads Waaiio-held rows only
 *      (is_direct_transfer = false), and payoutFigures calls
 *      svc_payout_figures.
 *
 * This test reads each route as source text and fails immediately if a route
 * goes back to summing fee rows in the app.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '../..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf-8');

/** Every `.from('platform_fees')` block's first `.select(...)` argument (string or not). */
function platformFeesSelects(src: string): string[] {
  const results: string[] = [];
  const re = /\.from\('platform_fees'\)\s*\.select\(([^)]*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) results.push(m[1]);
  return results;
}

const PAYOUT_ROUTES: Array<{ file: string; desc: string }> = [
  { file: 'app/api/admin/payouts/generate/route.ts', desc: 'admin payout generate' },
  { file: 'app/api/cron/auto-payout/route.ts', desc: 'cron auto-payout' },
  { file: 'app/api/admin/payouts/[id]/approve/route.ts', desc: 'admin payout approve (balance verification)' },
  { file: 'app/api/payouts/balance/route.ts', desc: 'merchant payout balance' },
  { file: 'app/api/cron/payout-nudge/route.ts', desc: 'cron payout nudge' },
];

const MONEY_COLUMNS = ['transaction_amount', 'fee_total', 'gateway_fee', 'waived'];

describe('payout figures come from the one sum, not an app-side platform_fees sum', () => {
  for (const { file, desc } of PAYOUT_ROUTES) {
    it(`${desc}: figures from payoutFigures (lib/payouts/one-sum), no app-side fee sum`, () => {
      const src = read(file);
      expect(src).toMatch(/from '@\/lib\/payouts\/one-sum'/);
      expect(src).toMatch(/\bpayoutFigures\(/);
      expect(src).not.toMatch(/computePlatformHeldTotals/);

      for (const select of platformFeesSelects(src)) {
        for (const column of MONEY_COLUMNS) {
          expect(select, `${file}: platform_fees select reads money column '${column}': ${select}`).not.toContain(column);
        }
      }
    });
  }

  it('one-sum: figures come from svc_payout_figures and held sales are Waaiio-held rows only', () => {
    const src = read('lib/payouts/one-sum.ts');
    expect(src).toContain("service.rpc('svc_payout_figures'");
    expect(src).not.toMatch(/computePlatformHeldTotals/);
    const feeReads = platformFeesSelects(src);
    expect(feeReads).toEqual(["'payment_id, created_at'"]);
    // Custody stays fail-closed: only rows explicitly not a direct transfer count as held.
    expect(src).toMatch(/\.from\('platform_fees'\)[\s\S]{0,200}\.eq\('is_direct_transfer', false\)/);
  });
});
