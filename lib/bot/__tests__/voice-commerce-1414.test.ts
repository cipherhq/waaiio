import { describe, expect, it } from 'vitest';
import { spokenStop, voiceRequiresTypedInput } from '../dedicated-voice';
import { orderingFlow } from '../flows/ordering.flow';
import type { FlowContext } from '../flows/types';

describe('voice commerce provenance (#1414)', () => {
  it.each([
    ['Book a table for five at six','select_capability'], ['Reserve two weeks','select_checkin'],
    ['Buy two bags','browse_catalog'], ['Braids','select_service'], ['2','select_quantity'],
    ['Ada Obi','collect_name'], ['Next Friday at 2 pm','select_time'],
  ])('allows ordinary free text %s at %s', (text,step) => expect(voiceRequiresTypedInput(text,step)).toBe(false));
  it.each(['START','cancel','cancel my booking','I’ve paid','I have already paid','PAYMENT MADE','switch Other Business','cap_ordering','savedcard_menu:uuid','dir_biz_uuid','confirm','yes'])('requires genuine typed or interactive input for %s', text => {
    expect(voiceRequiresTypedInput(text,'select_capability')).toBe(true);
  });
  it.each(['confirmation','await_order_payment','saved_card_prompt','collect_style_photo','collect_package_photo','reservation_confirmation','create_booking'])('requires typed/tap or real media at protected step %s', step => {
    expect(voiceRequiresTypedInput('yes please',step)).toBe(true);
    expect(voiceRequiresTypedInput('Stop.',step)).toBe(false);
  });
  it('explicit spoken STOP is distinct from a conversational request and chat control words stay content', () => {
    expect(spokenStop('STOP.')).toBe(true);expect(spokenStop('please stop at six')).toBe(false);
    expect(voiceRequiresTypedInput('cancel','chat_handoff')).toBe(false);
    expect(voiceRequiresTypedInput('cap_ordering','chat_start')).toBe(false);
  });
  it.each(['collect_style_photo','collect_package_photo'])('actual ordering validator refuses audio at %s and real image still works', async step => {
    const target=orderingFlow.steps.find(s=>s.id===step)!;
    const ctx={ copyLang:'en', mediaUrl:'private-audio-path', mediaType:'audio' } as unknown as FlowContext;
    expect((await target.validate('skip',ctx)).valid).toBe(false);
    expect((await target.validate('text',ctx)).valid).toBe(false);
    expect((await target.validate('',{...ctx,mediaUrl:'photo-url',mediaType:'image'})).valid).toBe(true);
  });
});
