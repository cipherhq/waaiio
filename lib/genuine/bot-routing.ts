import type { BotSession } from '@/lib/bot/bot-types';
import { isAwaitingCardPin } from '@/lib/bot/card-pin-guard';
import { isPayingSession } from '@/lib/messaging/customer-message-guard';
import { isImportablePromoCode, isRoutablePromoCode, normalizePromoCode } from '@/lib/promotions/normalize';
import { parseTypedVerify, type VerifyAgeAnswer } from './check';
import { parseVerifyPrefill } from './links';
import { recognizeNavigationCommand } from '@/lib/bot/inbound-command-normalization';

export interface VerifySessionState {
  mode: 'ask_code' | 'after_check' | 'age' | 'report_place' | 'report_location';
  eventId?: string;
  challengeId?: string;
  sealed?: string;
}

export function verifyProtectedStep(session: BotSession | null): 'staff_chat' | 'card_pin' | undefined {
  if (isAwaitingCardPin(session)) return 'card_pin';
  if (session?.current_step === 'chat_handoff' || session?.current_step === 'chat_start') return 'staff_chat';
  return undefined;
}

export function readVerifyState(session: BotSession | null): VerifySessionState | undefined {
  const state = session?.session_data?._verify;
  if (typeof state !== 'object' || state === null) return undefined;
  const s = state as VerifySessionState;
  if (!['ask_code', 'after_check', 'age', 'report_place', 'report_location'].includes(s.mode)) return undefined;
  return { mode: s.mode, ...(typeof s.eventId === 'string' ? { eventId: s.eventId } : {}),
    ...(typeof s.challengeId === 'string' ? { challengeId: s.challengeId } : {}),
    ...(typeof s.sealed === 'string' ? { sealed: s.sealed } : {}) };
}

export function isVerifyReportDraft(state: VerifySessionState | undefined): boolean {
  return state?.mode === 'report_place' || state?.mode === 'report_location';
}

const MENU_STEPS = new Set(['greeting', 'select_capability', 'promo_entry', 'post_completion']);
const TYPING_STEPS = new Set(['collect_name','collect_other_name','collect_email','special_requests','review_text','enter_amount','collect_address','queue_collect_name','enter_referral_code','collect_pickup_address','collect_dropoff_address','collect_package_description','collect_venue','enter_promo_code','directory_search','directory_results','select_business_suggestion']);
const ORDINARY_NAVIGATION = /^(?:hi|hello|hey|start|restart|menu|exit|quit|stop|cancel|back|go back|directory|home|chat|talk to us)$/i;

export type VerifyInboundIntent =
  | { kind: 'prefill' }
  | { kind: 'ask' }
  | { kind: 'invalid' }
  | { kind: 'check'; mode: 'explicit' | 'bare' | 'ask_code'; code: string }
  | { kind: 'age'; answer: VerifyAgeAnswer }
  | { kind: 'event_navigation'; action: 'menu' | 'talk' }
  | { kind: 'report_start' }
  | { kind: 'report_place'; place: string }
  | { kind: 'report_location'; skip: boolean }
  | { kind: 'report_retry' }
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
      if (!protectedStep && state?.mode === 'age' && state.challengeId === age[2] && typeof state.sealed === 'string') {
        return { kind: 'age', answer: age[1] === 'yes' ? 'yes' : 'no' };
      }
      return { kind: 'stale' };
    }
    const another = /^verify_another:([0-9a-f-]{36})$/.exec(text);
    if (another) return !protectedStep && state && (state.mode === 'after_check' || isVerifyReportDraft(state)) && state.eventId === another[1]
      ? { kind: 'ask' } : { kind: 'stale' };
    const navigation = /^verify_(menu|talk):([0-9a-f-]{36})$/.exec(text);
    if (navigation) return !protectedStep && state && (state.mode === 'after_check' || isVerifyReportDraft(state)) && state.eventId === navigation[2]
      ? { kind: 'event_navigation', action: navigation[1] === 'menu' ? 'menu' : 'talk' } : { kind: 'stale' };
    const report = /^verify_report:([0-9a-f-]{36})$/.exec(text);
    if (report) return !protectedStep && state && (state.mode === 'after_check' || isVerifyReportDraft(state)) && state.eventId === report[1]
      ? { kind: 'report_start' } : { kind: 'stale' };
    const skip = /^verify_report_skip:([0-9a-f-]{36})$/.exec(text);
    if (skip) return !protectedStep && state?.mode === 'report_location' && state.eventId === skip[1]
      ? { kind: 'report_location', skip: true } : { kind: 'stale' };
    if (text.startsWith('verify_report:') || text.startsWith('verify_report_skip:')) return { kind: 'stale' };
    return { kind: 'ordinary' };
  }
  if (protectedStep) return { kind: 'ordinary' };
  if (isVerifyReportDraft(state) && messageType === 'location') return state?.mode === 'report_location'
    ? { kind: 'report_location', skip: false } : { kind: 'report_retry' };
  if (messageType !== 'text') return isVerifyReportDraft(state) && messageType !== 'audio' ? { kind: 'report_retry' } : { kind: 'ordinary' };
  const explicit = parseTypedVerify(text);
  if (explicit?.kind === 'ask') return { kind: 'ask' };
  if (explicit?.kind === 'invalid') return { kind: 'invalid' };
  if (explicit?.kind === 'code') return { kind: 'check', mode: 'explicit', code: explicit.code };
  const ordinaryNavigation = ORDINARY_NAVIGATION.test(text.trim()) || !!recognizeNavigationCommand(text);
  if (isVerifyReportDraft(state) && !ordinaryNavigation) {
    if (state?.mode === 'report_place') return /^skip$/i.test(text.trim()) ? {kind:'report_retry'} : {kind:'report_place',place:text};
    return /^skip$/i.test(text.trim()) ? {kind:'report_location',skip:true} : {kind:'report_retry'};
  }
  if (ordinaryNavigation || (session && isPayingSession(session.current_step, session.session_data))) return { kind: 'ordinary' };
  const bare = /^[A-Za-z0-9 ._-]+$/.test(text) && text.length <= 64 && isRoutablePromoCode(normalizePromoCode(text));
  if (!session?.business_id) return bare && isImportablePromoCode(normalizePromoCode(text)) ? { kind: 'check', mode: 'bare', code: normalizePromoCode(text) } : { kind: 'ordinary' };
  const atMenu = MENU_STEPS.has(session.current_step);
  const code = normalizePromoCode(text);
  if (state?.mode === 'ask_code') return isRoutablePromoCode(code) && /^[A-Za-z0-9 ._-]+$/.test(text) && text.length <= 64
    ? { kind: 'check', mode: 'ask_code', code } : { kind: 'invalid' };
  // Never reinterpret a typing/payment step just because its prior check left a
  // result marker behind. The current flow's step remains authoritative.
  if ((atMenu || (state?.mode === 'after_check' && !TYPING_STEPS.has(session.current_step))) && isRoutablePromoCode(code) && /^[A-Za-z0-9 ._-]+$/.test(text) && text.length <= 64) return { kind: 'check', mode: 'bare', code };
  return { kind: 'ordinary' };
}
