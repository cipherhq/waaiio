/**
 * M598 test model of a shop at 0 credit, over its monthly reply limit, with no grace left.
 *
 * It wraps a fake WhatsApp sender. A send whose `billingPurpose` is exempt in migration 598
 * goes through; a `payment_step` send goes through while the 30-a-day allowance lasts; any
 * other send is refused with the sender's real refusal error (`reply_limit_no_credit`).
 * The exempt list is EXEMPT_PURPOSES, which fair-use-replies-598-handlers.test.ts pins to the
 * migration, so this model cannot drift from the database.
 */
import { EXEMPT_PURPOSES, REPLY_LIMIT_NO_CREDIT, type BillingPurpose } from '@/lib/messaging/reply-fair-use';

const SEND_METHODS = new Set(['sendText', 'sendList', 'sendButtons', 'sendImage', 'sendDocument', 'sendAudio']);

export interface GateRecord { method: string; purpose: BillingPurpose | undefined; allowed: boolean }

export function overLimitGate<T extends object>(sender: T, opts: { paymentStepLeft?: number } = {}): T & { gateLog: GateRecord[] } {
  let paymentStepLeft = opts.paymentStepLeft ?? 30;
  const gateLog: GateRecord[] = [];
  return new Proxy(sender, {
    get(target, prop, receiver) {
      if (prop === 'gateLog') return gateLog;
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string' || !SEND_METHODS.has(prop)) return value;
      return async (msg: { billingPurpose?: BillingPurpose }, ...rest: unknown[]) => {
        const purpose = msg?.billingPurpose;
        let allowed = !!purpose && EXEMPT_PURPOSES.includes(purpose);
        if (!allowed && purpose === 'payment_step' && paymentStepLeft > 0) { paymentStepLeft -= 1; allowed = true; }
        gateLog.push({ method: prop, purpose, allowed });
        if (!allowed) throw new Error(`Financial authorization denied: ${REPLY_LIMIT_NO_CREDIT}`);
        return (value as (...a: unknown[]) => unknown).call(target, msg, ...rest);
      };
    },
  }) as T & { gateLog: GateRecord[] };
}
