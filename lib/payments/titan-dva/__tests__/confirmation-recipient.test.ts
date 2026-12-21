import { describe, expect, it, vi } from 'vitest';
import { authorizeTitanDvaRecipient } from '../confirmation-recipient';
import { driveExternalEffect } from '../../terminal-effects';
import type { SupabaseClient } from '@supabase/supabase-js';

describe('M672 exact customer recipient and existing effect fences',()=>{
  it('never sends or reserves a customer effect on a denied recipient',async()=>{
    const rpc=vi.fn().mockResolvedValue({data:{allowed:false},error:null});
    const db={rpc} as unknown as SupabaseClient;
    const provider=vi.fn(async()=>true);
    const guard=()=>authorizeTitanDvaRecipient(db,'payment','phone','channel','master');
    for (const effect of ['receipt_pdf_delivery','customer_loyalty_whatsapp']) {
      expect(await driveExternalEffect(db,'payment',effect,'master',provider,guard))
        .toEqual({ok:false,error:'recipient_not_authorized'});
    }
    expect(provider).not.toHaveBeenCalled();
    expect(rpc.mock.calls.map(c=>c[0])).toEqual(['svc_dva_confirmation_recipient','svc_dva_confirmation_recipient']);
    expect(rpc).toHaveBeenCalledWith('svc_dva_confirmation_recipient',{
      p_payment_id:'payment',p_recipient:'phone',p_channel_id:'channel',p_claim_token:'master',p_followup_id:null,
    });
  });
  it('rechecks recipient after effect reservation and never opens emission when it has changed',async()=>{
    const rpc=vi.fn()
      .mockResolvedValueOnce({data:{allowed:true},error:null})
      .mockResolvedValueOnce({data:{reserved:true,effect_token:'effect'},error:null})
      .mockResolvedValueOnce({data:{allowed:false},error:null})
      .mockResolvedValueOnce({data:{failed:true},error:null});
    const db={rpc} as unknown as SupabaseClient;
    const provider=vi.fn(async()=>true);
    const guard=()=>authorizeTitanDvaRecipient(db,'payment','phone','channel','master');
    expect(await driveExternalEffect(db,'payment','receipt_pdf_delivery','master',provider,guard))
      .toEqual({ok:false,error:'recipient_not_authorized'});
    expect(provider).not.toHaveBeenCalled();
    expect(rpc.mock.calls.map(c=>c[0])).toEqual([
      'svc_dva_confirmation_recipient','reserve_terminal_effect','svc_dva_confirmation_recipient','fail_external_effect',
    ]);
  });
  it.each(['receipt_pdf_delivery','customer_loyalty_whatsapp'])('does not call provider after recipient changes while opening the %s fence',async(effect)=>{
    const rpc=vi.fn()
      .mockResolvedValueOnce({data:{allowed:true},error:null})
      .mockResolvedValueOnce({data:{reserved:true,effect_token:'effect'},error:null})
      .mockResolvedValueOnce({data:{allowed:true},error:null})
      .mockResolvedValueOnce({data:{authorized:true},error:null})
      .mockResolvedValueOnce({data:{allowed:false},error:null})
      .mockResolvedValueOnce({data:{marked:true},error:null});
    const db={rpc} as unknown as SupabaseClient;
    const provider=vi.fn(async()=>true);
    const guard=()=>authorizeTitanDvaRecipient(db,'payment','phone','channel','master');
    expect(await driveExternalEffect(db,'payment',effect,'master',provider,guard))
      .toEqual({ok:false,error:'recipient_not_authorized'});
    expect(provider).not.toHaveBeenCalled();
    expect(rpc.mock.calls.map(c=>c[0])).toEqual([
      'svc_dva_confirmation_recipient','reserve_terminal_effect','svc_dva_confirmation_recipient',
      'begin_terminal_external_emission','svc_dva_confirmation_recipient','mark_effect_indeterminate',
    ]);
  });
  it.each([null, {allowed:false}, {allowed:'true'}])('only accepts an explicit true RPC result: %j',async data=>{
    const db={rpc:vi.fn().mockResolvedValue({data,error:null})} as unknown as SupabaseClient;
    expect(await authorizeTitanDvaRecipient(db,'payment','phone','channel','master')).toBe(false);
  });
  it('fails closed on missing sender or claim and RPC errors',async()=>{
    const rpc=vi.fn().mockRejectedValue(new Error('read failed'));
    const db={rpc} as unknown as SupabaseClient;
    expect(await authorizeTitanDvaRecipient(db,'payment','phone',null,'master')).toBe(false);
    expect(await authorizeTitanDvaRecipient(db,'payment','phone','channel',null)).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
    expect(await authorizeTitanDvaRecipient(db,'payment','phone','channel','master')).toBe(false);
  });
});
