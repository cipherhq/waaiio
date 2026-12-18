import { describe, expect, it } from 'vitest';
import { spokenStop, voiceRequiresTypedInput } from '../dedicated-voice';
import { orderingFlow } from '../flows/ordering.flow';
import { reservationFlow } from '../flows/reservation.flow';
import { tableReservationFlow } from '../flows/table-reservation.flow';
import { createMockContext, getStep } from '../flows/__tests__/helpers';
import { createMemoryDb } from '@/lib/__tests__/helpers/memory-db';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { FlowContext } from '../flows/types';

describe('voice commerce provenance (#1414)', () => {
  it.each([
    ['Book a table for five at six','select_capability'], ['Reserve two weeks','select_checkin'],
    ['Buy two bags','browse_catalog'], ['Braids','select_service'], ['2','select_quantity'],
    ['Ada Obi','collect_name'], ['Next Friday at 2 pm','select_time'],
  ])('allows ordinary free text %s at %s', (text,step) => expect(voiceRequiresTypedInput(text,step)).toBe(false));
  it.each(['START','cancel','cancel my booking','I’ve paid','I have already paid','PAYMENT MADE','switch Other Business','cap_ordering','savedcard_menu:uuid','dir_biz_uuid','confirm','yes','menu','show menu','fagilé','cancelar','reiniciar','leave','inicio','atrás','00000000-0000-4000-8000-000000000001'])('requires genuine typed or interactive input for %s', text => {
    expect(voiceRequiresTypedInput(text,'select_capability')).toBe(true);
  });
  it.each(['confirmation','await_order_payment','saved_card_prompt','collect_style_photo','collect_package_photo','reservation_confirmation','create_booking'])('requires typed/tap or real media at protected step %s', step => {
    expect(voiceRequiresTypedInput('yes please',step)).toBe(true);
    expect(voiceRequiresTypedInput('Stop.',step)).toBe(false);
  });
  it('explicit spoken STOP is distinct from a conversational request and chat control words stay content', () => {
    expect(spokenStop('STOP.')).toBe(true);expect(spokenStop('stop,')).toBe(true);expect(spokenStop('please stop at six')).toBe(false);
    expect(voiceRequiresTypedInput('cancel','chat_handoff')).toBe(false);
    expect(voiceRequiresTypedInput('cap_ordering','chat_start')).toBe(false);
  });
  it('accepts the actual table choice spoken by name only at the selected business', async () => {
    const biz='test-business-id';
    const local={id:'table-local',business_id:biz,name:'Patio table',is_active:true,capacity:5,min_party_size:1,deposit_amount:0,resource_type:'table'};
    const db=createMemoryDb({ seating_resources:[{...local,id:'wrong-table',business_id:'other-business',name:'Other patio' },local] });
    const ctx=createMockContext({mediaType:'audio',supabase:db as unknown as SupabaseClient});
    const step=getStep(tableReservationFlow,'select_table');
    expect(voiceRequiresTypedInput('Patio table','select_table')).toBe(false);
    expect(await step.validate('Patio table',ctx)).toMatchObject({valid:true,data:{seating_resource_id:'table-local'}});
    expect((await step.validate('Other patio',ctx)).valid).toBe(false);
  });
  it('allows a spoken guest count in the actual reservation validator', async () => {
    const step=getStep(reservationFlow,'select_guests');
    const ctx=createMockContext({mediaType:'audio'});
    expect(voiceRequiresTypedInput('2','select_guests')).toBe(false);
    expect(await step.validate('2',ctx)).toEqual(await step.validate('2',{...ctx,mediaType:'text'}));
    expect(await step.validate('2',ctx)).toMatchObject({valid:true,data:{guests:2}});
  });
  it('allows spoken order quantity with the ordinary stock bounds, without placing an order', async () => {
    const ctx=createMockContext({mediaType:'audio'});
    Object.assign(ctx.session.session_data,{current_product_id:'item',current_stock_quantity:3,cart:[]});
    const step=getStep(orderingFlow,'select_quantity');
    expect(voiceRequiresTypedInput('2','select_quantity')).toBe(false);
    expect(await step.validate('2',ctx)).toMatchObject({valid:true,data:{current_quantity:2}});
    expect((await step.validate('5',ctx)).valid).toBe(false);
    expect(ctx.session.session_data.cart).toEqual([]);
  });
  it.each(['collect_style_photo','collect_package_photo'])('actual ordering validator refuses audio at %s and real image still works', async step => {
    const target=orderingFlow.steps.find(s=>s.id===step)!;
    const ctx={ copyLang:'en', mediaUrl:'private-audio-path', mediaType:'audio' } as unknown as FlowContext;
    expect((await target.validate('skip',ctx)).valid).toBe(false);
    expect((await target.validate('text',ctx)).valid).toBe(false);
    expect((await target.validate('',{...ctx,mediaUrl:'photo-url',mediaType:'image'})).valid).toBe(true);
  });
});
