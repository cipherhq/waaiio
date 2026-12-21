import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { createMemoryDb } from '@/lib/__tests__/helpers/memory-db';
import { createMockContext, getStep } from '@/lib/bot/flows/__tests__/helpers';
import { orderingFlow } from '@/lib/bot/flows/ordering.flow';
import { checkDvaPaymentForOrder, LATE_IVE_PAID_RETRY } from '../../late-payment-ive-paid';
import { recoverByOrderReference, recoverByPaymentReference } from '../../stale-payment-recovery';
import { lateDueDate, lw18, resolvedChatText } from '../../late-payment-words';

const reconcilePayment = vi.hoisted(() => vi.fn());
vi.mock('@/lib/payments/reconcile', () => ({ reconcilePayment }));
vi.mock('@/lib/logger', () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: { ...l, withContext: () => l } };
});

const orderId = '11111111-1111-4111-8111-111111111111';
const businessId = '22222222-2222-4222-8222-222222222222';
const customerId = '33333333-3333-4333-8333-333333333333';
const paymentId = '44444444-4444-4444-8444-444444444444';
const otherCustomerId = '55555555-5555-4555-8555-555555555555';
const ref = 'WA-OR-7777';
const gatewayRef = 'original-card-link';
const businessName = 'Synthetic Shop';
const w30Created = '2026-12-14T10:00:00.000Z';
const reviewText = lw18({ ref, biz: businessName, date: lateDueDate(w30Created) });
const settledText = resolvedChatText(businessName);
const scope = { orderId, businessId, customerId };

function fixture(status: string, options: {
  paymentStatus?: string; oldPayment?: boolean; noPayment?: boolean; createdAt?: string | null;
  late?: boolean; rpcError?: boolean;
} = {}) {
  const payment = {
    id: paymentId, order_id: orderId, business_id: businessId, user_id: customerId, gateway_reference: gatewayRef,
    amount: 1000, status: options.paymentStatus || 'pending',
    created_at: new Date(Date.now() - (options.oldPayment ? 3 * 86400000 : 1000)).toISOString(),
  };
  const db = createMemoryDb({
    businesses: [{ id: businessId, name: businessName }],
    orders: [{ id: orderId, business_id: businessId, user_id: customerId, reference_code: ref, status: 'pending',
      delivery_phone: '+2348100000000' }],
    payments: options.noPayment ? [] : [payment],
    late_payments: options.late ? [{
      id: 'late', payment_id: paymentId, order_id: orderId, business_id: businessId,
      kind: 'late', reason: 'order_closed', state: 'open', custody: 'waaiio_held', created_at: w30Created,
    }] : [],
  });
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name !== 'svc_dva_ive_paid') throw new Error('Unexpected RPC');
    if (args.p_customer_id === null) {
      expect(args).toEqual({ p_order_id: orderId, p_business_id: businessId, p_customer_id: null });
      return {data:{status:db.tables.orders[0].user_id === null && status === 'none' ? 'none' : 'invalid'},error:null};
    }
    expect(args).toEqual({ p_order_id: orderId, p_business_id: businessId, p_customer_id: customerId });
    return { data: { status, created_at: options.createdAt === undefined ? w30Created : options.createdAt, ...(status==='finalized'?{amount:1000,reference_code:ref}:{}) },
      error: options.rpcError ? { code: 'connection_error' } : null };
  });
  const client = Object.assign(db, { rpc }) as unknown as SupabaseClient;
  const recoveryContext = { supabase: client, businessId, userId: customerId, phone: '+2348100000000', countryCode: 'NG' as const };
  const orderContext = createMockContext({
    supabase: client,
    session: { id: 'session', business_id: businessId, user_id: customerId, current_step: 'await_order_payment',
      version: 0, session_data: { order_id: orderId, payment_reference: gatewayRef, reference_code: ref } },
  });
  return { client, db, rpc, recoveryContext, orderContext };
}

beforeEach(() => {
  vi.clearAllMocks();
  reconcilePayment.mockResolvedValue({ providerOutcome: 'not_paid' });
});

describe('Titan DVA unfinalized receipt answers', () => {
  it.each([
    ['review', reviewText], ['returning', reviewText], ['returned', settledText], ['reversed', settledText],
  ])('formats %s from the scoped authority, identically on all three paths', async (status, text) => {
    const f = fixture(status);
    await expect(checkDvaPaymentForOrder(f.client, scope)).resolves.toEqual({ text });
    await expect(recoverByPaymentReference(f.recoveryContext, gatewayRef)).resolves.toEqual({ type: 'not_found', message: text });
    await expect(recoverByOrderReference(f.recoveryContext, ref)).resolves.toEqual({ type: 'not_found', message: text });
    const result = await getStep(orderingFlow, 'await_order_payment').validate('i_paid', f.orderContext);
    expect(result).toEqual({ valid: false, persistSessionDataOnFailure: true, errorMessage: text });
    expect(f.orderContext.session.session_data._payment_retry_blocked).toBe(true);
    expect(f.orderContext.session.session_data._late_payment_recorded).toBe(true);
    expect(text).not.toMatch(/Payment Confirmed|Get New Link|Type \*order\*/i);
    expect(f.db.writes).toHaveLength(0);
  });

  it('protects a DVA payment older than the normal 24-hour card window', async () => {
    const f = fixture('review', { paymentStatus: 'success', oldPayment: true });
    await expect(recoverByOrderReference(f.recoveryContext, ref)).resolves.toEqual({ type: 'not_found', message: reviewText });
    expect(reconcilePayment).not.toHaveBeenCalled();
  });

  it('preserves successful finalized and ordinary payment answers when authority has no unfinalized DVA', async () => {
    const f = fixture('none', { paymentStatus: 'success' });
    expect((await recoverByPaymentReference(f.recoveryContext, gatewayRef)).type).toBe('confirmed');
    expect((await recoverByOrderReference(f.recoveryContext, ref)).type).toBe('confirmed');
    expect(reconcilePayment).not.toHaveBeenCalled();
  });

  it('confirms a finalized DVA order from its stale ordinary pending reference and blocks a fresh link', async () => {
    const f=fixture('finalized');
    const direct=await recoverByPaymentReference(f.recoveryContext,gatewayRef);
    expect(direct).toMatchObject({type:'confirmed',referenceCode:ref,amount:1000});expect(direct.message).toContain('Payment Confirmed');
    expect(await recoverByOrderReference(f.recoveryContext,ref)).toMatchObject({type:'confirmed',referenceCode:ref,amount:1000});
    const step=getStep(orderingFlow,'await_order_payment');
    expect(await step.validate('retry_payment',f.orderContext)).toEqual({valid:true,data:{_action:'payment_confirmed'}});
    expect(f.orderContext.session.session_data._late_payment_recorded).toBeUndefined();
    expect(reconcilePayment).not.toHaveBeenCalled();
  });

  it('preserves not-paid and retry behavior for an ordinary payment', async () => {
    const f = fixture('none');
    expect((await recoverByPaymentReference(f.recoveryContext, gatewayRef)).message).toContain('has not been received yet');
    expect((await recoverByOrderReference(f.recoveryContext, ref)).message).toContain('has not been received yet');
    const step = getStep(orderingFlow, 'await_order_payment');
    expect((await step.validate('i_paid', f.orderContext)).errorMessage).toContain('Get New Link');
    expect(await step.validate('retry_payment', f.orderContext)).toEqual({ valid: true, data: { _retry_payment: true } });
  });

  it.each(['none','review','finalized'])('checks exact metadata-only order authority for an authenticated stale payment (%s)',async(status)=>{
    const f=fixture(status,{paymentStatus:status==='none'?'success':'pending'});
    Object.assign(f.db.tables.payments[0],{order_id:null,metadata:{order_id:orderId}});
    const answer=await recoverByPaymentReference(f.recoveryContext,gatewayRef);
    if (status==='review') expect(answer).toEqual({type:'not_found',message:reviewText});
    else expect(answer).toMatchObject({type:'confirmed',referenceCode:ref,amount:1000});
    expect(f.rpc).toHaveBeenCalledWith('svc_dva_ive_paid',{p_order_id:orderId,p_business_id:businessId,p_customer_id:customerId});
    expect(reconcilePayment).not.toHaveBeenCalled();
  });

  it('preserves legacy phone-only order/payment recovery with no durable DVA linkage', async () => {
    const f = fixture('none', { paymentStatus: 'success' });
    f.db.tables.orders[0].user_id = null;
    f.db.tables.payments[0].user_id = null;
    expect((await recoverByPaymentReference(f.recoveryContext, gatewayRef)).type).toBe('confirmed');
    expect((await recoverByOrderReference(f.recoveryContext, ref)).type).toBe('confirmed');
    f.db.tables.payments[0].user_id = customerId;
    expect((await recoverByPaymentReference(f.recoveryContext, gatewayRef)).type).toBe('confirmed');
    expect(f.rpc).toHaveBeenCalledWith('svc_dva_ive_paid',{p_order_id:orderId,p_business_id:businessId,p_customer_id:null});
  });

  it('retains the duplicate-success alert before sending the DVA hold message', async () => {
    const f = fixture('review', { paymentStatus: 'success' });
    f.db.tables.payments.push({ ...f.db.tables.payments[0], id: 'another-success' });
    await expect(recoverByOrderReference(f.recoveryContext, ref)).resolves.toEqual({ type: 'not_found', message: reviewText });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('INTEGRITY: 2 successful payments'), {
      paymentIds: expect.arrayContaining([paymentId, 'another-success']), alert: 'duplicate_success',
    });
  });

  it('shows retry only on RPC failure, invalid scope/data and missing W30 timestamp', async () => {
    for (const f of [fixture('invalid'), fixture('review', { createdAt: null }), fixture('review', { rpcError: true })]) {
      await expect(checkDvaPaymentForOrder(f.client, scope)).resolves.toEqual({ error: true });
      await expect(recoverByPaymentReference(f.recoveryContext, gatewayRef)).resolves.toEqual({ type: 'error', message: LATE_IVE_PAID_RETRY });
      await expect(recoverByOrderReference(f.recoveryContext, ref)).resolves.toEqual({ type: 'error', message: LATE_IVE_PAID_RETRY });
      expect(await getStep(orderingFlow, 'await_order_payment').validate('i_paid', f.orderContext))
        .toEqual({ valid: false, persistSessionDataOnFailure: true, errorMessage: LATE_IVE_PAID_RETRY });
      expect(f.orderContext.session.session_data._late_payment_recorded).toBeUndefined();

    }
  });

  it('retains recorded late-payment messages ahead of DVA answers', async () => {
    const f = fixture('review', { late: true });
    expect((await recoverByPaymentReference(f.recoveryContext, gatewayRef)).message).toContain('but the order is closed');
    expect((await recoverByOrderReference(f.recoveryContext, ref)).message).toContain('but the order is closed');
    expect(f.rpc).not.toHaveBeenCalled();
    const result = await getStep(orderingFlow, 'await_order_payment').validate('i_paid', f.orderContext);
    expect(result.errorMessage).toContain('but the order is closed');
    expect(result.errorMessage).not.toContain('being checked by a person');
  });

  it('never queries DVA authority for an unauthorized stale order or payment reference', async () => {
    const f = fixture('review');
    const unrelated = { ...f.recoveryContext, userId: otherCustomerId };
    expect((await recoverByPaymentReference(unrelated, gatewayRef)).type).toBe('not_found');
    expect((await recoverByOrderReference(unrelated, ref)).type).toBe('not_found');
    expect(f.rpc).not.toHaveBeenCalled();
  });

  it('blocks old retry taps and process-order re-entry before another charge is initialized', async () => {
    const f = fixture('review');
    const awaitStep = getStep(orderingFlow, 'await_order_payment');
    expect(await awaitStep.prompt(f.orderContext)).toEqual([{ type: 'text', text: reviewText }]);
    expect(await awaitStep.validate('retry_payment', f.orderContext))
      .toEqual({ valid: false, persistSessionDataOnFailure: true, errorMessage: reviewText });
    expect(await getStep(orderingFlow, 'process_order').prompt(f.orderContext)).toEqual([{ type: 'text', text: reviewText }]);
    expect(reconcilePayment).not.toHaveBeenCalled();
    expect(f.db.writes).toHaveLength(0);
  });

  it.each(['pay_saved','pay_new','1234','retry_payment'])('blocks a stale saved-card or retry tap in process_order (%s)',async(input)=>{
    const f=fixture('review');
    Object.assign(f.orderContext.session.session_data,{_saved_method_id:'method',_awaiting_card_pin:true});
    expect(await getStep(orderingFlow,'process_order').validate(input,f.orderContext))
      .toEqual({valid:false,persistSessionDataOnFailure:true,errorMessage:reviewText});
    expect(f.db.writes).toHaveLength(0);
  });

  it('checks account-number money before the missing pay-link reply', async () => {
    const f = fixture('review', { noPayment: true });
    expect(await getStep(orderingFlow, 'await_order_payment').validate('i_paid', f.orderContext))
      .toEqual({ valid: false, persistSessionDataOnFailure: true, errorMessage: reviewText });
    expect(reconcilePayment).not.toHaveBeenCalled();
  });

  it('blocks a known durable order when the current session lacks its owner; only a proven phone-only legacy order bypasses',async()=>{
    const f=fixture('review');
    await expect(checkDvaPaymentForOrder(f.client,{...scope,customerId:null})).resolves.toEqual({error:true});
    f.db.tables.orders[0].user_id=null;
    await expect(checkDvaPaymentForOrder(f.client,{...scope,customerId:null})).resolves.toEqual({error:true});
    const legacy=fixture('none');
    legacy.db.tables.orders[0].user_id=null;
    await expect(checkDvaPaymentForOrder(legacy.client,{...scope,customerId:null})).resolves.toBeNull();
  });

  it('does not expose a status if the account-order lookup loses its original identity', async () => {
    const f = fixture('review');
    f.db.tables.orders[0].user_id = otherCustomerId;
    await expect(checkDvaPaymentForOrder(f.client, scope)).resolves.toEqual({ error: true });
  });
});
