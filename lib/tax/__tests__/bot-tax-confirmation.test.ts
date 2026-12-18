import { describe, expect, it, vi } from 'vitest';
import { calculateTaxQuote } from '../calculation';
import type { FlowContext } from '@/lib/bot/flows/types';
const h=vi.hoisted(()=>({order:vi.fn(),booking:vi.fn()}));
vi.mock('@/lib/tier-limits',()=>({checkTierLimit:vi.fn().mockResolvedValue({allowed:true,softBlock:false})}));
vi.mock('@/lib/tax/server-quote',async importOriginal=>({...await importOriginal<object>(),quoteOrderTax:h.order,quoteBookingTax:h.booking}));
const tax=calculateTaxQuote({enabled:true,label:'Tax',rateBps:750,priceMode:'exclusive'},'USD',[{id:'a',description:'Item',quantity:1,unitAmount:1000}]);
function context(data:Record<string,unknown>):FlowContext {
 const from=(table:string)=>{
  const chain:any={};for(const name of ['select','in','eq','order']) chain[name]=()=>chain;
  const data=table==='businesses'?{id:'business',status:'active',subscription_tier:'business',category:'salon'}
   :table==='business_capabilities'?[{capability:'ordering',is_enabled:true,sort_order:0}]
   :table==='capability_overrides'?[]
   :table==='product_addons'?[{id:'a',name:'Extra',price:2,is_active:true,business_id:'business',product_id:'p'}]
   :[{id:'p',name:'Product',price:10,is_active:true,track_inventory:false}];
  chain.single=async()=>({data,error:null});
  chain.then=(resolve:(value:unknown)=>unknown)=>Promise.resolve({data,error:null}).then(resolve);
  return chain;
 };
 return {session:{id:'session',user_id:'user',session_data:data},business:{id:'business',name:'Shop',country_code:'US',category:'salon',metadata:{}},
  from:'15550000001',copyLang:'en',supabase:{from,rpc:vi.fn().mockResolvedValue({data:0,error:null})},sender:{sendText:vi.fn()},t:async(text:string)=>text} as unknown as FlowContext;
}
describe('actual bot tax confirmation steps',()=>{
 it('renders the authoritative ordering breakdown and saves the exact accepted snapshot',async()=>{
  const {orderingFlow}=await import('@/lib/bot/flows/ordering.flow');
  const ctx=context({cart:[{product_id:'p',name:'Product',price:10,quantity:1}]});
  h.order.mockResolvedValue({server_total:10.75,server_discount:0,server_volume_discount:0,server_addons_total:0,tax_snapshot:tax});
  const step=orderingFlow.steps.find(step=>step.id==='review_order_summary')!;
  const messages=await step.prompt!(ctx);expect(JSON.stringify(messages)).toContain('Before tax:');expect(JSON.stringify(messages)).toContain('Tax:');expect(JSON.stringify(messages)).toContain('10.75');
  expect(ctx.session.session_data._tax_snapshot).toEqual(tax);expect(ctx.session.session_data._calc_total).toBe(10.75);
  h.order.mockRejectedValue(new Error('unavailable'));
  expect(JSON.stringify(await step.prompt!(ctx))).not.toContain('confirm_order');
 });
 it('forwards repeated cart configurations from actual summary into order creation and stops on changed tax terms',async()=>{
  const {orderingFlow}=await import('@/lib/bot/flows/ordering.flow');
  const cart=[{product_id:'p',name:'Product',price:10,quantity:1},{product_id:'p',name:'Product',price:10,quantity:2,addons:[{id:'a',name:'Extra',price:2,quantity:1}]}];
  const snapshot=calculateTaxQuote({enabled:true,label:'Tax',rateBps:750,priceMode:'exclusive'},'USD',[
   {id:'product:p:base:line:1',description:'Product',quantity:1,unitAmount:1000},
   {id:'product:p:base:line:2',description:'Product',quantity:2,unitAmount:1000},
   {id:'addon:product:p:base:line:2:a',description:'Extra',quantity:1,unitAmount:200},
  ]);
  const ctx=context({cart,delivery_type:'pickup',_terms_accepted:true});
  h.order.mockResolvedValue({server_total:34.4,server_discount:0,server_volume_discount:0,server_addons_total:2,tax_snapshot:snapshot});
  const review=orderingFlow.steps.find(step=>step.id==='review_order_summary')!;
  expect(JSON.stringify(await review.prompt!(ctx))).toContain('confirm_order');
  const previewItems=h.order.mock.calls.at(-1)![1].items;
  expect(previewItems).toEqual([{product_id:'p',quantity:1,unit_price:10,variant_id:'',variant_label:'',addons:null},
   {product_id:'p',quantity:2,unit_price:10,variant_id:'',variant_label:'',addons:[{id:'a',name:'Extra',price:2,quantity:1}]}]);
  const accepted=await review.validate!('confirm_order',ctx);
  expect(accepted.valid).toBe(true);Object.assign(ctx.session.session_data,accepted.data);
  vi.mocked(ctx.supabase.rpc).mockResolvedValue({data:null,error:{message:'tax_terms_changed'}} as never);
  const process=orderingFlow.steps.find(step=>step.id==='process_order')!;
  expect(JSON.stringify(await process.prompt!(ctx))).toContain('tax details changed');
  expect(ctx.supabase.rpc).toHaveBeenCalledWith('create_order_atomic',expect.objectContaining({p_items:previewItems,p_expected_tax_snapshot:snapshot,p_expected_total:34.4,p_total_amount:34.4}));
  expect(ctx.session.session_data._tax_reconfirm).toBe(true);expect(ctx.session.session_data.order_id).toBeUndefined();
 });
 it('renders scheduling gross/deposit, binds snapshot into confirmation, and returns changed terms to review',async()=>{
  const {schedulingFlow}=await import('@/lib/bot/flows/scheduling.flow');
  const ctx=context({service_id:'s',service_name:'Service',service_price:10,service_deposit:3,date:'2030-01-01',time:'12:00',party_size:1});
  h.booking.mockResolvedValue({total:10.75,deposit:3.23,tax_snapshot:tax});
  const step=schedulingFlow.steps.find(step=>step.id==='confirmation')!;
  expect(JSON.stringify(await step.prompt!(ctx))).toContain('3.23');
  const accepted=await step.validate!('confirm',ctx);
  expect((accepted.data?._604_confirmation as any).terms.tax_snapshot).toEqual(tax);
  ctx.session.session_data._tax_reconfirm=true;
  const transition=schedulingFlow.steps.find(step=>step.id==='create_booking')!.nextAfterPrompt;
  expect(typeof transition).toBe('function');
  expect(typeof transition==='function' ? await transition(ctx) : transition).toBe('confirmation');
 });
});
