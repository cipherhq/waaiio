import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
const finalize = vi.hoisted(() => vi.fn());
vi.mock('../finalization-service',()=>({finalizeTitanDvaPayment:finalize}));
import { applyTitanDvaReceipt, recoverTitanDvaWork } from '../apply-service';
const claim={transferId:'transfer',eventId:'event',claimToken:'token'};
function dbWith(...responses:unknown[]){
  const rpc=vi.fn();for(const response of responses)rpc.mockResolvedValueOnce(response);
  return {db:{rpc} as unknown as SupabaseClient,rpc};
}
const ok=(data:unknown)=>({data,error:null});
const err=(message:string)=>({data:null,error:{message}});
beforeEach(()=>{vi.clearAllMocks();finalize.mockResolvedValue({stages:{businessFinalized:true}});});

describe('DVA receipt application and durable completion',()=>{
  it('acknowledges only after the exact apply and token-fenced completion, then finalizes',async()=>{
    const {db,rpc}=dbWith(ok({status:'applied',payment_id:'payment'}),ok(true));
    expect(await applyTitanDvaReceipt(db,claim)).toBe(true);
    expect(rpc.mock.calls).toEqual([
      ['svc_dva_apply_verified_transfer',{p_transfer_id:'transfer'}],
      ['svc_dva_complete_receipt_claim',{p_transfer_id:'transfer',p_event_id:'event',p_claim_token:'token'}],
    ]);
    expect(finalize).toHaveBeenCalledWith(db,'payment');
  });
  it('does not finalize on a failed acknowledgment and releases only the current claim',async()=>{
    const {db,rpc}=dbWith(ok({status:'applied',payment_id:'payment'}),ok(false),ok(true));
    expect(await applyTitanDvaReceipt(db,claim)).toBe(false);expect(finalize).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenLastCalledWith('fail_webhook_event',{p_event_id:'event',p_claim_token:'token',p_error:'dva_apply_retry'});
  });
  it('commits review after a failed apply and never finalizes held funds',async()=>{
    const {db,rpc}=dbWith(err('dva_stage1_unexpected'),ok({status:'review'}),ok(true));
    expect(await applyTitanDvaReceipt(db,claim)).toBe(true);
    expect(rpc).toHaveBeenCalledWith('svc_dva_review_failed_apply',{p_transfer_id:'transfer',p_reason:'stage1_unexpected',p_sweep:false});
    expect(finalize).not.toHaveBeenCalled();
  });
  it('retains an incomplete sweep and retries the current claim without processing money',async()=>{
    const {db,rpc}=dbWith(err('db'),ok({status:'received'}),ok(false),ok(true));
    expect(await applyTitanDvaReceipt(db,claim,true)).toBe(false);
    expect(rpc).toHaveBeenCalledWith('svc_dva_review_failed_apply',{p_transfer_id:'transfer',p_reason:'could_not_apply',p_sweep:true});
    expect(finalize).not.toHaveBeenCalled();
  });
  it('uses only the exact recovery integration and current claim, without fetching provider evidence again',async()=>{
    const {db,rpc}=dbWith(ok({receipts:[{transfer_id:'transfer',event_id:'event'}],payments:[{payment_id:'payment'}]}),
      ok({claimed:true,claim_token:'new'}),ok({status:'held_unmatched'}),ok(true));
    expect(await recoverTitanDvaWork(db,'test',123)).toEqual({receipts:1,payments:1});
    expect(rpc).toHaveBeenCalledWith('svc_dva_list_recovery',{p_domain:'test',p_integration_id:123,p_limit:5});
    expect(rpc).toHaveBeenCalledWith('svc_dva_complete_receipt_claim',{p_transfer_id:'transfer',p_event_id:'event',p_claim_token:'new'});
    expect(finalize).toHaveBeenCalledWith(db,'payment',true);
  });
});
