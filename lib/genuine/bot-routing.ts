import type { BotSession } from '@/lib/bot/bot-types';
import { isAwaitingCardPin } from '@/lib/bot/card-pin-guard';
import { isPayingSession } from '@/lib/messaging/customer-message-guard';
import { isRoutablePromoCode, normalizePromoCode } from '@/lib/promotions/normalize';
import { parseTypedVerify, type VerifyCheckDigests, type VerifyAgeAnswer } from './check';
import { parseVerifyPrefill } from './links';

export interface VerifySessionState {
  mode: 'ask_code' | 'after_check' | 'age';
  eventId?: string;
  challengeId?: string;
  digests?: VerifyCheckDigests;
}

export function verifyProtectedStep(session: BotSession | null): 'staff_chat' | 'card_pin' | undefined {
  if (isAwaitingCardPin(session)) return 'card_pin';
  if (session?.current_step === 'chat_handoff' || session?.current_step === 'chat_start') return 'staff_chat';
  return undefined;
}

export function readVerifyState(session: BotSession | null): VerifySessionState | undefined {
  const state = session?.session_data._verify;
  if (typeof state !== 'object' || state === null) return undefined;
  const s = state as VerifySessionState;
  return ['ask_code', 'after_check', 'age'].includes(s.mode) ? s : undefined;
}

const MENU_STEPS = new Set(['greeting', 'select_capability', 'promo_entry', 'post_completion']);
const TYPING_STEPS = new Set(['collect_name','collect_other_name','collect_email','special_requests','review_text','enter_amount','collect_address','queue_collect_name','enter_referral_code','collect_pickup_address','collect_dropoff_address','collect_package_description','collect_venue','enter_promo_code','directory_search','directory_results','select_business_suggestion']);
const ORDINARY_NAVIGATION = /^(?:hi|hello|hey|start|restart|menu|exit|quit|stop|cancel|back|go back|directory|home|chat|talk to us)$/i;

export type VerifyInboundIntent =
  | { kind: 'prefill' }
  | { kind: 'ask' }
  | { kind: 'invalid' }
  | { kind: 'check'; mode: 'explicit' | 'bare' | 'ask_code'; code: string }
  | { kind: 'age'; answer: VerifyAgeAnswer; digests: VerifyCheckDigests }
  | { kind: 'event_navigation'; action: 'menu' | 'talk' }
  | { kind: 'stale' }
  | { kind: 'ordinary' };

/** Text and machine postbacks are separate authorities. An audio transcription or
 * an internal redispatch never gets a Verify route or can change the current shop. */
export function classifyVerifyInbound(text: string, messageType: string, internal: boolean, session: BotSession | null): VerifyInboundIntent {
  if (internal) return { kind: 'ordinary' };
  const state = readVerifyState(session);
  const protectedStep = verifyProtectedStep(session);
  if (messageType === 'text' && parseVerifyPrefill(text)) return { kind: 'prefill' };
  if (messageType === 'button' || messageType === 'list') {
    if (text === 'cap_genuine_check') return protectedStep ? { kind: 'stale' } : { kind: 'ask' };
    const age = /^verify_age_(yes|no):([0-9a-f-]{36})$/.exec(text);
    if (age) {
      if (!protectedStep && state?.mode === 'age' && state.challengeId === age[2] && state.digests) {
        return { kind: 'age', answer: age[1] === 'yes' ? 'yes' : 'no', digests: state.digests };
      }
      return { kind: 'stale' };
    }
    const another = /^verify_another:([0-9a-f-]{36})$/.exec(text);
    if (another) return !protectedStep && state?.mode === 'after_check' && state.eventId === another[1]
      ? { kind: 'ask' } : { kind: 'stale' };
    const navigation = /^verify_(menu|talk):([0-9a-f-]{36})$/.exec(text);
    if (navigation) return !protectedStep && state?.mode === 'after_check' && state.eventId === navigation[2]
      ? { kind: 'event_navigation', action: navigation[1] === 'menu' ? 'menu' : 'talk' } : { kind: 'stale' };
    if (text.startsWith('verify_report:')) return { kind: 'stale' }; // PR8 owns reporting authority.
    return { kind: 'ordinary' };
  }
  if (messageType !== 'text' || protectedStep) return { kind: 'ordinary' };
  const explicit = parseTypedVerify(text);
  if (explicit?.kind === 'ask') return { kind: 'ask' };
  if (explicit?.kind === 'invalid') return { kind: 'invalid' };
  if (explicit?.kind === 'code') return { kind: 'check', mode: 'explicit', code: explicit.code };
  if (!session || !session.business_id || ORDINARY_NAVIGATION.test(text.trim()) || isPayingSession(session.current_step, session.session_data)) return { kind: 'ordinary' };
  const atMenu = MENU_STEPS.has(session.current_step);
  const code = normalizePromoCode(text);
  if (state?.mode === 'ask_code') return isRoutablePromoCode(code) && /^[A-Za-z0-9 ._-]+$/.test(text) && text.length <= 64
    ? { kind: 'check', mode: 'ask_code', code } : { kind: 'invalid' };
  // Never reinterpret a typing/payment step just because its prior check left a
  // result marker behind. The current flow's step remains authoritative.
  if ((atMenu || (state?.mode === 'after_check' && !TYPING_STEPS.has(session.current_step))) && isRoutablePromoCode(code) && /^[A-Za-z0-9 ._-]+$/.test(text) && text.length <= 64) return { kind: 'check', mode: 'bare', code };
  return { kind: 'ordinary' };
}
