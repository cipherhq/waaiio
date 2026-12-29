/**
 * Channel candidate system tests (#346 R9).
 *
 * Part A: Migration structure + RPC invariants
 * Part C: Security, concurrency, onboarding integration
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const migrationSource = readFileSync(join(process.cwd(), 'supabase/migrations/391_channel_candidate_system.sql'), 'utf-8');
const fbCallbackSource = readFileSync(join(process.cwd(), 'app/api/auth/facebook/callback/route.ts'), 'utf-8');
const metaCloudSource = readFileSync(join(process.cwd(), 'lib/channels/meta-cloud.ts'), 'utf-8');
const dashboardPageSource = readFileSync(join(process.cwd(), 'app/dashboard/page.tsx'), 'utf-8');
const connectPageSource = readFileSync(join(process.cwd(), 'app/dashboard/whatsapp/connect/page.tsx'), 'utf-8');
const connectionStatusSource = readFileSync(join(process.cwd(), 'app/api/whatsapp/connection-status/route.ts'), 'utf-8');

// ═══ Part A: Migration structure ═══

describe('M391 — table structure', () => {
  it('creates candidates with connection_source + business_wa_method (R9 §1)', () => {
    expect(migrationSource).toContain('connection_source');
    expect(migrationSource).toContain("('waaiio_hosted', 'embedded_signup')");
    expect(migrationSource).toContain('business_wa_method');
  });

  it('has phone_number_normalized column', () => {
    expect(migrationSource).toContain('phone_number_normalized');
  });

  it('has partial UNIQUE on business AND phone', () => {
    expect(migrationSource).toContain('uq_candidate_open_per_business');
    expect(migrationSource).toContain('uq_candidate_open_per_phone');
  });

  it('has check_phone_conflict helper RPC', () => {
    expect(migrationSource).toContain('CREATE OR REPLACE FUNCTION public.check_phone_conflict');
    expect(migrationSource).toContain('phone_owned_by_other_business');
    expect(migrationSource).toContain('cross_source_migration_unsupported');
    expect(migrationSource).toContain('legacy_source_requires_support');
  });

  it('creates secrets table with service-only access', () => {
    expect(migrationSource).toContain('whatsapp_channel_secrets');
    expect(migrationSource).toContain('REVOKE ALL ON public.whatsapp_channel_secrets FROM authenticated');
  });

  it('does NOT rewrite connection_status CHECK (H9)', () => {
    expect(migrationSource).not.toContain('whatsapp_channels_connection_status_check');
    expect(migrationSource).toContain("'disconnected'");
  });
});

describe('M391 — promote RPC invariants', () => {
  it('uses scalar UUIDs, not uninitialized RECORDs (R9 §6)', () => {
    expect(migrationSource).toContain('v_old_channel_id         UUID := NULL');
    expect(migrationSource).toContain('v_old_channel_type       TEXT := NULL');
  });

  it('locks business + candidate + old channel FOR UPDATE', () => {
    const rpcBody = migrationSource.slice(migrationSource.indexOf('promote_channel_candidate'));
    expect((rpcBody.match(/FOR UPDATE/g) || []).length).toBeGreaterThanOrEqual(3);
  });

  it('CAS uses IS DISTINCT FROM', () => {
    expect(migrationSource).toContain('IS DISTINCT FROM v_cand.expected_assigned_channel_id');
    expect(migrationSource).toContain('IS DISTINCT FROM v_cand.expected_whatsapp_channel_id');
    expect(migrationSource).toContain('IS DISTINCT FROM v_cand.expected_wa_method');
  });

  it('NEVER deactivates shared (H1)', () => {
    expect(migrationSource).toContain("v_old_channel_type <> 'dedicated'");
    expect(migrationSource).toContain("'old_channel_not_dedicated'");
  });

  it('writes connection_source to live channel connection_method (R9 §6)', () => {
    expect(migrationSource).toContain('connection_method  = v_cand.connection_source');
  });

  it('writes business_wa_method to business wa_method (R9 §6)', () => {
    expect(migrationSource).toContain('wa_method            = v_cand.business_wa_method');
  });

  it('checks phone conflict before insert (R9 §6)', () => {
    expect(migrationSource).toContain('check_phone_conflict');
    expect(migrationSource).toContain("'phone_conflict'");
  });

  it('upserts encrypted PIN to secrets', () => {
    expect(migrationSource).toContain('INSERT INTO public.whatsapp_channel_secrets');
    expect(migrationSource).toContain('ON CONFLICT (channel_id) DO UPDATE');
  });
});

// ═══ Part C: Security, structural, integration ═══

describe('Secure PIN (H7)', () => {
  it('MetaCloudService.registerPhoneNumber requires explicit PIN', () => {
    expect(metaCloudSource).toContain('registerPhoneNumber(pin: string)');
    expect(metaCloudSource).not.toContain("= '000000'");
  });

  it('a new PIN uses randomInt', () => {
    expect(readFileSync(join(process.cwd(), 'lib/channels/own-number-attempt.ts'), 'utf-8')).toContain('randomInt(100000, 1000000)');
  });
});

describe('Privacy (R9 §7)', () => {
  it('status endpoint returns safe failure message, not raw provider errors', () => {
    expect(connectionStatusSource).toContain('failure_message');
    expect(connectionStatusSource).toContain('safeFailureMessage');
    // The JSON response uses failure_message, not raw failure_reason
    expect(connectionStatusSource).toContain('failure_message: candidate.status');
  });

  it('status endpoint returns no tokens', () => {
    expect(connectionStatusSource).not.toContain("'meta_access_token'");
    expect(connectionStatusSource).not.toContain("'encrypted_registration_pin'");
  });

  it('connect page uses status endpoint, not direct candidate table', () => {
    expect(connectPageSource).toContain('/api/whatsapp/connection-status');
    expect(connectPageSource).not.toContain("'whatsapp_channel_candidates'");
  });
});

describe('Dashboard safety', () => {
  it('main page uses permanent Waaiio link (no direct channel/credential read)', () => {
    // Dashboard replaced channel query waterfall with the /m/ merchant link (server-side resolver handles readiness);
    // since the short-link change it uses buildShortMerchantLink (/m/BOT_CODE, falling back to /m/{uuid}).
    expect(dashboardPageSource).toContain('buildShortMerchantLink(business.bot_code, business.id)');
    expect(dashboardPageSource).not.toContain('loadWhatsAppLink');
    expect(dashboardPageSource).not.toContain('queryChannelsPublic');
  });

});

describe('Cross-source protection (R9 §2)', () => {
  it('Facebook route leaves the number check and the switch to the own-number functions', () => {
    expect(fbCallbackSource).toContain("'own_number_start_attempt'");
    expect(fbCallbackSource).toContain("'own_number_connect'");
    expect(fbCallbackSource).not.toMatch(/check_phone_conflict|promote_c/);
  });
});

describe('Onboarding integration', () => {
  it('"Do this later" is a real link', () => {
    const stepSuccessSource = readFileSync(join(process.cwd(), 'app/get-started/steps/StepSuccess.tsx'), 'utf-8');
    expect(stepSuccessSource).toContain('href="/dashboard"');
    expect(stepSuccessSource).toContain('Do this later');
  });

  it('registration route server-enforces wa_method=shared', () => {
    const registerSource = readFileSync(join(process.cwd(), 'lib/onboarding/provision-business.ts'), 'utf-8');
    const insertBlock = registerSource.slice(
      registerSource.indexOf('.insert({'),
      registerSource.indexOf("status: 'pending'") + 20,
    );
    expect(insertBlock).toContain("wa_method: 'shared'");
  });

  it('verify route calls activate_trial_if_eligible', () => {
    const verifySource = readFileSync(join(process.cwd(), 'lib/onboarding/verify-subscription.ts'), 'utf-8');
    expect(verifySource).toContain('activate_trial_if_eligible');
  });
});
