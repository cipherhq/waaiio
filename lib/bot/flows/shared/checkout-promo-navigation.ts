import type { FlowContext, PromptMessage } from '../types';
import { getFlowCopy } from '../flow-localization';

export function promoEntryPrompt(ctx: FlowContext, continueId: string): PromptMessage[] {
  return [{
    type: 'buttons',
    body: getFlowCopy(ctx.copyLang, 'booking.promo_enter'),
    buttons: [
      { id: 'back', title: getFlowCopy(ctx.copyLang, 'nav.back') },
      { id: continueId, title: getFlowCopy(ctx.copyLang, 'ordering.continue_without') },
    ],
  }];
}

export function isPromoTap(ctx: FlowContext): boolean {
  return ctx.mediaType === 'button' || ctx.mediaType === 'list';
}

// Only use these aliases when no matching promo code exists.
export function isPromoDeclineCode(code: string): boolean {
  return code === 'SKIP' || code === 'NO';
}

/** Preserve an actual matching inactive alias as a rejected promo, not a skip command. */
export async function findCheckoutPromo(ctx: FlowContext, code: string) {
  const lookup = ctx.supabase.from('promo_codes').select('*').eq('business_id', ctx.business!.id).eq('code', code);
  return (isPromoDeclineCode(code) ? lookup : lookup.eq('is_active', true)).maybeSingle();
}

export function clearOrderPromo(data: Record<string, unknown>): void {
  delete data.promo_code_id;
  delete data.promo_code;
  delete data.discount_amount;
  delete data._promo_action;
}

export function clearBookingPromo(data: Record<string, unknown>): void {
  delete data._promo_entering;
  delete data._promo_code;
  delete data._promo_id;
  delete data._promo_discount;
}
