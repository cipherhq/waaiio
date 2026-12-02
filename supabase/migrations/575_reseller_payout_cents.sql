-- ═══════════════════════════════════════════════════════
-- Migration 575: reseller payout amounts keep cents (numeric(20,2))
--
-- Why (#1108 follow-up, PR #1244): reseller commission is rounded to the cent
-- (Owner 2026-11-18), and platform_fees.reseller_commission is already
-- numeric(20,2) (M529). reseller_payouts still stores its money in INTEGER
-- (M207), so a payout period whose commission total has cents (e.g. 2.02) is
-- rejected by the database and the payout cannot be created. Same change as
-- M529 made for platform_fees: whole numbers keep their value exactly.
--
-- What it changes, on public.reseller_payouts only:
--   gross_commission, holdback, deductions, net_amount: INTEGER -> numeric(20,2)
--   (NOT NULL and DEFAULT 0 are kept).
--
-- Not changed: rows' values, other columns, constraints (including the
-- one-payout-per-period UNIQUE and exclusion constraints), RLS, grants,
-- triggers, functions. mark_reseller_payout_paid (M311) already uses numeric
-- variables and is not replaced. One payout per currency is a later migration.
--
-- At apply the table is rewritten under ACCESS EXCLUSIVE; it is small
-- (staging: 0 rows). Forward-only; can be applied before or after the app.
-- Idempotent: re-running on numeric(20,2) columns is a no-op. Ends with a
-- self-check that raises, and so undoes the whole file, if the result is not
-- exactly this. No BEGIN/COMMIT: applied as one whole-file statement.
-- ═══════════════════════════════════════════════════════

ALTER TABLE public.reseller_payouts
  ALTER COLUMN gross_commission TYPE numeric(20,2) USING gross_commission::numeric(20,2),
  ALTER COLUMN holdback TYPE numeric(20,2) USING holdback::numeric(20,2),
  ALTER COLUMN deductions TYPE numeric(20,2) USING deductions::numeric(20,2),
  ALTER COLUMN net_amount TYPE numeric(20,2) USING net_amount::numeric(20,2);

-- ── Self-check ────────────────────────────────────────────────────────────
DO $$
DECLARE
  col text;
  ok boolean;
BEGIN
  FOREACH col IN ARRAY ARRAY['gross_commission', 'holdback', 'deductions', 'net_amount'] LOOP
    SELECT format_type(a.atttypid, a.atttypmod) = 'numeric(20,2)'
           AND a.attnotnull
           AND pg_get_expr(d.adbin, d.adrelid) = '0'
      INTO ok
      FROM pg_attribute a
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = 'public.reseller_payouts'::regclass
       AND a.attname = col
       AND NOT a.attisdropped;
    IF ok IS NOT TRUE THEN
      RAISE EXCEPTION 'M575 self-check: reseller_payouts.% is not numeric(20,2) NOT NULL DEFAULT 0', col;
    END IF;
  END LOOP;
END $$;
