/**
 * Waaiio Delivery PR-4 riders admin route (M605), called as the real Next.js handler. The database functions are
 * proven on real PostgreSQL in waaiio-delivery-605.pg.test.ts; here: role per action (OL6), step-up presence for
 * bank decisions, adjustments and terms, the ID number never leaving the server unmasked, Paystack failing closed,
 * the 60-second private document link (AT-27f) and the mapping of database refusals.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const s = vi.hoisted(() => ({
  role: 'admin' as string | null,
  rpc: vi.fn(),
  rows: {} as Record<string, unknown>,
  signed: vi.fn(),
  uploadUrl: vi.fn(),
  platformText: vi.fn(),
}));
vi.mock('@/lib/auth/platform-whatsapp', () => ({ sendPlatformText: s.platformText }));

vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: vi.fn(async (_req: unknown, opts: { requiredRole: string[] }) =>
    (s.role && opts.requiredRole.includes(s.role) ? { userId: 'admin-1', role: s.role, sessionId: 'sess-1' } : null)),
}));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimitAsync: vi.fn(async () => ({ allowed: true, remaining: 1, resetAt: 0 })) }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: s.rpc,
    from: (table: string) => {
      const q: any = {};
      for (const k of ['select', 'eq', 'order', 'limit', 'in', 'neq', 'gte']) q[k] = () => q;
      q.maybeSingle = async () => ({ data: s.rows[table] ?? null, error: null });
      q.then = (res: any) => res({ data: [], error: null });
      return q;
    },
    storage: { from: () => ({ createSignedUrl: s.signed, createSignedUploadUrl: s.uploadUrl }) },
  }),
}));

import { GET, POST } from '@/app/api/admin/waaiio-delivery/riders/route';
import { identityHmac, uploadToken } from '@/lib/waaiio-delivery/riders/identity';
import { clearBankCache } from '@/lib/waaiio-delivery/riders/paystack';
import { RIDER_COPY } from '@/lib/waaiio-delivery/riders/copy';
// A made-up test-mode key, built at runtime so the secret scan does not mistake it for a real one.
const FAKE_KEY = ['sk', 'test', 'route'].join('_');

const URL = '/api/admin/waaiio-delivery/riders';
const post = (body: unknown) => POST(new NextRequest(`http://localhost${URL}`, { method: 'POST', body: JSON.stringify(body) }));
const get = (qs = '') => GET(new NextRequest(`http://localhost${URL}${qs}`));
const APP = '11111111-1111-4111-8111-111111111111';
const DOC = '22222222-2222-4222-8222-222222222222';
const STEP = '33333333-3333-4333-8333-333333333333';
const RIDER = '44444444-4444-4444-8444-444444444444';

beforeEach(() => {
  s.role = 'admin';
  s.rows = {};
  s.rpc.mockReset();
  s.rpc.mockResolvedValue({ data: { ok: true }, error: null });
  s.signed.mockReset();
  s.uploadUrl.mockReset();
  s.platformText.mockReset();
  s.platformText.mockResolvedValue(true);
  process.env.TOKEN_ENCRYPTION_KEY = 'route-key';
  process.env.PAYSTACK_RIDER_PAYOUT_SECRET_KEY = FAKE_KEY;
  clearBankCache();
  vi.unstubAllGlobals();
});

describe('roles (OL6)', () => {
  it('desk work is admin + operations; bank and adjustments admin + finance; terms admin only', async () => {
    const cases: Array<[string, Record<string, unknown>, string[]]> = [
      ['decide', { applicationId: APP, decision: 'approve', stepUpId: STEP }, ['admin', 'operations']],
      ['nin_check', { applicationId: APP, result: 'pass' }, ['admin', 'operations']],
      ['set_status', { riderId: RIDER, status: 'paused', reason: 'Late twice this week' }, ['admin', 'operations']],
      ['bank_decide', { accountId: APP, decision: 'approve', reason: 'Checked by phone', stepUpId: STEP }, ['admin', 'finance']],
      ['adjust_earning', { earningId: APP, amountMinor: -500, reason: 'Duplicate trip', idempotencyKey: 'k1', stepUpId: STEP }, ['admin', 'finance']],
      ['publish_terms', { body: 'Terms', ownerOkRef: 'Owner OK 12-09', stepUpId: STEP }, ['admin']],
    ];
    for (const [action, body, allowed] of cases) {
      for (const role of ['admin', 'operations', 'finance', 'support']) {
        s.role = role;
        const res = await post({ action, ...body });
        expect([action, role, res.status === 403]).toEqual([action, role, !allowed.includes(role)]);
      }
    }
  });

  it('an unknown action is refused before any sign-in check or database call', async () => {
    expect((await post({ action: 'drop_everything' })).status).toBe(400);
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('finance cannot open an application (documents, ID details)', async () => {
    s.role = 'finance';
    expect((await get(`?application=${APP}`)).status).toBe(400);
    expect(s.rpc).not.toHaveBeenCalled();
  });
});

describe('step-up (AT-27 bank change, earnings, terms)', () => {
  it('no step-up id → 403 step_up_required and nothing is called; the database step-up refusal maps the same way', async () => {
    for (const action of ['bank_decide', 'adjust_earning', 'publish_terms']) {
      const res = await post({ action, accountId: APP, earningId: APP, decision: 'approve', amountMinor: 1, idempotencyKey: 'k', body: 'b', ownerOkRef: 'o' });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('step_up_required');
    }
    expect(s.rpc).not.toHaveBeenCalled();
    s.rpc.mockResolvedValueOnce({ data: null, error: { message: 'step_up_invalid' } });
    const res = await post({ action: 'bank_decide', accountId: APP, decision: 'approve', reason: 'Checked', stepUpId: STEP });
    expect(res.status).toBe(403);
    expect(s.rpc).toHaveBeenCalledWith('svc_wdr_bank_change_decide', { p_admin_id: 'admin-1', p_session_id: 'sess-1', p_step_up_id: STEP,
      p_account_id: APP, p_decision: 'approve', p_reason: 'Checked' });
  });
});

describe('approval step-up and desk payout rules (PR #1318 review)', () => {
  it('approve without a step-up → 403 step_up_required, nothing called; with one, the step-up and session go to the database', async () => {
    const res = await post({ action: 'decide', applicationId: APP, decision: 'approve', nameOverrideReason: 'Bank lists maiden name' });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('step_up_required');
    expect(s.rpc).not.toHaveBeenCalled();
    await post({ action: 'decide', applicationId: APP, decision: 'approve', nameOverrideReason: 'Bank lists maiden name', stepUpId: STEP });
    expect(s.rpc).toHaveBeenCalledWith('svc_wdr_decide', { p_admin_id: 'admin-1', p_session_id: 'sess-1', p_application_id: APP,
      p_decision: 'approve', p_reason: null, p_name_override_reason: 'Bank lists maiden name', p_redo: null, p_step_up_id: STEP });
  });

  it('the desk cannot add a bank account to a WhatsApp sign-up or answer for the rider\'s bank confirmation; nothing reaches Paystack', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    s.rows.rider_applications = { full_name: 'Ada Obi', channel: 'whatsapp' };
    const res = await post({ action: 'desk_bank', applicationId: APP, bankCode: '058', accountNumber: '0123456789' });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('rider_only');
    expect(fetchSpy).not.toHaveBeenCalled();
    const conf = await post({ action: 'desk_answer', applicationId: APP, field: 'bank_confirm', value: true });
    expect(conf.status).toBe(409);
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('document_upload_url binds the path to the sign-up; document_confirm without that token is 409 upload_not_issued, storage untouched', async () => {
    s.rows.rider_applications = { rider_id: RIDER, status: 'in_progress' };
    s.uploadUrl.mockResolvedValue({ data: { signedUrl: 'https://storage.test/upload', token: 'tok' }, error: null });
    const out = await (await post({ action: 'document_upload_url', applicationId: APP, contentType: 'image/jpeg' })).json();
    expect(out.uploadToken).toBe(uploadToken(APP, out.path));
    const res = await post({ action: 'document_confirm', applicationId: APP, kind: 'selfie', path: out.path, uploadToken: 'f'.repeat(64) });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('upload_not_issued');
    expect(s.rpc).not.toHaveBeenCalled();
  });
});

describe('desk sign-up (WD-F46)', () => {
  it('the ID number is sent to the database only as last 4 + keyed HMAC', async () => {
    s.rows.rider_applications = { id_type: 'nin' };
    expect((await post({ action: 'desk_answer', applicationId: APP, field: 'id_number', value: '123 4567 8901' })).status).toBe(200);
    const [fn, args] = s.rpc.mock.calls[0];
    expect(fn).toBe('svc_wdr_answer');
    expect(args).toMatchObject({ p_field: 'id_number', p_value: { last4: '8901', hmac: identityHmac('nin', '12345678901') }, p_admin_id: 'admin-1', p_phone: null });
    expect(JSON.stringify(s.rpc.mock.calls)).not.toContain('12345678901');
    s.rpc.mockClear();
    const bad = await post({ action: 'desk_answer', applicationId: APP, field: 'id_number', value: '123' });
    expect(bad.status).toBe(409);
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('orientation and terms can only be done by the rider', async () => {
    const res = await post({ action: 'desk_answer', applicationId: APP, field: 'terms', value: 1 });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('rider_only');
    expect(s.rpc).not.toHaveBeenCalled();
  });

  it('bank: no Paystack key → 503, nothing stored; a resolved name that does not match is stored as a mismatch', async () => {
    s.rows.rider_applications = { full_name: 'Ada Obi' };
    delete process.env.PAYSTACK_RIDER_PAYOUT_SECRET_KEY;
    expect((await post({ action: 'desk_bank', applicationId: APP, bankCode: '058', accountNumber: '0123456789' })).status).toBe(503);
    expect(s.rpc).not.toHaveBeenCalled();

    process.env.PAYSTACK_RIDER_PAYOUT_SECRET_KEY = FAKE_KEY;
    vi.stubGlobal('fetch', vi.fn(async (u: string) => new Response(JSON.stringify(
      u.includes('/bank?') ? { status: true, data: [{ code: '058', name: 'Guaranty Trust Bank' }] }
        : u.includes('/bank/resolve') ? { status: true, data: { account_name: 'JOHN DOE' } }
          : { status: true, data: { recipient_code: 'RCP_t1a2b3' } }), { status: 200 })));
    const okRes = await post({ action: 'desk_bank', applicationId: APP, bankCode: '058', accountNumber: '0123456789' });
    expect([okRes.status, await okRes.json()]).toEqual([200, expect.anything()]);
    expect(s.rpc.mock.calls[0]).toEqual(['svc_wdr_signup_bank', expect.objectContaining({ p_name_match: 'mismatch', p_resolved_name: 'JOHN DOE',
      p_last4: '6789', p_hmac: identityHmac('bank', '0123456789'), p_bank_name: 'Guaranty Trust Bank' })]);
    expect(JSON.stringify(s.rpc.mock.calls)).not.toContain('0123456789');
  });

  it('a desk photo upload URL only goes into the rider folder of the private bucket, for an open sign-up', async () => {
    s.rows.rider_applications = { rider_id: RIDER, status: 'submitted' };
    expect((await post({ action: 'document_upload_url', applicationId: APP, contentType: 'image/jpeg' })).status).toBe(409);
    s.rows.rider_applications = { rider_id: RIDER, status: 'in_progress' };
    s.uploadUrl.mockResolvedValue({ data: { signedUrl: 'https://x/upload', token: 't' }, error: null });
    const res = await post({ action: 'document_upload_url', applicationId: APP, contentType: 'image/png' });
    expect(res.status).toBe(200);
    expect(s.uploadUrl.mock.calls[0][0]).toMatch(new RegExp(`^${RIDER}/[0-9a-f-]{36}\\.png$`));
    expect((await post({ action: 'document_upload_url', applicationId: APP, contentType: 'application/pdf' })).status).toBe(400);
  });
});

describe('documents (AT-27f)', () => {
  it('view gives a 60-second signed link after the audited database check', async () => {
    s.rpc.mockResolvedValueOnce({ data: { storage_path: `${RIDER}/a.jpg`, kind: 'id_photo', content_type: 'image/jpeg' }, error: null });
    s.signed.mockResolvedValue({ data: { signedUrl: 'https://x/signed' }, error: null });
    const res = await post({ action: 'view_document', documentId: DOC });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://x/signed', expiresIn: 60, kind: 'id_photo', contentType: 'image/jpeg' });
    expect(s.rpc).toHaveBeenCalledWith('svc_wdr_document_for_view', { p_admin_id: 'admin-1', p_document_id: DOC });
    expect(s.signed).toHaveBeenCalledWith(`${RIDER}/a.jpg`, 60);
  });

  it('a deleted or unknown document gives no link', async () => {
    s.rpc.mockResolvedValueOnce({ data: null, error: { message: 'rider_document_refused: not_found' } });
    const res = await post({ action: 'view_document', documentId: DOC });
    expect(res.status).toBe(404);
    expect(s.signed).not.toHaveBeenCalled();
  });
});

describe('decisions (OL-T4)', () => {
  it('passes the redo list; database refusals come back as 409 with their code and detail', async () => {
    await post({ action: 'decide', applicationId: APP, decision: 'more_info', reason: 'The selfie is blurred, please redo', redo: ['selfie', 'bank'] });
    expect(s.rpc).toHaveBeenCalledWith('svc_wdr_decide', { p_admin_id: 'admin-1', p_session_id: 'sess-1', p_application_id: APP,
      p_decision: 'more_info', p_reason: 'The selfie is blurred, please redo', p_name_override_reason: null, p_redo: ['selfie', 'bank'],
      p_step_up_id: null });
    s.rpc.mockResolvedValueOnce({ data: null, error: { message: 'rider_decide_refused: incomplete (selfie,bank)' } });
    const res = await post({ action: 'decide', applicationId: APP, decision: 'approve', stepUpId: STEP });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'rider_decide_incomplete', detail: 'selfie,bank' });
  });

  it('an unexpected database error is a generic 500 without the message', async () => {
    s.rpc.mockResolvedValueOnce({ data: null, error: { message: 'relation "secret_table" does not exist' } });
    const res = await post({ action: 'nin_check', applicationId: APP, result: 'pass' });
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('secret_table');
  });
});

describe('rider notices after a saved decision (W-D62; best effort)', () => {
  it('the approved notice is the Owner-approved 2026-12-14 wording and never asks for On duty (not built yet)', () => {
    expect(RIDER_COPY.approved).toBe(
      "You're approved ✅ We'll message you here when Waaiio deliveries start in your area. Save this number so you don't miss it.",
    );
    expect(RIDER_COPY.approved).not.toMatch(/on duty|location|jobs/i);
  });

  it('approve sends the approved W-D62 words from the platform number; a failed send is reported, never undoes the decision', async () => {
    s.rows.riders = { phone: '2348031234567' };
    s.rpc.mockResolvedValueOnce({ data: { status: 'approved', rider_id: RIDER }, error: null });
    let res = await post({ action: 'decide', applicationId: APP, decision: 'approve', stepUpId: STEP });
    expect(await res.json()).toMatchObject({ success: true, riderNotified: true });
    expect(s.platformText).toHaveBeenCalledWith('2348031234567', RIDER_COPY.approved, 'waaiio-delivery-rider-approved');
    s.platformText.mockResolvedValueOnce(false);
    s.rpc.mockResolvedValueOnce({ data: { status: 'more_info', rider_id: RIDER }, error: null });
    res = await post({ action: 'decide', applicationId: APP, decision: 'more_info', reason: '  The selfie is too dark ', redo: ['selfie'] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, riderNotified: false });
    expect(s.platformText).toHaveBeenLastCalledWith('2348031234567', RIDER_COPY.moreInfoNotice('The selfie is too dark'), 'waaiio-delivery-rider-more-info');
  });

  it('a bank approval tells the rider the bank, last 4 and the hold; a refusal or a NIN check sends nothing', async () => {
    s.rows.riders = { phone: '2348031234567' };
    s.rows.rider_payout_accounts = { bank_name: 'GTBank', account_last4: '6789' };
    s.rpc.mockResolvedValueOnce({ data: { status: 'on_hold', rider_id: RIDER, hold_until: new Date(Date.now() + 48 * 3600e3).toISOString() }, error: null });
    await post({ action: 'bank_decide', accountId: APP, decision: 'approve', reason: 'Called the rider', stepUpId: STEP });
    expect(s.platformText).toHaveBeenCalledWith('2348031234567', RIDER_COPY.bankChangeApproved('GTBank', '6789', 48), 'waaiio-delivery-rider-bank-approved');
    s.platformText.mockClear();
    s.rpc.mockResolvedValueOnce({ data: null, error: { message: 'rider_decide_refused: incomplete (selfie)' } });
    await post({ action: 'decide', applicationId: APP, decision: 'approve', stepUpId: STEP });
    s.rpc.mockResolvedValueOnce({ data: { nin_check: 'match' }, error: null });
    await post({ action: 'nin_check', applicationId: APP, result: 'match' });
    expect(s.platformText).not.toHaveBeenCalled();
  });
});
