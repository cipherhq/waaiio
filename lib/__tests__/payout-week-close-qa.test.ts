import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';
import { readWeekCloseQaPin, WEEK_CLOSE_QA_FLAG } from '@/lib/payouts/week-close-qa';

const f = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn(), auth: vi.fn(), stepUp: vi.fn(), email: vi.fn() }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ from: f.from, rpc: f.rpc }) }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: f.auth }));
vi.mock('@/lib/admin-step-up', () => ({ consumeStepUp: f.stepUp, StepUpError: class extends Error {} }));
vi.mock('@/lib/payouts/accounting-hold', () => ({ getMerchantAccountingHold: vi.fn().mockResolvedValue(false) }));
vi.mock('@/lib/payouts/verification-limit', () => ({ checkVerificationLimit: vi.fn().mockResolvedValue({ allowed: true }) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: f.email }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn() }));

const PAYOUT = '11111111-1111-4111-8111-111111111111';
const SHOP = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = '33333333-3333-4333-8333-333333333333';
const REF = 'sandbox-verified-transfer';
const adminId = '44444444-4444-4444-8444-444444444444';
const account = { id: ACCOUNT, business_id: SHOP, gateway: 'paystack', bank_code: 'test-bank', account_number: '0000000001', account_name: 'Synthetic Test', is_active: true, verified_at: '2026-12-01T00:00:00.000Z' };
const business = { id: SHOP, name: 'TEST – Lagos Kitchen', status: 'active', country_code: 'NG', payout_mode: 'platform_managed', verification_level: 'basic' };
const period = { periodStart: '2026-12-14', periodEnd: '2026-12-27', coveredFrom: '2026-12-13T23:00:00.000Z', coveredTo: '2026-12-27T23:00:00.000Z' };
let payout: Record<string, unknown>;
let currentAccount: Record<string, unknown>;
let currentBusiness: Record<string, unknown>;
const provider = vi.fn();

function pin(operation: 'approve' | 'confirm', overrides: Record<string, unknown> = {}) {
  return { operation, payoutId: PAYOUT, businessId: SHOP, accountId: ACCOUNT, currency: 'NGN', amountMinor: 669000, providerIntegrationId: 999999,
    ...period,
    destinationSha256: createHash('sha256').update(JSON.stringify([ACCOUNT, SHOP, account.gateway, account.bank_code, account.account_number, account.account_name])).digest('hex'),
    evidenceSha256: 'a'.repeat(64), issuedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...(operation === 'confirm' && { transferReference: REF }), ...overrides };
}

function arm(operation: 'approve' | 'confirm', overrides: Record<string, unknown> = {}) {
  vi.stubEnv(operation === 'approve' ? 'PAYOUT_WEEK_CLOSE_QA_APPROVAL_PIN' : 'PAYOUT_WEEK_CLOSE_QA_CONFIRMATION_PIN', JSON.stringify(pin(operation, overrides)));
}

function request(operation: 'approve' | 'confirm', body: Record<string, unknown>) {
  return new NextRequest(`https://staging.waaiio.com/api/admin/payouts/${PAYOUT}/${operation === 'approve' ? 'approve' : 'confirm-settlement'}`, { method: 'POST', body: JSON.stringify(body) });
}

async function approve(body = { transfer_method: 'manual_bank', stepUpId: 'fixture-stepup' }, id = PAYOUT) {
  const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
  return POST(request('approve', body), { params: Promise.resolve({ id }) });
}

async function confirm(body = { transfer_reference: REF, attestation: true, stepUpId: 'fixture-stepup' }) {
  const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
  return POST(request('confirm', body), { params: Promise.resolve({ id: PAYOUT }) });
}

function paidReady() { payout.status = 'approved'; payout.transfer_method = 'manual_bank'; }
function mutationCalls() { return f.rpc.mock.calls.filter(call => ['svc_approve_manual_payout_exact', 'confirm_manual_settlement'].includes(call[0])); }

beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks();
  vi.stubEnv('WAAIIO_ENVIRONMENT', 'staging'); vi.stubEnv('VERCEL_PROJECT_ID', STAGING_APP_PROJECT_ID); vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', STAGING_SUPABASE_URL);
  vi.stubEnv('PAYSTACK_SECRET_KEY', ['sk', 'test', 'synthetic'].join('_')); vi.stubEnv('ENABLE_PAYOUTS', 'false');
  vi.stubEnv('PAYOUT_WEEK_CLOSE_QA_APPROVAL_PIN', ''); vi.stubEnv('PAYOUT_WEEK_CLOSE_QA_CONFIRMATION_PIN', '');
  payout = { id: PAYOUT, business_id: SHOP, payout_account_id: ACCOUNT, currency: 'NGN', net_amount: 6690,
    period_start: period.periodStart, period_end: period.periodEnd, covered_from: period.coveredFrom, covered_to: period.coveredTo,
    status: 'held', transfer_method: null, hold_reason: 'first_payout_new_sum', flags: [{ type: WEEK_CLOSE_QA_FLAG }] };
  currentAccount = { ...account }; currentBusiness = { ...business };
  f.auth.mockResolvedValue({ id: adminId, role: 'admin', aal: 'aal2', sessionId: 'fixture-session' }); f.stepUp.mockResolvedValue(undefined);
  f.from.mockImplementation((table: string) => {
    const chain = { select: vi.fn(), eq: vi.fn(), single: vi.fn(), maybeSingle: vi.fn() };
    chain.select.mockReturnValue(chain); chain.eq.mockReturnValue(chain);
    const value = () => table === 'business_payouts' ? payout : table === 'businesses' ? currentBusiness : table === 'payout_accounts' ? currentAccount : null;
    chain.single.mockImplementation(async () => ({ data: value() && { ...value() }, error: null }));
    chain.maybeSingle.mockImplementation(async () => ({ data: value() && { ...value() }, error: null }));
    return chain;
  });
  f.rpc.mockImplementation(async (name: string) => ({ error: null, data: name === 'svc_payout_figures'
    ? { owed_now: 0, owed_now_without_payout: 6690 } : name === 'svc_approve_manual_payout_exact'
      ? { status: 'approved' } : [{ confirmed_id: PAYOUT }] }));
  vi.stubGlobal('fetch', provider);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('Temporary week-close QA native routes', () => {
  it('allows exact staging approval via native operation authorization and canonical exact account RPC only', async () => {
    arm('approve');
    const res = await approve(); expect(res.status).toBe(200);
    expect(f.stepUp).toHaveBeenCalledOnce(); expect(mutationCalls()).toEqual([['svc_approve_manual_payout_exact', expect.objectContaining({ p_payout_id: PAYOUT, p_expected_account_id: ACCOUNT })]]);
    expect(provider).not.toHaveBeenCalled(); expect(f.email).not.toHaveBeenCalled();
  });
  it('allows exact verified sandbox reference via distinct native confirmation authority only', async () => {
    paidReady(); arm('confirm');
    const res = await confirm(); expect(res.status).toBe(200); expect(await res.json()).toEqual({ success: true, status: 'paid', sandbox_simulation: true });
    expect(f.stepUp).toHaveBeenCalledOnce(); expect(mutationCalls()).toEqual([['confirm_manual_settlement', { p_payout_id: PAYOUT, p_transfer_ref: REF, p_attestation: true, p_admin_id: adminId }]]);
    expect(provider).not.toHaveBeenCalled(); expect(f.email).not.toHaveBeenCalled();
  });
  it.each(['missing','expired','wrong environment','wrong project','wrong database','live key','wrong payout','extra key','excess duration'] as const)('denies %s pin without a DB or provider call', async mode => {
    if (mode !== 'missing') arm('approve', mode === 'expired' ? { expiresAt:new Date(Date.now()-100).toISOString() }
      : mode === 'wrong payout' ? { payoutId: ACCOUNT } : mode === 'extra key' ? { unsafe:true }
        : mode === 'excess duration' ? { expiresAt:new Date(Date.now()+3*60*60*1000).toISOString() } : {});
    if (mode==='wrong environment') vi.stubEnv('WAAIIO_ENVIRONMENT','production');
    if (mode==='wrong project') vi.stubEnv('VERCEL_PROJECT_ID','wrong');
    if (mode==='wrong database') vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL','https://example.invalid');
    if (mode==='live key') vi.stubEnv('PAYSTACK_SECRET_KEY',['sk','live','synthetic'].join('_'));
    expect((await approve()).status).toBe(503); expect(f.from).not.toHaveBeenCalled(); expect(provider).not.toHaveBeenCalled();
  });
  it.each(['foreign shop','other account','amount','currency','period','missing marker','automated','invented approval ref','unauthorized'] as const)('denies %s before canonical approval', async mode => {
    arm('approve'); const body: Record<string, unknown> = { transfer_method:'manual_bank', stepUpId:'fixture-stepup' };
    if (mode==='foreign shop') payout.business_id=ACCOUNT;
    if (mode==='other account') payout.payout_account_id=SHOP;
    if (mode==='amount') payout.net_amount=42;
    if (mode==='currency') payout.currency='USD';
    if (mode==='period') payout.covered_to=period.coveredFrom;
    if (mode==='missing marker') payout.flags=[];
    if (mode==='automated') body.transfer_method='paystack_transfer';
    if (mode==='invented approval ref') body.reference=REF;
    if (mode==='unauthorized') f.auth.mockResolvedValue(null);
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    expect((await POST(request('approve',body), {params:Promise.resolve({ id:PAYOUT })})).status).toBe(403);
    expect(mutationCalls()).toEqual([]); expect(f.stepUp).not.toHaveBeenCalled(); expect(provider).not.toHaveBeenCalled();
  });
  it.each(['destination rotated','destination same-ID changed','shop changed','scope expired','payout changed','session changed','step-up rejected'] as const)('denies %s at or after the native step-up', async mode => {
    arm('approve');
    f.stepUp.mockImplementation(async () => {
      if (mode==='destination rotated') currentAccount.is_active=false;
      if (mode==='destination same-ID changed') currentAccount.account_name='Different Test';
      if (mode==='shop changed') currentBusiness.payout_mode='direct_split';
      if (mode==='scope expired') vi.stubEnv('PAYOUT_WEEK_CLOSE_QA_APPROVAL_PIN','');
      if (mode==='payout changed') payout.status='paid';
      if (mode==='session changed') f.auth.mockResolvedValue({ id: adminId, role: 'admin', aal: 'aal2', sessionId: 'different-session' });
      if (mode==='step-up rejected') throw new Error('fixture');
    });
    const res=await approve(); expect(res.status).toBe(mode==='step-up rejected'?403:409); expect(mutationCalls()).toEqual([]); expect(provider).not.toHaveBeenCalled();
  });
  it('separate confirmation cannot reuse approval pin, or a different transfer reference', async () => {
    paidReady(); arm('approve'); expect((await confirm()).status).toBe(503);
    arm('confirm'); expect((await confirm({ transfer_reference:'wrong', attestation:true, stepUpId:'fixture-stepup' })).status).toBe(403);
    expect(mutationCalls()).toEqual([]);
  });
  it('denies missing attestation, post-step-up stale proof, and duplicate paid confirmation', async () => {
    paidReady(); arm('confirm'); expect((await confirm({ transfer_reference:REF, attestation:false, stepUpId:'fixture-stepup' })).status).toBe(400);
    f.stepUp.mockImplementation(async()=>{ currentAccount.bank_code='changed'; }); expect((await confirm()).status).toBe(409);
    payout.status='paid'; expect((await confirm()).status).toBe(403); expect(mutationCalls()).toEqual([]);
  });
  it('normal global on does not accept a QA-marked payout or interpret a test pin', async () => {
    arm('approve'); vi.stubEnv('ENABLE_PAYOUTS','true'); expect(readWeekCloseQaPin('approve',PAYOUT)).toBeNull();
    expect((await approve()).status).toBe(403); expect(mutationCalls()).toEqual([]);
  });
});
