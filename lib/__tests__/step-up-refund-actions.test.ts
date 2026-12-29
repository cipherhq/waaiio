/**
 * AT-32 (M572): refund and payout fix step-up actions, plus M665 and M671 Titan actions.
 *
 *  - none (agent pay actions included) is passkey-waivable: even a trusted, fresh passkey session must
 *    present a step-up (the real consumeStepUpOrPasskeyWaiver, with the
 *    passkey window forced open);
 *  - the prepare route accepts each of them (the real route handler) and the
 *    TypeScript list matches the current database action list exactly;
 *  - a stale, consumed, mismatched or other-action step-up is refused inside
 *    the database functions: proven on real PostgreSQL in
 *    payout-create-settle.pg.test.ts and outside-refunds.pg.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';

const { state } = vi.hoisted(() => ({ state: { prepared: [] as unknown[][], audits: [] as Record<string, unknown>[] } }));

vi.mock('@/lib/admin-passkey', async (orig) => ({
  ...(await orig() as object),
  passkeySessionStatus: vi.fn(async () => ({ withinWindow: true, trusted: true })),
}));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn((e: Record<string, unknown>) => { state.audits.push(e); }) }));
vi.mock('@/lib/admin-mfa-transport', () => ({ verifyTotpOnSingleConnection: vi.fn(async () => { throw new Error('not used'); }) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => { throw new Error('no database in this test'); } }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: vi.fn(async () => ({ id: 'a1', userId: 'u1', role: 'admin', aal: 'aal2', sessionId: 's1' })) }));
vi.mock('@/lib/admin-cors', () => ({ adminCorsHeaders: () => ({}) }));
vi.mock('@/lib/admin-step-up', async (orig) => {
  const real = await orig() as Record<string, unknown>;
  return { ...real, prepareStepUp: vi.fn(async (...args: unknown[]) => { state.prepared.push(args); return { stepUpId: 'su', factorId: 'f', challengeId: 'c', method: 'totp' }; }) };
});

import { PASSKEY_WAIVABLE_ACTIONS } from '@/lib/admin-passkey';

const NEW_ACTIONS = ['payout_record_sent', 'payout_cancel_unsent', 'refund_record_outside', 'refund_outside_close',
  'refund_debt_approve', 'payout_release_withheld', 'debt_writeoff_prepare', 'debt_writeoff_approve'] as const;
const DVA_ACTIONS = ['titan_dva_test_configure', 'titan_dva_shop_enrollment', 'titan_dva_test_rollout', 'titan_dva_refund_reserve'] as const;
const RECOVERY_ACTIONS = ['titan_dva_test_authorize_held_recovery', 'titan_dva_test_reconcile_held'] as const;
const REPAIR_ACTIONS = ['titan_dva_test_repair_confirmation'] as const;
// M688 (Waaiio Delivery PR-5b) added these two to the prepare route's VALID_ACTIONS and the DB CHECK,
// alongside the existing delivery_desk_action. They are prepared through the generic prepare route.
const DELIVERY_ACTIONS = ['delivery_stop_clear', 'delivery_report_settings'] as const;
// #1614 F14 (M712 + M715): agent pay actions, prepared through the generic prepare route and
// consumed inside the agent_private.admin_* database functions.
const AGENT_ACTIONS = ['agent_manage', 'agent_payout_generate', 'agent_payout_mark_paid'] as const;
const CHECKED_ACTIONS = [...NEW_ACTIONS, ...DVA_ACTIONS, ...RECOVERY_ACTIONS, ...REPAIR_ACTIONS, ...AGENT_ACTIONS];
const admin = { id: 'a1', userId: 'u1', role: 'admin', aal: 'aal2', sessionId: 's1' } as never;

beforeEach(() => { state.prepared = []; state.audits = []; });

describe('AT-32 refund and payout fix step-up actions', () => {
  it('none of the refund, payout or Titan actions is passkey-waivable', () => {
    for (const a of CHECKED_ACTIONS) expect({ a, waivable: PASSKEY_WAIVABLE_ACTIONS.has(a as never) }).toEqual({ a, waivable: false });
  });

  it('a trusted, fresh passkey session still needs a step-up for each of them; no waiver is recorded', async () => {
    const { consumeStepUpOrPasskeyWaiver, StepUpError } = await vi.importActual<typeof import('@/lib/admin-step-up')>('@/lib/admin-step-up');
    for (const a of CHECKED_ACTIONS) {
      await expect(consumeStepUpOrPasskeyWaiver(admin, undefined, a, 'target', {})).rejects.toBeInstanceOf(StepUpError);
    }
    expect(state.audits.filter(e => e.action === 'step_up_waived_passkey')).toEqual([]);
    // For comparison, a waivable action in the same session is waived.
    expect(await consumeStepUpOrPasskeyWaiver(admin, undefined, 'payout_generate', null, {})).toBe('waived');
  });

  it('the prepare route accepts each of them', async () => {
    const { POST } = await import('@/app/api/admin/step-up/prepare/route');
    for (const a of CHECKED_ACTIONS) {
      const res = await POST(new NextRequest('http://localhost/api/admin/step-up/prepare', { method: 'POST',
        body: JSON.stringify({ actionType: a, targetId: 'target', params: { reason: 'x' } }) }));
      expect({ a, status: res.status }).toEqual({ a, status: 200 });
    }
    expect(state.prepared.map(p => p[1])).toEqual(CHECKED_ACTIONS);
  });

  it('the TypeScript action list matches M672 exactly and retains previous actions', () => {
    const actionsIn = (migration: string) => {
      const sql = readFileSync(`supabase/migrations/${migration}`, 'utf8');
      const check = sql.slice(sql.indexOf('ADD CONSTRAINT admin_step_up_authorizations_action_type_check'));
      return [...check.slice(0, check.indexOf('));')).matchAll(/'([a-z_]+)'/g)].map(m => m[1]).sort();
    };
    const priorActions = actionsIn('622_late_payment_tell_and_close.sql');
    const m665Actions = actionsIn('665_titan_dva_staging_administration.sql');
    expect(m665Actions).toEqual([...priorActions, ...DVA_ACTIONS].sort());
    const m671Actions = actionsIn('671_titan_dva_fee_held_recovery.sql');
    expect(m671Actions).toEqual([...m665Actions, ...RECOVERY_ACTIONS].sort());
    const dbActions = actionsIn('672_titan_dva_confirmation_provenance.sql');
    expect(dbActions).toEqual([...m671Actions, ...REPAIR_ACTIONS].sort());
    const route = readFileSync('app/api/admin/step-up/prepare/route.ts', 'utf8');
    const list = route.slice(route.indexOf('const VALID_ACTIONS'), route.indexOf('];', route.indexOf('const VALID_ACTIONS')));
    const tsActions = [...list.matchAll(/'([a-z_]+)'/g)].map(m => m[1]).sort();
    expect(tsActions).toEqual([...dbActions, ...DELIVERY_ACTIONS, ...AGENT_ACTIONS].sort());
    // The agent actions are in the live CHECK (M712 added mark-paid; M715 the other two).
    const m715Actions = actionsIn('715_agent_pay_admin.sql');
    for (const a of AGENT_ACTIONS) expect(m715Actions).toContain(a);
    for (const a of CHECKED_ACTIONS.filter(x => !(AGENT_ACTIONS as readonly string[]).includes(x))) expect(dbActions).toContain(a);
  });
});
