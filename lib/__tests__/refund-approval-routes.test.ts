/**
 * Refund fix PR 5 (AT-34b, AT-18b, AT-35b, AT-36, handler side): the admin
 * routes for the refund approval gate, the "already sent / not sent" answers,
 * reject with a choice, release of withheld money, the split list and the
 * owed summary, and the N24 / N14 emails. Real route handlers; the database
 * is a stand-in that records each call. The database functions themselves
 * (step-up consumption, locks, figures) are proven on real PostgreSQL in
 * refund-approval-routes.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { EMAIL_LOGO_URL } from '@/lib/email/templates';

type Row = Record<string, any>;
const st = vi.hoisted(() => ({
  role: 'admin' as string, sessionId: 'sess-1' as string | undefined,
  rpc: [] as [string, Row][], rpcAnswer: {} as Record<string, { data?: unknown; error?: { message: string } | null }>,
  rows: {} as Record<string, unknown>, mails: [] as Row[], dispatched: [] as string[], rebuilt: [] as unknown[],
  dispatchState: 'success' as string, dispatchThrows: false, dispatchMessage: undefined as string | undefined, dispatchProviderReason: false, stepUp: [] as unknown[][], figures: {} as Record<string, unknown>,
}));

vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: vi.fn(async (_r: unknown, opts?: { requiredRole?: string | string[] }) => {
    const need = opts?.requiredRole ? (Array.isArray(opts.requiredRole) ? opts.requiredRole : [opts.requiredRole]) : null;
    if (need && !need.includes(st.role)) return null;
    return { id: 'admin-1', userId: 'admin-1', role: st.role, aal: 'aal2', sessionId: st.sessionId };
  }),
}));
vi.mock('@/lib/admin-step-up', () => ({
  consumeStepUpOrPasskeyWaiver: vi.fn(async (...a: unknown[]) => { st.stepUp.push(a); return 'consumed'; }),
  consumeStepUp: vi.fn(async (...a: unknown[]) => { st.stepUp.push(a); return true; }),
  StepUpError: class extends Error {},
}));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn(async () => undefined) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async (m: Row) => { st.mails.push(m); return { success: true }; }) }));
vi.mock('@/lib/payments/refund-handler', () => ({
  dispatchApprovedRefund: vi.fn(async (id: string) => {
    st.dispatched.push(id);
    if (st.dispatchThrows) throw new Error('provider down');
    return { success: st.dispatchState === 'success', refundId: id, state: st.dispatchState,
      ...(st.dispatchState === 'success' ? {} : { errorMessage: st.dispatchMessage ?? 'Refund outcome unknown' }),
      ...(st.dispatchProviderReason ? { providerReason: true } : {}) };
  }),
}));
vi.mock('@/lib/payouts/rebuild', () => ({ rebuildStoppedPayouts: vi.fn(async (_s: unknown, cause: unknown) => { st.rebuilt.push(cause); return []; }) }));

/** A Supabase stand-in: rpc answers from st.rpcAnswer; table reads answer st.rows[table]. */
function fakeService() {
  const from = (table: string) => {
    const q: Row = {};
    for (const m of ['select', 'eq', 'in', 'is', 'order', 'range', 'not', 'gte', 'lt', 'limit', 'update', 'insert']) q[m] = () => q;
    const row = () => st.rows[table];
    q.single = async () => ({ data: Array.isArray(row()) ? (row() as unknown[])[0] ?? null : row() ?? null, error: null });
    q.maybeSingle = q.single;
    q.then = (a: any, b: any) => Promise.resolve({ data: Array.isArray(row()) ? row() : row() ? [row()] : [], error: null }).then(a, b);
    return q;
  };
  return {
    from,
    rpc: async (name: string, args: Row) => {
      st.rpc.push([name, args]);
      if (name === 'svc_payout_figures') {
        const f = st.figures[`${args.p_business_id}:${args.p_currency}`] ?? { owed_now: 0, debt_view: 0 };
        return { data: f, error: null };
      }
      return st.rpcAnswer[name] ?? { data: null, error: null };
    },
  };
}
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => fakeService() }));

const REFUND = '11111111-1111-4111-8111-111111111111';
const PAYOUT = '22222222-2222-4222-8222-222222222222';
const STEP = '33333333-3333-4333-8333-333333333333';
/** Intl puts a non-breaking space between the currency code and the amount. */
const plain = (m: Row): Row => ({ ...m, subject: String(m.subject).replace(/\u00a0/g, ' '), html: String(m.html ?? '').replace(/\u00a0/g, ' ') });
const post = (body: unknown) => new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  Object.assign(st, { role: 'admin', sessionId: 'sess-1', rpc: [], rpcAnswer: {}, rows: {}, mails: [], dispatched: [], rebuilt: [],
    dispatchState: 'success', dispatchThrows: false, dispatchMessage: undefined, dispatchProviderReason: false, stepUp: [], figures: {} });
  st.rows = {
    refunds: { id: REFUND, amount: 100000, business_id: 'b1', payment_id: 'pay-1' },
    payments: { currency: 'NGN' },
    businesses: { name: 'Mama Put', owner_id: 'owner-1' },
    profiles: { email: 'owner@shop.test' },
  };
  process.env.ENABLE_PAYOUTS = 'true';
});

describe('decide a waiting refund (AT-34b)', () => {
  const decide = async (body: unknown) => {
    const { POST } = await import('@/app/api/admin/refunds/[id]/decide/route');
    const res = await POST(post(body), params(REFUND));
    return { status: res.status, body: await res.json() };
  };

  it('admins only; a grant id and the admin session are required (the function consumes the grant)', async () => {
    st.role = 'finance';
    expect((await decide({ decision: 'approve', reason: 'ok', stepUpId: STEP })).status).toBe(403);
    st.role = 'admin';
    expect(await decide({ decision: 'approve', reason: 'ok' })).toMatchObject({ status: 403, body: { code: 'step_up_required' } });
    st.sessionId = undefined;
    expect(await decide({ decision: 'approve', reason: 'ok', stepUpId: STEP })).toMatchObject({ status: 403, body: { code: 'step_up_required' } });
    expect(st.rpc).toEqual([]);
  });

  it('approve: the function gets the admin, session, grant, decision and reason; then the refund is sent at once (N14 goes from the send, once, refund fix PR 7a)', async () => {
    st.rpcAnswer.svc_decide_waiting_refund = { data: { status: 'approved', owing_now: 97000 } };
    const r = await decide({ decision: 'approve', reason: '  Checked with the shop  ', stepUpId: STEP });
    expect(r).toEqual({ status: 200, body: { success: true, status: 'approved', owing_now: 97000, state: 'success' } });
    expect(st.rpc[0]).toEqual(['svc_decide_waiting_refund', { p_refund_id: REFUND, p_admin_id: 'admin-1', p_session_id: 'sess-1',
      p_step_up_id: STEP, p_decision: 'approve', p_reason: '  Checked with the shop  ' }]);
    expect(st.dispatched).toEqual([REFUND]);
    // The route sends no N14 itself: the send (dispatchApprovedRefund, mocked here) sends it through its mark.
    expect(st.mails).toEqual([]);
    expect(st.rebuilt).toEqual([]);
  });

  it('approve, then the send fails: still approved (sent later), no N14 yet', async () => {
    st.rpcAnswer.svc_decide_waiting_refund = { data: { status: 'approved', owing_now: 97000 } };
    st.dispatchThrows = true;
    expect(await decide({ decision: 'approve', reason: 'ok', stepUpId: STEP })).toMatchObject({ status: 200, body: { status: 'approved', state: 'pending' } });
    expect(st.mails).toEqual([]);
    st.dispatchThrows = false; st.dispatchState = 'provider_ambiguous'; st.dispatched = [];
    // Not finished at the provider: the state comes back (the admin screen shows its words), no internal message (refund fix PR 6b).
    const ambiguous = await decide({ decision: 'approve', reason: 'ok', stepUpId: STEP });
    expect(ambiguous).toMatchObject({ status: 200, body: { state: 'provider_ambiguous' } });
    expect(ambiguous.body).not.toHaveProperty('message');
    expect(st.mails).toEqual([]);
  });

  it('the response shape (refund fix PR 6b, R8.5): `message` only for a failed refund with the provider\'s own reason (B12); internal texts never', async () => {
    st.rpcAnswer.svc_decide_waiting_refund = { data: { status: 'approved', owing_now: 97000 } };
    st.dispatchState = 'failed'; st.dispatchMessage = 'Card issuer declined the refund'; st.dispatchProviderReason = true;
    expect(await decide({ decision: 'approve', reason: 'ok', stepUpId: STEP })).toEqual({ status: 200,
      body: { success: true, status: 'approved', owing_now: 97000, state: 'failed', message: 'Card issuer declined the refund' } });
    // Failed, but with Waaiio's own text (not the provider's reason): no message, so the screen shows B11.
    for (const internal of ['Direct transfers cannot be provider-refunded', 'Refund row not found after claim', 'Gateway refund failed']) {
      st.dispatchMessage = internal; st.dispatchProviderReason = false;
      expect(await decide({ decision: 'approve', reason: 'ok', stepUpId: STEP })).toEqual({ status: 200,
        body: { success: true, status: 'approved', owing_now: 97000, state: 'failed' } });
    }
    st.dispatchMessage = undefined;
    for (const state of ['pending', 'provider_ambiguous', 'provider_pending', 'provider_success_unfinalized']) {
      st.dispatchState = state;
      expect(await decide({ decision: 'approve', reason: 'ok', stepUpId: STEP })).toEqual({ status: 200,
        body: { success: true, status: 'approved', owing_now: 97000, state } });
    }
    // A send that throws: pending, no message.
    st.dispatchThrows = true;
    expect(await decide({ decision: 'approve', reason: 'ok', stepUpId: STEP })).toEqual({ status: 200,
      body: { success: true, status: 'approved', owing_now: 97000, state: 'pending' } });
  });

  it('decline: final; the payouts the gate stopped are rebuilt; the shop gets N14 with the reason; nothing is sent', async () => {
    st.rpcAnswer.svc_decide_waiting_refund = { data: { status: 'declined', owing_now: 0 } };
    const r = await decide({ decision: 'decline', reason: 'Not a real return', stepUpId: STEP });
    expect(r).toEqual({ status: 200, body: { success: true, status: 'declined', owing_now: 0 } });
    expect(st.dispatched).toEqual([]);
    expect(st.rebuilt).toEqual([{ refundId: REFUND }]);
    expect(st.mails.map(plain)).toEqual([expect.objectContaining({ to: 'owner@shop.test',
      subject: 'Your refund of NGN 100,000 was not approved: Not a real return. Please contact Waaiio.' })]);
  });

  it('refusals and step-up errors get codes and the Owner-approved words, never a 500', async () => {
    for (const [msg, status, code, words] of [
      ['refund_decision_refused: not_waiting', 409, 'refund_not_waiting', 'This refund was already decided.'],
      ['refund_decision_refused: not_found', 404, 'refund_not_found', 'Refund not found.'],
      ['refund_decision_refused: reason_required', 400, 'refund_reason_required', 'Enter a reason (up to 500 characters).'],
      ['refund_decision_refused: invalid_decision', 400, 'refund_invalid_decision', 'Choose approve or decline.'],
      // An unknown refusal code shows as it is.
      ['refund_decision_refused: something_new', 409, 'refund_something_new', 'something_new'],
      ['step_up_invalid', 403, 'step_up_required', undefined],
      ['step_up_consumed', 403, 'step_up_required', undefined],
      ['step_up_stale', 403, 'step_up_stale', undefined],
    ] as const) {
      st.rpcAnswer.svc_decide_waiting_refund = { data: null, error: { message: msg } };
      const r = await decide({ decision: 'decline', reason: 'x', stepUpId: STEP });
      expect(r).toMatchObject({ status, body: { code } });
      if (words) expect(r.body.error).toBe(words);
    }
    // The route's own checks and a server error.
    expect(await decide({ decision: 'maybe', reason: 'x', stepUpId: STEP })).toMatchObject({ status: 400, body: { code: 'invalid_decision', error: 'Choose approve or decline.' } });
    expect(await decide({ decision: 'decline', reason: '  ', stepUpId: STEP })).toMatchObject({ status: 400, body: { code: 'reason_required', error: 'Enter a reason (up to 500 characters).' } });
    st.rpcAnswer.svc_decide_waiting_refund = { data: null, error: { message: 'connection reset' } };
    expect(await decide({ decision: 'decline', reason: 'x', stepUpId: STEP })).toMatchObject({ status: 500, body: { error: 'The decision was not saved. Please try again.' } });
    expect(st.dispatched).toEqual([]);
    expect(st.mails).toEqual([]);
  });
});

describe('N24: admins are told once when a refund starts waiting', () => {
  it('claims the mark, sends N24 to hello@ with no link, token or customer data, then stamps it', async () => {
    st.figures['b1:NGN'] = { owed_now: -97000, debt_view: -97000 };
    st.rpcAnswer.svc_claim_email_mark = { data: { status: 'claimed', mark_id: 'mark-1', kind: 'N24' } };
    const { sendRefundWaitingAlert } = await import('@/lib/payments/refund-approval-notify');
    const { createServiceClient } = await import('@/lib/supabase/service');
    expect(await sendRefundWaitingAlert(createServiceClient(), REFUND)).toBe('sent');
    expect(st.rpc.map(c => c[0])).toEqual(['svc_claim_email_mark', 'svc_payout_figures', 'svc_set_email_mark_payload', 'svc_stamp_email_mark']);
    // The email is saved on its mark for the one retry: subject and text, never the address (R6).
    expect(Object.keys(st.rpc[2][1]).sort()).toEqual(['p_mark_id', 'p_subject', 'p_text']);
    expect(st.rpc[0][1]).toEqual({ p_kind: 'N24', p_refund_id: REFUND, p_business_id: 'b1', p_currency: 'NGN' });
    expect(st.mails).toHaveLength(1);
    const m = plain(st.mails[0]);
    expect(m.to).toBe('hello@waaiio.com');
    expect(m.subject).toBe('Refund waiting for approval: Mama Put');
    expect(m.html).toContain('Mama Put asked to refund NGN 100,000. It would leave the shop owing NGN 97,000. Approve or decline it in Admin, Payments.');
    // The layout's logo image (an <img src>, not a link) is the only address allowed.
    expect(m.html).toContain(`src="${EMAIL_LOGO_URL}"`);
    expect(m.html.split(EMAIL_LOGO_URL).join('')).not.toMatch(/href=|token|https?:\/\/(?!www\.w3)/i);
    expect(m.noRetry).toBe(true);
  });

  it('already sent or in progress: nothing sent; refused figures: not sent (retried once later), never a wrong figure', async () => {
    const { sendRefundWaitingAlert } = await import('@/lib/payments/refund-approval-notify');
    const { createServiceClient } = await import('@/lib/supabase/service');
    for (const status of ['already_sent', 'in_progress']) {
      st.rpcAnswer.svc_claim_email_mark = { data: { status } };
      expect(await sendRefundWaitingAlert(createServiceClient(), REFUND)).toBe('skipped');
    }
    st.rpcAnswer.svc_claim_email_mark = { data: { status: 'claimed', mark_id: 'mark-1' } };
    st.figures['b1:NGN'] = { refused: 'accounting_hold' };
    expect(await sendRefundWaitingAlert(createServiceClient(), REFUND)).toBe('failed');
    expect(st.mails).toEqual([]);
    expect(st.rpc.map(c => c[0])).not.toContain('svc_stamp_email_mark');
  });
});

describe('"I already sent it" / "I have not sent it" (B9, W16, AT-18b)', () => {
  const answer = async (route: 'record-sent' | 'cancel-unsent', body: unknown) => {
    const mod = route === 'record-sent'
      ? await import('@/app/api/admin/payouts/[id]/record-sent/route')
      : await import('@/app/api/admin/payouts/[id]/cancel-unsent/route');
    const res = await mod.POST(post(body), params(PAYOUT));
    return { status: res.status, body: await res.json() };
  };

  it('payouts off: 503; attestation and the reference or reason are required; a grant is required', async () => {
    process.env.ENABLE_PAYOUTS = 'false';
    expect((await answer('record-sent', { reference: 'R', attestation: true, stepUpId: STEP })).status).toBe(503);
    process.env.ENABLE_PAYOUTS = 'true';
    expect(await answer('record-sent', { reference: 'R', stepUpId: STEP })).toMatchObject({ status: 400, body: { code: 'attestation_required', error: 'Tick the box to confirm.' } });
    expect(await answer('record-sent', { attestation: true, stepUpId: STEP })).toMatchObject({ status: 400, body: { code: 'transfer_reference_required', error: 'Enter the transfer reference (up to 100 characters).' } });
    expect(await answer('cancel-unsent', { attestation: true, stepUpId: STEP })).toMatchObject({ status: 400, body: { code: 'reason_required', error: 'Enter a reason (up to 500 characters).' } });
    expect(await answer('record-sent', { reference: 'R', attestation: true })).toMatchObject({ status: 403, body: { code: 'step_up_required' } });
    expect(st.rpc).toEqual([]);
  });

  it('sent: svc_record_payout_sent with the reference (canonical keys attestation and reference); the shortfall comes back for N6', async () => {
    st.rpcAnswer.svc_record_payout_sent = { data: { status: 'paid', shortfall: 97000 } };
    expect(await answer('record-sent', { reference: 'BANK-1', attestation: true, stepUpId: STEP }))
      .toEqual({ status: 200, body: { success: true, status: 'paid', shortfall: 97000 } });
    expect(st.rpc[0]).toEqual(['svc_record_payout_sent', { p_payout_id: PAYOUT, p_admin_id: 'admin-1', p_session_id: 'sess-1',
      p_step_up_id: STEP, p_attestation: true, p_reference: 'BANK-1' }]);
  });

  it('not sent: svc_cancel_unsent_payout, then the payout is rebuilt for its dates from the refund that changed it', async () => {
    st.rpcAnswer.svc_cancel_unsent_payout = { data: { status: 'rejected', stopped: true } };
    st.rows.business_payouts = { stopped_by_refund_id: REFUND, stopped_by_outside_event_id: null };
    expect(await answer('cancel-unsent', { reason: 'Not sent', attestation: true, stepUpId: STEP })).toMatchObject({ status: 200, body: { status: 'rejected' } });
    expect(st.rpc[0][0]).toBe('svc_cancel_unsent_payout');
    expect(st.rpc[0][1]).toMatchObject({ p_reason: 'Not sent', p_attestation: true });
    expect(st.rebuilt).toEqual([{ refundId: REFUND }]);
  });

  it('database refusals get codes and the Owner-approved words', async () => {
    for (const [msg, status, code, words] of [
      ['payout_confirm_would_pass', 409, 'payout_confirm_would_pass', 'No refund changed this payout. Use Confirm Settlement.'],
      ['payout_not_approved_bank', 409, 'payout_not_approved_bank', 'This payout has changed. Reload the page.'],
      ['merchant_accounting_held', 409, 'merchant_accounting_held', 'This shop is on accounting hold.'],
      ['payout_not_found', 404, 'payout_not_found', 'Payout not found.'],
      ['step_up_stale', 403, 'step_up_stale', undefined],
    ] as const) {
      st.rpcAnswer.svc_record_payout_sent = { data: null, error: { message: msg } };
      const r = await answer('record-sent', { reference: 'R', attestation: true, stepUpId: STEP });
      expect(r).toMatchObject({ status, body: { code } });
      if (words) expect(r.body.error).toBe(words);
    }
    st.rpcAnswer.svc_record_payout_sent = { data: null, error: { message: 'connection reset' } };
    expect(await answer('record-sent', { reference: 'R', attestation: true, stepUpId: STEP })).toMatchObject({ status: 500, body: { error: 'The answer was not saved. Please try again.' } });
  });
});

describe('release withheld money (N17, AT-35b)', () => {
  it('a grant is required; the function gets the admin and session; refusals get codes', async () => {
    const { POST } = await import('@/app/api/admin/payouts/[id]/release-withheld/route');
    expect((await POST(post({}), params(PAYOUT))).status).toBe(403);
    st.rpcAnswer.svc_release_withheld_payout = { data: { status: 'released', amount: 95400 } };
    const ok = await POST(post({ stepUpId: STEP }), params(PAYOUT));
    expect([ok.status, await ok.json()]).toEqual([200, { success: true, status: 'released', amount: 95400 }]);
    expect(st.rpc[0]).toEqual(['svc_release_withheld_payout', { p_payout_id: PAYOUT, p_admin_id: 'admin-1', p_session_id: 'sess-1', p_step_up_id: STEP }]);
    st.rpcAnswer.svc_release_withheld_payout = { data: null, error: { message: 'release_refused: not_withheld' } };
    const refused = await POST(post({ stepUpId: STEP }), params(PAYOUT));
    expect([refused.status, await refused.json()]).toEqual([409, { error: 'This payout is no longer withheld.', code: 'release_not_withheld' }]);
    st.rpcAnswer.svc_release_withheld_payout = { data: null, error: { message: 'release_refused: not_found' } };
    const gone = await POST(post({ stepUpId: STEP }), params(PAYOUT));
    expect([gone.status, await gone.json()]).toEqual([404, { error: 'Payout not found.', code: 'release_not_found' }]);
    st.rpcAnswer.svc_release_withheld_payout = { data: null, error: { message: 'connection reset' } };
    const failed = await POST(post({ stepUpId: STEP }), params(PAYOUT));
    expect([failed.status, await failed.json()]).toEqual([500, { error: 'The money was not released. Please try again.' }]);
  });
});

describe('reject with a choice (N15, AT-35b)', () => {
  const reject = async (body: unknown) => {
    st.rows.business_payouts = { id: PAYOUT, business_id: 'b1', net_amount: 95400, currency: 'NGN', status: 'pending', transfer_method: null };
    st.rpcAnswer.svc_reject_payout_choice = { data: { rejected_id: PAYOUT, adjustments_released: 0, withheld: (body as Row).withhold === true } };
    const { POST } = await import('@/app/api/admin/payouts/[id]/reject/route');
    const res = await POST(post(body), params(PAYOUT));
    return { status: res.status, body: await res.json() };
  };

  it('withhold: the step-up is bound to the choice and the database withholds', async () => {
    expect((await reject({ reason: 'Fraud', withhold: true, stepUpId: STEP })).status).toBe(200);
    expect(st.stepUp[0]).toEqual([expect.anything(), STEP, 'payout_reject', PAYOUT, { reason: 'Fraud', withhold: true }]);
    expect(st.rpc.find(c => c[0] === 'svc_reject_payout_choice')![1]).toEqual({ p_payout_id: PAYOUT, p_reason: 'Fraud', p_withhold: true, p_admin_id: 'admin-1' });
  });

  it('pay later: bound to withhold false; no choice sent: bound as before, pay later', async () => {
    await reject({ reason: 'Wrong bank', withhold: false, stepUpId: STEP });
    expect(st.stepUp[0][4]).toEqual({ reason: 'Wrong bank', withhold: false });
    st.stepUp = []; st.rpc = [];
    await reject({ reason: 'Wrong bank', stepUpId: STEP });
    expect(st.stepUp[0][4]).toEqual({ reason: 'Wrong bank' });
    expect(st.rpc.find(c => c[0] === 'svc_reject_payout_choice')![1].p_withhold).toBe(false);
  });

  it('a choice that is not true or false is refused before any step-up', async () => {
    expect((await reject({ reason: 'x', withhold: 'yes', stepUpId: STEP })).status).toBe(400);
    expect(st.stepUp).toEqual([]);
  });
});

describe('split shops with a balance (N18, AT-36) and the owed summary (N10)', () => {
  beforeEach(() => {
    st.rows.businesses = [
      { id: 'owed', name: 'Owed Shop', payout_mode: 'direct_split' },
      { id: 'owes', name: 'Owes Shop', payout_mode: 'direct_split' },
      { id: 'even', name: 'Even Shop', payout_mode: 'direct_split' },
    ];
    st.rows.platform_fees = [{ payment_id: 'p1', created_at: '2026-11-03T10:00:00Z' }];
    st.rows.payments = [{ id: 'p1', currency: 'NGN' }];
    st.figures = { 'owed:NGN': { owed_now: 95400, debt_view: 95400 }, 'owes:NGN': { owed_now: -97000, debt_view: -97000 }, 'even:NGN': { owed_now: 0, debt_view: 0 } };
  });

  it('admin and finance only; lists split shops owed or owing, from the one sum', async () => {
    const { GET } = await import('@/app/api/admin/payouts/split-balances/route');
    st.role = 'support';
    expect((await GET(new NextRequest('http://localhost/x'))).status).toBe(403);
    st.role = 'finance';
    const res = await GET(new NextRequest('http://localhost/x'));
    expect((await res.json()).shops).toEqual([
      { business_id: 'owed', name: 'Owed Shop', payout_mode: 'direct_split', currency: 'NGN', owed_now: 95400, debt: 0 },
      { business_id: 'owes', name: 'Owes Shop', payout_mode: 'direct_split', currency: 'NGN', owed_now: -97000, debt: 97000 },
    ]);
  });

  it('owed summary: owed now (above 0) and what shops owe, per currency, not filtered by date; refused shops apart', async () => {
    st.figures['even:NGN'] = { refused: 'old_records' };
    const { GET } = await import('@/app/api/admin/payouts/owed-summary/route');
    const res = await GET(new NextRequest('http://localhost/x?from=2026-01-01'));
    expect(await res.json()).toEqual({
      currencies: { NGN: { owed_now: 95400, owed_by_shops: 97000, shops: 2 } },
      refused: [{ business_id: 'even', name: 'Even Shop', currency: 'NGN', reason: 'old_records' }],
    });
  });

  it('a failed read answers 500 with the Owner-approved words (B8, B9)', async () => {
    Object.defineProperty(st.rows, 'businesses', { get() { throw new Error('read failed'); }, configurable: true });
    const split = await (await import('@/app/api/admin/payouts/split-balances/route')).GET(new NextRequest('http://localhost/x'));
    expect([split.status, await split.json()]).toEqual([500, { error: 'Split shop balances could not be read.' }]);
    const owed = await (await import('@/app/api/admin/payouts/owed-summary/route')).GET(new NextRequest('http://localhost/x'));
    expect([owed.status, await owed.json()]).toEqual([500, { error: 'Owed now could not be read.' }]);
  });
});
