/**
 * Subscribe Now DB Tests — M375 (#263)
 *
 * Real PostgreSQL tests for activate_paid_subscription, reconcile_paid_allowance,
 * schema extensions (pending enum, provisioning CHECK), ACL enforcement.
 *
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_test \
 *     npx vitest run lib/__tests__/subscribe-now-db.test.ts
 */
import { execSync } from 'child_process';
import { describe, it, expect, beforeAll } from 'vitest';

const dbUrl = process.env.TEST_DATABASE_URL || '';
const canRun = dbUrl.length > 0;

function psql(sql: string): string {
  return execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, {
    input: sql, encoding: 'utf-8', timeout: 30000,
  }).trim();
}
function psqlJson(sql: string): unknown { return JSON.parse(psql(sql)); }
function psqlMayFail(sql: string): string {
  try {
    return execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, {
      input: sql, encoding: 'utf-8', timeout: 30000,
    }).trim();
  } catch (e: unknown) { return (e as { stderr?: string }).stderr || String(e); }
}
function psqlCleanup(sql: string): void {
  try { execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1`, { input: sql, encoding: 'utf-8', timeout: 30000 }); }
  catch { /* best-effort */ }
}

// ── Monotonic config version counter ─────────────────────
let configOffsetMicros = 375000;

function nextConfigTimestamp(): string {
  configOffsetMicros -= 1000;
  return `clock_timestamp() - INTERVAL '${configOffsetMicros} microseconds'`;
}

// ── Helper: create paid test business + subscription ─────

let bizCounter = 0;

function createPaidTestBusiness(opts: {
  countryCode?: string;
  tier?: string;
  plan?: string;
  amount?: number;
  currency?: string;
  gateway?: string;
  billingInterval?: string;
  withChannel?: boolean;
} = {}): { bizId: string; subId: string; paymentId: string; channelId?: string; provRef: string } {
  bizCounter++;
  const slug = `test-sub-${bizCounter}-${Date.now()}`;
  const botCode = `TS${bizCounter}${Date.now()}`;
  const countryCode = opts.countryCode || 'NG';
  const tier = opts.tier || 'free';
  const plan = opts.plan || 'growth';
  // M418: default amount derived from canonical countries.pricing authority
  const amount = opts.amount ?? resolveCountryPriceSmallest(countryCode, plan);
  const currency = opts.currency || 'NGN';
  const gateway = opts.gateway || 'paystack';
  const billingInterval = opts.billingInterval || 'month';

  const ownerId = psql(`SELECT gen_random_uuid();`);
  psql(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ('${ownerId}', 'test-m375-${bizCounter}-${Date.now()}@test.com', '{}') ON CONFLICT (id) DO NOTHING;`);
  psql(`INSERT INTO public.profiles (id, first_name, last_name, role) VALUES ('${ownerId}', 'Test', 'User', 'restaurant_owner') ON CONFLICT (id) DO NOTHING;`);

  // #266: active + shared requires assigned_channel_id (chk_shared_requires_channel)
  const sharedChId = psql(`
    INSERT INTO public.whatsapp_channels (phone_number, phone_number_id, country_code, channel_type, is_active, provider)
    VALUES ('test-sub-${bizCounter}', 'pnid-sub-${bizCounter}', '${countryCode}', 'shared', true, 'meta_cloud')
    RETURNING id;
  `);
  const bizId = psql(`
    INSERT INTO public.businesses (
      owner_id, name, slug, bot_code, city, address, phone, category,
      country_code, wa_method, subscription_tier, status, assigned_channel_id
    ) VALUES ('${ownerId}', 'Test Sub Biz ${bizCounter}', '${slug}', '${botCode}',
      'Test City', '123 Test St', '+1234567890', 'restaurant',
      '${countryCode}', 'shared', '${tier}', 'active', '${sharedChId}')
    RETURNING id;
  `);

  let channelId: string | undefined;
  if (opts.withChannel) {
    channelId = psql(`
      INSERT INTO public.whatsapp_channels (
        business_id, provider, channel_type, phone_number_id, waba_id,
        phone_number, display_name, country_code, connection_method,
        connection_status, is_active
      ) VALUES ('${bizId}', 'meta_cloud', 'dedicated', 'pnid-m375-${bizCounter}', 'waba-test',
        '+2${Date.now()}${bizCounter}', 'Test Channel', '${countryCode}', 'transfer', 'active', true)
      RETURNING id;
    `);
    psql(`UPDATE public.businesses SET whatsapp_channel_id = '${channelId}', wa_method = 'transfer' WHERE id = '${bizId}'`);
  }

  // subscription.amount is in MAJOR units (matching production: Math.round(amountSmallest / 100))
  // payment.amount is in MINOR/smallest units
  const subAmountMajor = Math.round(amount / 100);
  const subId = psql(`
    INSERT INTO public.subscriptions (
      business_id, plan, status, amount, currency, gateway, billing_interval,
      current_period_start, current_period_end
    ) VALUES (
      '${bizId}', '${plan}', 'pending', ${subAmountMajor}, '${currency}', '${gateway}', '${billingInterval}',
      NOW(), NOW() + INTERVAL '30 days'
    ) RETURNING id;
  `);

  // Persist canonical payment evidence with pinned config version
  const configId = psql(`SELECT id FROM public.platform_config_versions ORDER BY effective_from DESC LIMIT 1`);
  const provRef = `prov-${bizCounter}-${Date.now()}`;
  const paymentId = psql(`
    INSERT INTO public.subscription_payments (
      business_id, subscription_id, amount, currency, gateway, gateway_reference,
      plan, action, status, config_version_id, provider_reference, period_start, period_end,
      billing_interval
    ) VALUES (
      '${bizId}', '${subId}', ${amount}, '${currency}', '${gateway}', 'ref-${bizCounter}',
      '${plan}', 'upgrade', 'success', ${configId ? `'${configId}'` : 'NULL'}, '${provRef}',
      NOW(), NOW() + INTERVAL '30 days', '${billingInterval}'
    ) RETURNING id;
  `);

  return { bizId, subId, paymentId, channelId, provRef };
}

// ── Config helper ────────────────────────────────────────

const PAID_CONFIG = {
  messaging_financial_gate: true,
  pricing_tiers: {
    free: { price: 0 },
    growth: { price: 50 },
    business: { price: 150 },
  },
  subscription_included_minor_by_tier_currency: {
    growth: { NGN: 100000, USD: 1000 },
    business: { NGN: 250000, USD: 2500 },
  },
  messaging_pricing: {
    NGN: { rates: { NG: { utility: 100 } } },
    USD: { rates: { US: { utility: 10 } } },
  },
  trial_credit_minor_by_currency: { NGN: 50000, USD: 500 },
  trial_days: 30,
};

function ensurePaidConfig(): string {
  const ts = nextConfigTimestamp();
  return psql(`
    INSERT INTO public.platform_config_versions (id, config_snapshot, effective_from, created_at)
    VALUES (gen_random_uuid(), '${JSON.stringify(PAID_CONFIG).replace(/'/g, "''")}'::jsonb, ${ts}, NOW())
    RETURNING id;
  `);
}

/**
 * M418: activate_paid_subscription now reads prices from countries.pricing
 * (canonical pricing authority) instead of config_snapshot.pricing_tiers.
 * Resolve the actual country price to use as the test payment amount.
 */
function resolveCountryPriceSmallest(countryCode: string, plan: string): number {
  const raw = psql(`
    SELECT COALESCE((pricing -> '${plan}' ->> 'price')::numeric, 0) FROM public.countries WHERE code = '${countryCode}'
  `);
  const val = parseFloat(raw);
  // Fall back to 5000 for plans that don't exist in country pricing (e.g. 'enterprise')
  return isNaN(val) || val <= 0 ? 5000 : Math.round(val * 100);
}

// ── Cleanup ─────────────────────────────────────────
function cleanup(bizId: string) {
  // Delete allowance events first (FK to messaging_allowances)
  psqlCleanup(`DELETE FROM public.messaging_allowance_events WHERE allowance_id IN (SELECT id FROM public.messaging_allowances WHERE business_id = '${bizId}')`);
  psqlCleanup(`DELETE FROM public.messaging_allowances WHERE business_id = '${bizId}'`);
  psqlCleanup(`DELETE FROM public.alerts WHERE business_id = '${bizId}'`);
}

// ══════════════════════════════════════════════════════════
// Tests: activate_paid_subscription
// ══════════════════════════════════════════════════════════

describe.skipIf(!canRun)('activate_paid_subscription', () => {
  beforeAll(() => {
    ensurePaidConfig();
  });

  it('1. with READY channel → tier + allowance granted', () => {
    const { bizId, subId, paymentId } = createPaidTestBusiness({ withChannel: true });
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: true, allowance_granted: true, amount_minor: 100000, currency_code: 'NGN' });

      // Verify tier was upgraded
      const tier = psql(`SELECT subscription_tier FROM public.businesses WHERE id = '${bizId}'`);
      expect(tier).toBe('growth');

      // Verify subscription is active
      const status = psql(`SELECT status FROM public.subscriptions WHERE id = '${subId}'`);
      expect(status).toBe('active');

      // Verify allowance exists
      const grantCount = psql(`
        SELECT count(*) FROM public.messaging_allowances
        WHERE business_id = '${bizId}' AND type = 'subscription_included'
      `);
      expect(parseInt(grantCount)).toBe(1);
    } finally {
      cleanup(bizId);
    }
  });

  it('2. without channel → tier updated, allowance pending (channel_not_ready)', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: false });
    // Set wa_method to transfer so shared fallback doesn't apply
    psql(`UPDATE public.businesses SET wa_method = 'transfer' WHERE id = '${bizId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: true, allowance_granted: false, reason: 'channel_not_ready' });

      // Tier should still be upgraded
      const tier = psql(`SELECT subscription_tier FROM public.businesses WHERE id = '${bizId}'`);
      expect(tier).toBe('growth');
    } finally {
      cleanup(bizId);
    }
  });

  it('3. is idempotent', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    try {
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: true, idempotent: true });
    } finally {
      cleanup(bizId);
    }
  });

  it('4. with invalid plan → rejected', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ plan: 'enterprise' });
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'invalid_plan' });
    } finally {
      cleanup(bizId);
    }
  });

  it('7. duplicate activation → no double allowance (source_ref idempotency)', () => {
    const { bizId, subId, paymentId } = createPaidTestBusiness({ withChannel: true });
    try {
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);
      // Force subscription back to pending to retry
      psql(`UPDATE public.subscriptions SET status = 'pending' WHERE id = '${subId}'`);
      psql(`UPDATE public.businesses SET subscription_tier = 'free' WHERE id = '${bizId}'`);
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);

      const grantCount = psql(`
        SELECT count(*) FROM public.messaging_allowances
        WHERE business_id = '${bizId}' AND type = 'subscription_included'
      `);
      expect(parseInt(grantCount)).toBe(1);
    } finally {
      cleanup(bizId);
    }
  });

  it('8. no_payment_evidence → rejected (unknown payment ID)', () => {
    const fakeId = psql(`SELECT gen_random_uuid()`);
    const result = psqlJson(`SELECT public.activate_paid_subscription('${fakeId}') AS r`) as Record<string, unknown>;
    expect(result).toMatchObject({ activated: false, reason: 'no_payment_evidence' });
  });

  it('9. missing allowance config → entitlement active, allowance pending + alert', () => {
    // Insert config WITH pricing_tiers (passes amount validation) but WITHOUT
    // subscription_included_minor_by_tier_currency (hits allowance config gap)
    const gapTs = nextConfigTimestamp();
    const gapConfigId = psql(`
      INSERT INTO public.platform_config_versions (id, config_snapshot, effective_from, created_at)
      VALUES (gen_random_uuid(), '${JSON.stringify({
        messaging_financial_gate: true,
        pricing_tiers: { free: { price: 0 }, growth: { price: 50 }, business: { price: 150 } },
        messaging_pricing: { NGN: { rates: { NG: { utility: 100 } } } },
        trial_days: 30,
        trial_credit_minor_by_currency: { NGN: 50000 },
      }).replace(/'/g, "''")}'::jsonb, ${gapTs}, NOW())
      RETURNING id;
    `);

    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: true, allowance_granted: false, reason: 'missing_allowance_config' });

      // Verify alert was created
      const alertCount = psql(`
        SELECT count(*) FROM public.alerts
        WHERE business_id = '${bizId}' AND type = 'subscription_allowance_pending'
      `);
      expect(parseInt(alertCount)).toBe(1);
    } finally {
      cleanup(bizId);
      ensurePaidConfig(); // restore good config
    }
  });
});

// ══════════════════════════════════════════════════════════
// Tests: reconcile_paid_allowance
// ══════════════════════════════════════════════════════════

describe.skipIf(!canRun)('reconcile_paid_allowance', () => {
  beforeAll(() => {
    ensurePaidConfig();
  });

  it('5. after channel READY → exactly one allowance', () => {
    // Create without channel, activate (pending allowance), then add channel and reconcile
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: false });
    psql(`UPDATE public.businesses SET wa_method = 'transfer' WHERE id = '${bizId}'`);
    try {
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);

      // Add READY channel
      const channelId = psql(`
        INSERT INTO public.whatsapp_channels (
          business_id, provider, channel_type, phone_number_id, waba_id,
          phone_number, display_name, country_code, connection_method,
          connection_status, is_active
        ) VALUES ('${bizId}', 'meta_cloud', 'dedicated', 'pnid-m375-recon-${Date.now()}', 'waba-test',
          '+3${Date.now()}', 'Recon Channel', 'NG', 'transfer', 'active', true)
        RETURNING id;
      `);
      psql(`UPDATE public.businesses SET whatsapp_channel_id = '${channelId}' WHERE id = '${bizId}'`);

      const result = psqlJson(`SELECT public.reconcile_paid_allowance('${bizId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ reconciled: true, amount_minor: 100000, currency_code: 'NGN' });

      const grantCount = psql(`
        SELECT count(*) FROM public.messaging_allowances
        WHERE business_id = '${bizId}' AND type = 'subscription_included'
      `);
      expect(parseInt(grantCount)).toBe(1);
    } finally {
      cleanup(bizId);
    }
  });

  it('6. is idempotent', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    try {
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);
      const result = psqlJson(`SELECT public.reconcile_paid_allowance('${bizId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ reconciled: true, idempotent: true });
    } finally {
      cleanup(bizId);
    }
  });

  it('10. not_paid_tier → rejected', () => {
    // createPaidTestBusiness defaults to free tier — no subscription activation needed
    const { bizId } = createPaidTestBusiness({ tier: 'free' });
    try {
      const result = psqlJson(`SELECT public.reconcile_paid_allowance('${bizId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ reconciled: false, reason: 'not_paid_tier' });
    } finally {
      cleanup(bizId);
    }
  });
});

// ══════════════════════════════════════════════════════════
// Tests: ACL enforcement
// ══════════════════════════════════════════════════════════

describe.skipIf(!canRun)('ACL enforcement', () => {
  it('11. anon cannot call activate_paid_subscription', () => {
    const fakeId = psql(`SELECT gen_random_uuid()`);
    const result = psqlMayFail(`
      SET ROLE anon;
      SELECT public.activate_paid_subscription('${fakeId}');
      RESET ROLE;
    `);
    expect(result).toMatch(/permission denied/i);
  });

  it('12. authenticated cannot call activate_paid_subscription', () => {
    const fakeId = psql(`SELECT gen_random_uuid()`);
    const result = psqlMayFail(`
      SET ROLE authenticated;
      SELECT public.activate_paid_subscription('${fakeId}');
      RESET ROLE;
    `);
    expect(result).toMatch(/permission denied/i);
  });

  it('13. anon cannot call reconcile_paid_allowance', () => {
    const fakeId = psql(`SELECT gen_random_uuid()`);
    const result = psqlMayFail(`
      SET ROLE anon;
      SELECT public.reconcile_paid_allowance('${fakeId}');
      RESET ROLE;
    `);
    expect(result).toMatch(/permission denied/i);
  });
});

// ══════════════════════════════════════════════════════════
// Tests: Schema verification
// ══════════════════════════════════════════════════════════

describe.skipIf(!canRun)('schema verification', () => {
  it('14. RPCs are SECURITY DEFINER', () => {
    const activateDef = psql(`
      SELECT prosecdef::text FROM pg_proc WHERE proname = 'activate_paid_subscription'
    `);
    expect(activateDef).toBe('true');

    const reconcileDef = psql(`
      SELECT prosecdef::text FROM pg_proc WHERE proname = 'reconcile_paid_allowance'
    `);
    expect(reconcileDef).toBe('true');
  });

  it('15. provisioning in connection_status CHECK', () => {
    const checkClause = psql(`
      SELECT check_clause FROM information_schema.check_constraints
      WHERE constraint_name = 'whatsapp_channels_connection_status_check'
    `);
    expect(checkClause).toMatch(/provisioning/);
  });

  it('16. pending in subscription_status enum', () => {
    const cnt = psql(`
      SELECT count(*) FROM pg_enum
      WHERE enumlabel = 'pending'
        AND enumtypid = 'subscription_status'::regtype
    `);
    expect(parseInt(cnt)).toBeGreaterThanOrEqual(1);
  });
});

// ══════════════════════════════════════════════════════════
// Adversarial proofs (blockers 1-6)
// ══════════════════════════════════════════════════════════

describe.skipIf(!canRun)('adversarial authority proofs', () => {
  beforeAll(() => { ensurePaidConfig(); });

  it('17. activation with unknown payment ID → rejected', () => {
    const fakePaymentId = psql(`SELECT gen_random_uuid()`);
    const result = psqlJson(`SELECT public.activate_paid_subscription('${fakePaymentId}') AS r`) as Record<string, unknown>;
    expect(result).toMatchObject({ activated: false, reason: 'no_payment_evidence' });
  });

  it('18. amount mismatch → rejected, tier unchanged', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    // Tamper payment amount to mismatch config pricing_tiers.growth.price (5000)
    psql(`UPDATE public.subscription_payments SET amount = 999999 WHERE id = '${paymentId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'amount_mismatch' });
      // Verify no tier mutation
      const tier = psql(`SELECT subscription_tier FROM public.businesses WHERE id = '${bizId}'`);
      expect(tier).toBe('free');
    } finally { cleanup(bizId); }
  });

  it('19. stable provider_reference-based replay → same source_ref', () => {
    const { bizId, paymentId, provRef } = createPaidTestBusiness({ withChannel: true });
    try {
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);
      // Check the allowance source_ref uses provider_reference
      const sourceRef = psql(`
        SELECT source_ref FROM public.messaging_allowances
        WHERE business_id = '${bizId}' AND type = 'subscription_included'
      `);
      expect(sourceRef).toContain(provRef);
      expect(sourceRef).toContain('sub:');
    } finally { cleanup(bizId); }
  });

  it('20. same payment replay cannot create second allowance', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    try {
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);
      // Replay — should be idempotent
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: true, idempotent: true });
      // Exactly one allowance
      const cnt = psql(`
        SELECT count(*) FROM public.messaging_allowances
        WHERE business_id = '${bizId}' AND type = 'subscription_included'
      `);
      expect(parseInt(cnt)).toBe(1);
    } finally { cleanup(bizId); }
  });

  it('21. config v1 pinned payment still uses v1 after v2 effective', () => {
    // Create business + payment pinned to current config (v1)
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    try {
      // Insert a new config version (v2) with different allowance amount
      const v2Config = { ...PAID_CONFIG, subscription_included_minor_by_tier_currency: { growth: { NGN: 999999, USD: 9999 }, business: { NGN: 999999, USD: 9999 } } };
      const ts = nextConfigTimestamp();
      psql(`
        INSERT INTO public.platform_config_versions (id, config_snapshot, effective_from, created_at)
        VALUES (gen_random_uuid(), '${JSON.stringify(v2Config).replace(/'/g, "''")}'::jsonb, ${ts}, NOW())
      `);
      // Activate — should use v1 (pinned on payment), not v2
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);
      const allowanceAmount = psql(`
        SELECT amount_minor FROM public.messaging_allowances
        WHERE business_id = '${bizId}' AND type = 'subscription_included'
      `);
      // v1 has NGN=100000, v2 has NGN=999999
      expect(parseInt(allowanceAmount)).toBe(100000);
      // Restore good config as latest
      ensurePaidConfig();
    } finally { cleanup(bizId); }
  });

  it('22. missing config_version_id on payment → rejected', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    psql(`UPDATE public.subscription_payments SET config_version_id = NULL WHERE id = '${paymentId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'missing_config_provenance' });
      const tier = psql(`SELECT subscription_tier FROM public.businesses WHERE id = '${bizId}'`);
      expect(tier).toBe('free');
    } finally { cleanup(bizId); }
  });

  it('23. currency mismatch → rejected', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    // Change payment currency to one that doesn't match business country
    psql(`UPDATE public.subscription_payments SET currency = 'EUR' WHERE id = '${paymentId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'currency_mismatch' });
    } finally { cleanup(bizId); }
  });

  it('24. renewal with new payment evidence → new period allowance', () => {
    const { bizId, subId, paymentId } = createPaidTestBusiness({ withChannel: true });
    try {
      // First activation
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);
      const cnt1 = psql(`SELECT count(*) FROM public.messaging_allowances WHERE business_id = '${bizId}' AND type = 'subscription_included'`);
      expect(parseInt(cnt1)).toBe(1);

      // Simulate renewal: insert new payment evidence with different provider_reference
      const configId = psql(`SELECT id FROM public.platform_config_versions ORDER BY effective_from DESC LIMIT 1`);
      const renewalPaymentId = psql(`
        INSERT INTO public.subscription_payments (
          business_id, subscription_id, amount, currency, gateway, gateway_reference,
          plan, action, status, config_version_id, provider_reference, period_start, period_end,
          billing_interval
        ) VALUES (
          '${bizId}', '${subId}', ${resolveCountryPriceSmallest('NG', 'growth')}, 'NGN', 'paystack', 'renewal-ref-${Date.now()}',
          'growth', 'renewal', 'success', '${configId}', 'renewal-prov-${Date.now()}',
          NOW() + INTERVAL '30 days', NOW() + INTERVAL '60 days', 'month'
        ) RETURNING id;
      `);

      // Re-activate with new payment evidence
      const result = psqlJson(`SELECT public.activate_paid_subscription('${renewalPaymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: true });

      // Should have 2 allowances (one per period)
      const cnt2 = psql(`SELECT count(*) FROM public.messaging_allowances WHERE business_id = '${bizId}' AND type = 'subscription_included'`);
      expect(parseInt(cnt2)).toBe(2);
    } finally { cleanup(bizId); }
  });

  it('25. delayed READY reconciliation uses payment-pinned config (not current)', () => {
    // Create business without channel (delayed READY)
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: false });
    try {
      // Activate — tier set, allowance pending (no channel)
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);
      const tier = psql(`SELECT subscription_tier FROM public.businesses WHERE id = '${bizId}'`);
      expect(tier).toBe('growth');

      // Insert new config v2 with different allowance amounts
      const v2Config = { ...PAID_CONFIG, subscription_included_minor_by_tier_currency: { growth: { NGN: 999999 }, business: { NGN: 999999 } } };
      const ts = nextConfigTimestamp();
      psql(`INSERT INTO public.platform_config_versions (id, config_snapshot, effective_from, created_at) VALUES (gen_random_uuid(), '${JSON.stringify(v2Config).replace(/'/g, "''")}'::jsonb, ${ts}, NOW())`);

      // Create READY channel
      const channelId = psql(`
        INSERT INTO public.whatsapp_channels (
          business_id, provider, channel_type, phone_number_id, waba_id,
          phone_number, display_name, country_code, connection_method,
          connection_status, is_active
        ) VALUES ('${bizId}', 'meta_cloud', 'dedicated', 'pnid-delayed-${bizCounter}', 'waba-test',
          '+3${Date.now()}${bizCounter}', 'Delayed Channel', 'NG', 'transfer', 'active', true)
        RETURNING id;
      `);
      psql(`UPDATE public.businesses SET whatsapp_channel_id = '${channelId}', wa_method = 'transfer' WHERE id = '${bizId}'`);

      // Reconcile — should use pinned config v1, not current v2
      psql(`SELECT public.reconcile_paid_allowance('${bizId}')`);
      const amount = psql(`SELECT amount_minor FROM public.messaging_allowances WHERE business_id = '${bizId}' AND type = 'subscription_included'`);
      // v1 has NGN=100000, v2 has NGN=999999
      expect(parseInt(amount)).toBe(100000);

      // Restore good config
      ensurePaidConfig();
    } finally { cleanup(bizId); }
  });

  it('26. subscription_payments config/evidence columns exist', () => {
    const cnt = psql(`
      SELECT count(*) FROM information_schema.columns
      WHERE table_name = 'subscription_payments' AND column_name = 'config_version_id'
    `);
    expect(parseInt(cnt)).toBe(1);
  });

  it('27. subscription_payments.provider_reference column exists', () => {
    const cnt = psql(`
      SELECT count(*) FROM information_schema.columns
      WHERE table_name = 'subscription_payments' AND column_name = 'provider_reference'
    `);
    expect(parseInt(cnt)).toBe(1);
  });

  it('28. uq_subscription_payment_period_success index exists', () => {
    const cnt = psql(`
      SELECT count(*) FROM pg_indexes
      WHERE indexname = 'uq_subscription_payment_period_success'
    `);
    expect(parseInt(cnt)).toBe(1);
  });

  it('29. prevent_tier_tampering does not use rolsuper', () => {
    const cnt = psql(`
      SELECT count(*) FROM pg_proc
      WHERE proname = 'prevent_tier_tampering'
        AND prosrc LIKE '%rolsuper%'
    `);
    expect(parseInt(cnt)).toBe(0);
  });

  it('30. prevent_tier_tampering uses function-owner pattern', () => {
    const src = psql(`
      SELECT prosrc FROM pg_proc WHERE proname = 'prevent_tier_tampering'
    `);
    expect(src).toMatch(/to_regprocedure/);
    expect(src).toMatch(/activate_paid_subscription/);
    expect(src).toMatch(/proowner/);
  });
});

// ══════════════════════════════════════════════════════════
// Adversarial proofs: canonical field requirements
// ══════════════════════════════════════════════════════════

describe.skipIf(!canRun)('canonical field fail-closed proofs', () => {
  beforeAll(() => { ensurePaidConfig(); });

  it('31. missing provider_reference → rejected', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    psql(`UPDATE public.subscription_payments SET provider_reference = NULL WHERE id = '${paymentId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'missing_provider_reference' });
    } finally { cleanup(bizId); }
  });

  it('32. missing period_start → rejected', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    psql(`UPDATE public.subscription_payments SET period_start = NULL WHERE id = '${paymentId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'missing_period_start' });
    } finally { cleanup(bizId); }
  });

  it('33. missing period_end → rejected', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    psql(`UPDATE public.subscription_payments SET period_end = NULL WHERE id = '${paymentId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'missing_period_end' });
    } finally { cleanup(bizId); }
  });

  it('34. empty payment currency → rejected', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    // DB has NOT NULL on currency, so test with empty string (RPC validates non-empty)
    psql(`UPDATE public.subscription_payments SET currency = '' WHERE id = '${paymentId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'missing_payment_currency' });
    } finally { cleanup(bizId); }
  });

  it('35. zero amount → rejected', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    psql(`UPDATE public.subscription_payments SET amount = 0 WHERE id = '${paymentId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'missing_payment_amount' });
    } finally { cleanup(bizId); }
  });

  it('36. duplicate period evidence → unique constraint prevents ambiguity', () => {
    const { bizId, subId, paymentId } = createPaidTestBusiness({ withChannel: true });
    try {
      // First activation
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);

      // Attempt to insert a second successful payment with same subscription_id + period_start
      const periodStart = psql(`SELECT period_start FROM public.subscription_payments WHERE id = '${paymentId}'`);
      const configId = psql(`SELECT id FROM public.platform_config_versions ORDER BY effective_from DESC LIMIT 1`);
      const result = psqlMayFail(`
        INSERT INTO public.subscription_payments (
          business_id, subscription_id, amount, currency, gateway, gateway_reference,
          plan, action, status, config_version_id, provider_reference, period_start, period_end
        ) VALUES (
          '${bizId}', '${subId}', ${resolveCountryPriceSmallest('NG', 'growth')}, 'NGN', 'paystack', 'dup-ref-${Date.now()}',
          'growth', 'renewal', 'success', '${configId}', 'dup-prov-${Date.now()}',
          '${periodStart}', NOW() + INTERVAL '30 days'
        );
      `);
      expect(result).toMatch(/unique|duplicate/i);
    } finally { cleanup(bizId); }
  });

  it('37. plan mismatch between payment and subscription → rejected', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true, plan: 'growth' });
    // Change subscription plan to 'business' while payment says 'growth'
    psql(`UPDATE public.subscriptions SET plan = 'business' WHERE business_id = '${bizId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'plan_mismatch' });
    } finally { cleanup(bizId); }
  });

  it('38. business_id mismatch between payment and subscription → rejected', () => {
    // Create two businesses, then point payment at wrong subscription
    const biz1 = createPaidTestBusiness({ withChannel: true });
    const biz2 = createPaidTestBusiness({ withChannel: true });
    // Tamper payment's business_id to biz2 while subscription belongs to biz1
    psql(`UPDATE public.subscription_payments SET business_id = '${biz2.bizId}' WHERE id = '${biz1.paymentId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${biz1.paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'business_mismatch' });
      // Verify no tier mutation on either business
      const tier1 = psql(`SELECT subscription_tier FROM public.businesses WHERE id = '${biz1.bizId}'`);
      expect(tier1).toBe('free');
      const tier2 = psql(`SELECT subscription_tier FROM public.businesses WHERE id = '${biz2.bizId}'`);
      expect(tier2).toBe('free');
    } finally { cleanup(biz1.bizId); cleanup(biz2.bizId); }
  });

  it('39. missing billing_interval on payment evidence → rejected', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    psql(`UPDATE public.subscription_payments SET billing_interval = NULL WHERE id = '${paymentId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'invalid_payment_billing_interval' });
    } finally { cleanup(bizId); }
  });

  it('40. annual billing_interval on payment evidence → accepted (M708 widened the gate to month/quarter/year)', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    psql(`UPDATE public.subscription_payments SET billing_interval = 'year' WHERE id = '${paymentId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      // M708: quarter and year are now valid intervals at activation. The amount is still taken from the
      // pinned subscription row (not recomputed), so this activates on the fixture's existing amount.
      expect(result).toMatchObject({ activated: true });
    } finally { cleanup(bizId); }
  });

  it('40b. unsupported billing_interval on payment evidence → still rejected (negative case preserved)', () => {
    const { bizId, paymentId } = createPaidTestBusiness({ withChannel: true });
    psql(`UPDATE public.subscription_payments SET billing_interval = 'week' WHERE id = '${paymentId}'`);
    try {
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: false, reason: 'invalid_payment_billing_interval' });
    } finally { cleanup(bizId); }
  });

  it('41. same-payment replay on active subscription → idempotent success, tier unchanged', () => {
    const { bizId, subId, paymentId } = createPaidTestBusiness({ withChannel: true });
    try {
      // First activation: succeeds
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);
      const tier1 = psql(`SELECT subscription_tier FROM public.businesses WHERE id = '${bizId}'`);
      expect(tier1).toBe('growth');
      const status1 = psql(`SELECT status FROM public.subscriptions WHERE id = '${subId}'`);
      expect(status1).toBe('active');

      // Replay same payment: should return idempotent success (not error)
      const result = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(result).toMatchObject({ activated: true, idempotent: true });

      // Verify tier and status unchanged
      const tier2 = psql(`SELECT subscription_tier FROM public.businesses WHERE id = '${bizId}'`);
      expect(tier2).toBe('growth');
      const status2 = psql(`SELECT status FROM public.subscriptions WHERE id = '${subId}'`);
      expect(status2).toBe('active');

      // Verify exactly one allowance (no double grant)
      const cnt = psql(`SELECT count(*) FROM public.messaging_allowances WHERE business_id = '${bizId}' AND type = 'subscription_included'`);
      expect(parseInt(cnt)).toBe(1);
    } finally { cleanup(bizId); }
  });

  it('42. duplicate period evidence insert blocked by unique constraint, existing evidence usable', () => {
    const { bizId, subId, paymentId } = createPaidTestBusiness({ withChannel: true });
    try {
      // Activate first
      psql(`SELECT public.activate_paid_subscription('${paymentId}')`);

      // Attempt duplicate insert (same subscription_id + period_start + status=success)
      const periodStart = psql(`SELECT period_start FROM public.subscription_payments WHERE id = '${paymentId}'`);
      const configId = psql(`SELECT config_version_id FROM public.subscription_payments WHERE id = '${paymentId}'`);
      const insertResult = psqlMayFail(`
        INSERT INTO public.subscription_payments (
          business_id, subscription_id, amount, currency, gateway, gateway_reference,
          plan, action, status, config_version_id, provider_reference, period_start, period_end,
          billing_interval
        ) VALUES (
          '${bizId}', '${subId}', ${resolveCountryPriceSmallest('NG', 'growth')}, 'NGN', 'paystack', 'dup-replay-${Date.now()}',
          'growth', 'renewal', 'success', '${configId}', 'dup-replay-prov-${Date.now()}',
          '${periodStart}', NOW() + INTERVAL '30 days', 'month'
        );
      `);
      // Insert should fail (unique constraint)
      expect(insertResult).toMatch(/unique|duplicate/i);

      // But the original evidence is still usable for idempotent replay
      const replay = psqlJson(`SELECT public.activate_paid_subscription('${paymentId}') AS r`) as Record<string, unknown>;
      expect(replay).toMatchObject({ activated: true, idempotent: true });

      // Subscription still active, tier unchanged
      const status = psql(`SELECT status FROM public.subscriptions WHERE id = '${subId}'`);
      expect(status).toBe('active');
    } finally { cleanup(bizId); }
  });
});
