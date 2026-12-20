import { randomUUID } from 'node:crypto';
import type { FlowContext, PromptMessage } from '../types';
import { getFlowCopy } from '../flow-localization';

type PromoEntrySession = Pick<FlowContext['session'], 'current_step' | 'session_data'>;

const PROMO_ENTRY_PREFIX = 'promo_entry:';
const PROMO_ENTRY_TOKEN = /^promo_entry:(back|continue):([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

export function isPromoEntryPostback(input: string, messageType?: string): boolean {
  return PROMO_ENTRY_TOKEN.test(input) || (messageType === 'button' && input.startsWith(PROMO_ENTRY_PREFIX));
}

/** Only a real tap from the current promo entry may navigate this checkout. */
export function resolvePromoEntryPostback(session: PromoEntrySession | null | undefined, input: string, messageType: string | undefined): 'back' | 'continue' | null {
  const match = PROMO_ENTRY_TOKEN.exec(input);
  if (messageType !== 'button' || session?.current_step !== 'enter_promo_code' ||
      !match || session.session_data._checkout_promo_entry !== match[2]) return null;
  return match[1] as 'back' | 'continue';
}

export function promoEntryPrompt(ctx: FlowContext): PromptMessage[] {
  const data = ctx.session.session_data;
  const token = typeof data._checkout_promo_entry === 'string' ? data._checkout_promo_entry : randomUUID();
  data._checkout_promo_entry = token;
  return [{
    type: 'buttons',
    body: getFlowCopy(ctx.copyLang, 'booking.promo_enter'),
    buttons: [
      { id: `promo_entry:back:${token}`, title: getFlowCopy(ctx.copyLang, 'nav.back') },
      { id: `promo_entry:continue:${token}`, title: getFlowCopy(ctx.copyLang, 'ordering.continue_without') },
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
  delete data._checkout_promo_entry;
  delete data.promo_code_id;
  delete data.promo_code;
  delete data.discount_amount;
  delete data._promo_action;
}

export function clearBookingPromo(data: Record<string, unknown>): void {
  delete data._checkout_promo_entry;
  delete data._promo_entering;
  delete data._promo_code;
  delete data._promo_id;
  delete data._promo_discount;
}
