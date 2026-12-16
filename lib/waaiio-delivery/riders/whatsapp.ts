/**
 * Waaiio Delivery pool riders on Waaiio's shared numbers (WD-F46 "RIDER JOIN" sign-up, WD-F56 bank change).
 *
 * Called by the Meta webhook for every message on a shared number, before the bot. Returns true when the message
 * was a rider message and has been answered; false leaves it to the bot. It listens when either the platform switch
 * `waaiio_delivery_enabled` or the sign-up-only switch `waaiio_delivery_rider_signup_enabled` (M619) is on. While
 * both are off (both ship off) this reads the two settings once (cached) and returns false.
 *
 * Messages are captured only when they are clearly for this flow: the exact words RIDER JOIN or BANK, a button
 * this flow sent, YES/NO to a waiting bank change, or any message while the rider is in a sign-up step this flow
 * asked in the last 30 minutes (CANCEL leaves it; after 30 minutes messages go to the bot and RIDER JOIN resumes).
 * Everything is decided by the private.wdr_* database functions; this file only asks, parses and checks bank
 * accounts with Paystack. Sends are platform sends (Waaiio's number, not billed to a shop).
 *
 * Once the switch is on, any error answers the rider with the approved error line and the message counts as
 * handled: a rider's answer (a NIN, an account number) is never handed on to the bot, its storage or its LLM.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import { BTN, ID_BUTTONS, ID_LABELS, NO, ORIENTATION, RIDER_BANK, RIDER_CANCEL, RIDER_COPY as C, RIDER_JOIN, TERMS_BUTTONS,
  DOCUMENT_PROMPTS, VEHICLE_BUTTONS, YES, YES_NO_BUTTONS } from './copy';
import { maskedNumber, normaliseIdNumber, type IdType } from './identity';
import { findBanks, listBanks } from './paystack';
import { checkBankAccount } from './bank-account';
import { isDocumentKind, RIDER_DOCUMENT_MAX_BYTES, storeRiderDocument } from './documents';
import { RIDER_MY_PAY, statementText } from '../payouts/copy';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export type MediaDownloader = (mediaId: string, maxBytes: number) => Promise<
  { ok: true; buffer: Buffer; mimeType: string } | { ok: false; reason: 'too_large' | 'unavailable' }>;

export interface RiderMessage {
  supabase: SupabaseClient;
  sender: MessageSender;
  /** The rider's WhatsApp number, digits only (DB-005 raw transport key). */
  from: string;
  text: string;
  media: { id: string; mimeType?: string } | null;
  download: MediaDownloader | null;
}

const SWITCH_TTL_MS = 60_000;
let switchCache: { on: boolean; at: number } | null = null;
/** Test hook. */
export function clearRiderSwitchCache() { switchCache = null; }

/** Either switch opens rider sign-up (M619); the database checks the same pair in private.wdr_platform_on(). */
const SIGNUP_SWITCHES = ['waaiio_delivery_enabled', 'waaiio_delivery_rider_signup_enabled'];

async function platformOn(db: SupabaseClient): Promise<boolean> {
  if (switchCache && Date.now() - switchCache.at < SWITCH_TTL_MS) return switchCache.on;
  const { data, error } = await db.from('delivery_operational_settings').select('key, value').in('key', SIGNUP_SWITCHES);
  const on = !error && Array.isArray(data) && data.some(row => SIGNUP_SWITCHES.includes(row.key) && row.value === true);
  switchCache = { on, at: Date.now() };
  return on;
}

type App = {
  id: string; status: string; step: string | null; step_data: Record<string, any>; full_name: string | null;
  id_type: IdType | null; emergency_name: string | null; decision_reason: string | null; missing: string[];
  channel: string;
};
type State = {
  open?: boolean; member_status?: string | null; member_name?: string | null;
  member_step?: { step: string; data: Record<string, any> } | null;
  application?: App | null; bank_change?: { id: string; bank_name: string; account_last4: string } | null;
};
type AppWithAccount = App & { pending_account?: { bank_name: string; account_last4: string } | null };

class Conversation {
  constructor(private m: RiderMessage) {}
  get db() { return this.m.supabase; }
  get from() { return this.m.from; }
  text(t: string) { return this.m.sender.sendPlatformText?.({ to: this.m.from, text: t }); }
  buttons(body: string, buttons: Array<{ id: string; title: string }>) {
    return this.m.sender.sendPlatformButtons?.({ to: this.m.from, body, buttons });
  }
  async rpc(fn: string, args: Record<string, unknown>): Promise<any> {
    const { data, error } = await this.db.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message}`);
    return data;
  }
  /** Save one answer (or none) and keep the current step; returns the application or a refusal. */
  answer(app: App, field: string | null, value: unknown, step: string | null = app.step, data: Record<string, any> = {}) {
    return this.rpc('svc_wdr_answer', { p_application_id: app.id, p_phone: this.m.from, p_admin_id: null, p_field: field,
      p_value: value === undefined ? null : value, p_step: step, p_step_data: data });
  }
}

export async function handlePoolRiderMessage(m: RiderMessage): Promise<boolean> {
  if (!(await platformOn(m.supabase))) return false;
  try {
    return await handle(m);
  } catch (err) {
    // Includes a failed state read: the message may be a sign-up answer, so it is never passed on to the bot.
    logger.withContext({ op: 'waaiio_delivery.pool_rider', ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Rider message failed');
    try { await m.sender.sendPlatformText?.({ to: m.from, text: C.error }); } catch { /* the error is already logged */ }
    return true;
  }
}

async function handle(m: RiderMessage): Promise<boolean> {
  const text = (m.text ?? '').trim();
  const c = new Conversation(m);
  // WD-F57 MY PAY: read before the sign-up gate, so a rider sees their pay whether or not sign-up is open (the
  // sign-up switch never touches pay). Only the rider's own rows, found by the phone the message came from.
  if (RIDER_MY_PAY.test(text)) {
    const statement = await c.rpc('svc_wdp_statement', { p_phone: m.from });
    if (!statement) return false;
    // M631: confirmed payments made by hand (bank transfer outside Waaiio), the last 5. If they cannot be read, the
    // rest of MY PAY is still sent (the failure is logged).
    let manual: unknown = [];
    try {
      manual = await c.rpc('svc_wdmp_statement', { p_phone: m.from });
    } catch (err) {
      logger.withContext({ op: 'waaiio_delivery.my_pay.manual', ...safeLogErrorContext(err) }).error('[WAAIIO-DELIVERY] Manual payments read failed');
    }
    await c.text(statementText(statement.payouts ?? [], statement.account ?? null, Array.isArray(manual) ? manual : []));
    return true;
  }
  const state: State = (await c.rpc('svc_wdr_whatsapp_state', { p_phone: m.from })) ?? {};
  if (!state.open && !RIDER_JOIN.test(text)) return false;

  // A bank change waiting for the rider's YES or NO (W-D69).
  if (state.bank_change && (YES.test(text) || NO.test(text))) {
    const r = await c.rpc('svc_wdr_bank_change_reply', { p_phone: m.from, p_yes: YES.test(text) });
    await c.text(r?.refused === 'expired' ? C.bankChangeExpired : r?.status === 'awaiting_admin' ? C.bankChangeWaiting : C.bankChangeCancelled);
    return true;
  }

  const app = state.application ?? null;
  if (RIDER_JOIN.test(text)) {
    if (!state.open) { await c.text(C.closed); return true; }
    return startOrResume(c, m);
  }
  if (app && app.step && (app.status === 'in_progress' || app.status === 'more_info')) {
    if (RIDER_CANCEL.test(text)) {
      await c.rpc('svc_wdr_withdraw', { p_application_id: app.id, p_phone: m.from });
      await c.text(C.cancelled);
      return true;
    }
    await answerStep(c, m, app, text);
    return true;
  }
  if (state.member_status === 'approved' || state.member_status === 'paused') {
    if (RIDER_BANK.test(text)) {
      await c.rpc('svc_wdr_member_step', { p_phone: m.from, p_step: 'bank_name', p_step_data: {} });
      await c.text(C.bankName);
      return true;
    }
    if (state.member_step) {
      if (RIDER_CANCEL.test(text)) {
        await c.rpc('svc_wdr_member_step', { p_phone: m.from, p_step: null, p_step_data: {} });
        await c.text(C.bankChangeCancelled);
        return true;
      }
      await bankChangeStep(c, m, state, text);
      return true;
    }
  }
  return false;
}

async function startOrResume(c: Conversation, m: RiderMessage): Promise<boolean> {
  const r = await c.rpc('svc_wdr_start', { p_phone: m.from, p_channel: 'whatsapp', p_admin_id: null });
  if (r?.refused) {
    await c.text(r.refused === 'already_member' ? C.alreadyRider : r.refused === 'removed' ? C.notAccepted
      : r.refused === 'not_open' ? C.closed : C.error);
    return true;
  }
  const app: App = r.application;
  if (app.status === 'submitted') { await c.text(C.stillChecking); return true; }
  if (app.status === 'more_info' && app.decision_reason) await c.text(C.moreInfo(app.decision_reason));
  else if (r.resumed) await c.text(C.resume);
  await askNext(c, app, !r.resumed);
  return true;
}

/** The step that asks for the first missing item. */
function nextStep(app: App): string | null {
  const first = app.missing[0];
  if (!first) return null;
  if (first === 'bank') return 'bank_name';
  if (first === 'bank_confirm') return 'bank_confirm';
  if (first === 'emergency_contact') return app.emergency_name ? 'emergency_phone' : 'emergency_name';
  return first;
}

async function askNext(c: Conversation, app: App, first = false): Promise<void> {
  const step = nextStep(app);
  if (!step) {
    const r = await c.rpc('svc_wdr_submit', { p_application_id: app.id, p_phone: c.from });
    if (r?.status === 'submitted') await c.text(C.submitted((app.full_name ?? '').split(' ')[0] || 'rider'));
    else await c.text(C.error);
    return;
  }
  const data = step === 'orientation' ? { i: 0, score: 0 } : {};
  const saved = await c.answer(app, null, null, step, data);
  if (saved?.refused) { await c.text(C.error); return; }
  await prompt(c, saved.application as App, step, data, first);
}

async function prompt(c: Conversation, app: App, step: string, data: Record<string, any>, first = false): Promise<void> {
  if (step === 'full_name') { await c.text(first ? C.welcome : C.fullName); return; }
  if (step === 'date_of_birth') { await c.text(C.dateOfBirth); return; }
  if (step === 'city') {
    const { data: cities } = await c.db.from('delivery_cities').select('id, name').eq('active', true).order('name').limit(3);
    if (!cities?.length) { await c.text(C.noCity); return; }
    await c.buttons(C.city, cities.map(x => ({ id: `${BTN}city:${x.id}`, title: String(x.name).slice(0, 20) })));
    return;
  }
  if (step === 'vehicle_type') { await c.buttons(C.vehicle, VEHICLE_BUTTONS); return; }
  if (step === 'plate_number') { await c.text(C.plate); return; }
  if (step === 'id_type') { await c.buttons(C.idType, ID_BUTTONS); return; }
  if (step === 'id_number') { await c.text(C.idNumber(ID_LABELS[app.id_type ?? 'nin'])); return; }
  if (step === 'nin_number') { await c.text(C.ninNumber); return; }
  if (isDocumentKind(step)) { await c.text(C.photo(DOCUMENT_PROMPTS[step])); return; }
  if (step === 'lasrra_held') { await c.buttons(C.holdsCard('LASRRA'), YES_NO_BUTTONS('lasrra_held')); return; }
  if (step === 'lasdri_held') { await c.buttons(C.holdsCard('LASDRI'), YES_NO_BUTTONS('lasdri_held')); return; }
  if (step === 'bank_name') { await c.text(C.bankName); return; }
  if (step === 'bank_confirm') {
    const acct = (app as AppWithAccount).pending_account;
    if (!acct) { await c.text(C.error); return; }
    await c.buttons(C.deskBankConfirm(acct.bank_name, acct.account_last4), YES_NO_BUTTONS('bank_confirm'));
    return;
  }
  if (step === 'account_number') { await c.text(C.accountNumber); return; }
  if (step === 'emergency_name') { await c.text(C.emergencyName); return; }
  if (step === 'emergency_phone') { await c.text(C.emergencyPhone); return; }
  if (step === 'orientation') {
    const i = Number(data.i ?? 0);
    if (i === 0) await c.text(C.orientationIntro);
    const q = ORIENTATION[i];
    await c.buttons(q.q, q.options.map((o, k) => ({ id: `${BTN}or:${i}:${k}`, title: o })));
    return;
  }
  if (step === 'terms') {
    const { data: t } = await c.db.from('rider_terms').select('version, body').order('version', { ascending: false }).limit(1).maybeSingle();
    if (!t) { await c.text(C.closed); return; }
    await c.text(C.terms);
    for (let k = 0; k < t.body.length; k += 3500) await c.text(t.body.slice(k, k + 3500));
    await c.buttons(C.termsAgree, TERMS_BUTTONS);
  }
}

/** DD/MM/YYYY (or - or .) → YYYY-MM-DD, only for a real date. */
export function parseDate(input: string): string | null {
  const mt = /^\s*(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\s*$/.exec(input);
  if (!mt) return null;
  const [d, mo, y] = [Number(mt[1]), Number(mt[2]), Number(mt[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** A phone number with country code, as digits; a leading + is allowed. */
export function parsePhone(input: string): string | null {
  const v = input.replace(/[\s()-]/g, '').replace(/^\+/, '');
  return /^[1-9][0-9]{6,14}$/.test(v) ? v : null;
}

const button = (text: string, kind: string): string | null =>
  text.startsWith(`${BTN}${kind}:`) ? text.slice(`${BTN}${kind}:`.length) : null;

async function answerStep(c: Conversation, m: RiderMessage, app: App, text: string): Promise<void> {
  const step = app.step!;
  let r: any = null;
  const retry = async (msg: string) => { await c.text(msg); };

  if (isDocumentKind(step)) {
    if (!m.media) { await c.text(C.photoNeeded(DOCUMENT_PROMPTS[step])); return; }
    if (!m.download) { await c.text(C.photoFailed); return; }
    const file = await m.download(m.media.id, RIDER_DOCUMENT_MAX_BYTES);
    if (!file.ok) { await c.text(file.reason === 'too_large' ? C.photoBad : C.photoFailed); return; }
    const riderId = await riderIdFor(c, m.from);
    const stored = riderId ? await storeRiderDocument(c.db, { applicationId: app.id, riderId, kind: step, buffer: file.buffer, phone: m.from, adminId: null })
      : { ok: false as const, reason: 'refused' as const };
    if (!stored.ok) { await c.text(stored.reason === 'too_large' || stored.reason === 'not_image' ? C.photoBad : C.photoFailed); return; }
    return askNext(c, stored.application as App);
  }
  if (m.media) { await prompt(c, app, step, app.step_data); return; }

  switch (step) {
    case 'full_name':
      r = await c.answer(app, 'full_name', text);
      if (r?.refused) return retry(C.nameInvalid);
      break;
    case 'date_of_birth': {
      const iso = parseDate(text);
      if (!iso) return retry(C.dateInvalid);
      r = await c.answer(app, 'date_of_birth', iso);
      if (r?.refused === 'too_young') {
        await c.rpc('svc_wdr_withdraw', { p_application_id: app.id, p_phone: m.from });
        await c.text(C.tooYoung(Number(r.min_age) || 18));
        return;
      }
      if (r?.refused) return retry(C.dateInvalid);
      break;
    }
    case 'city': {
      const id = button(text, 'city');
      if (!id) return prompt(c, app, step, {});
      r = await c.answer(app, 'city', id);
      if (r?.refused) return prompt(c, app, step, {});
      break;
    }
    case 'vehicle_type': {
      const v = button(text, 'vehicle');
      if (!v) return prompt(c, app, step, {});
      r = await c.answer(app, 'vehicle_type', v);
      break;
    }
    case 'plate_number':
      r = await c.answer(app, 'plate_number', text);
      if (r?.refused) return retry(C.plateInvalid);
      break;
    case 'id_type': {
      const v = button(text, 'id');
      if (!v) return prompt(c, app, step, {});
      r = await c.answer(app, 'id_type', v);
      break;
    }
    case 'id_number':
    case 'nin_number': {
      const type: IdType = step === 'nin_number' ? 'nin' : (app.id_type ?? 'nin');
      const n = normaliseIdNumber(type, text);
      if (!n) return retry(C.idNumberInvalid(ID_LABELS[type]));
      r = await c.answer(app, step, maskedNumber(type, n));
      if (r?.refused) return retry(C.idNumberInvalid(ID_LABELS[type]));
      break;
    }
    case 'lasrra_held':
    case 'lasdri_held': {
      const v = button(text, step);
      if (v !== 'yes' && v !== 'no') return prompt(c, app, step, {});
      r = await c.answer(app, step, v === 'yes');
      break;
    }
    case 'bank_name':
    case 'bank_pick':
    case 'account_number': {
      const picked = await bankStep(c, step, text, app.step_data, app.full_name ?? '');
      if (picked.kind === 'ask') { await c.answer(app, null, null, picked.step, picked.data); return; }
      if (picked.kind === 'done') return;
      r = await c.rpc('svc_wdr_signup_bank', { p_application_id: app.id, p_phone: m.from, p_admin_id: null,
        p_bank_code: picked.account.bank_code, p_bank_name: picked.bankName, p_last4: picked.account.last4,
        p_hmac: picked.account.hmac, p_resolved_name: picked.account.resolved_name, p_name_match: picked.account.name_match,
        p_recipient_code: picked.account.recipient_code });
      break;
    }
    case 'bank_confirm': {
      const v = button(text, 'bank_confirm');
      if (v !== 'yes' && v !== 'no') return prompt(c, app, step, {});
      r = await c.answer(app, 'bank_confirm', v === 'yes');
      if (!r?.refused && v === 'no') await c.text(C.deskBankRefused);
      break;
    }
    case 'emergency_name':
      r = await c.answer(app, 'emergency_name', text);
      if (r?.refused) return retry(C.emergencyName);
      break;
    case 'emergency_phone': {
      const p = parsePhone(text);
      r = p ? await c.answer(app, 'emergency_phone', p) : { refused: 'invalid_value' };
      if (r?.refused) return retry(C.emergencyPhoneInvalid);
      break;
    }
    case 'orientation': {
      const i = Number(app.step_data.i ?? 0), score = Number(app.step_data.score ?? 0);
      const pickedText = button(text, `or:${i}`);
      if (pickedText === null || !ORIENTATION[i]) return prompt(c, app, step, app.step_data);
      const next = { i: i + 1, score: score + (Number(pickedText) === ORIENTATION[i].answer ? 1 : 0) };
      if (next.i < ORIENTATION.length) {
        const saved = await c.answer(app, null, null, 'orientation', next);
        await prompt(c, saved.application as App, 'orientation', next);
        return;
      }
      r = await c.answer(app, 'orientation', next.score);
      if (next.score < ORIENTATION.length) {
        await c.text(C.orientationRetry(next.score));
        const again = { i: 0, score: 0 };
        await c.answer(app, null, null, 'orientation', again);
        const q = ORIENTATION[0];
        await c.buttons(q.q, q.options.map((o, k) => ({ id: `${BTN}or:0:${k}`, title: o })));
        return;
      }
      await c.text(C.orientationPassed);
      break;
    }
    case 'terms': {
      const v = button(text, 'terms');
      if (v === 'cancel') { await c.answer(app, null, null, null); await c.text(C.termsDeclined); return; }
      if (v !== 'agree') return prompt(c, app, step, {});
      const { data: t } = await c.db.from('rider_terms').select('version').order('version', { ascending: false }).limit(1).maybeSingle();
      r = await c.answer(app, 'terms', t?.version ?? null);
      if (r?.refused) return prompt(c, app, step, {});
      break;
    }
    default:
      return askNext(c, app);
  }
  if (r?.refused) { await c.text(C.error); return; }
  await askNext(c, (r?.application ?? app) as App);
}

async function riderIdFor(c: Conversation, phone: string): Promise<string | null> {
  const { data } = await c.db.from('riders').select('id').eq('phone', phone).maybeSingle();
  return data?.id ?? null;
}

type BankPick =
  | { kind: 'ask'; step: string; data: Record<string, any> }
  | { kind: 'done' }
  | { kind: 'account'; bankName: string; account: NonNullable<Extract<Awaited<ReturnType<typeof checkBankAccount>>, { ok: true }>['account']> };

/** The bank name → (pick) → account number steps shared by sign-up and bank change. */
async function bankStep(c: Conversation, step: string, text: string, data: Record<string, any>, idName: string): Promise<BankPick> {
  if (step === 'bank_name' || step === 'bank_pick') {
    const code = step === 'bank_pick' ? button(text, 'bank') : null;
    const banks = await listBanks();
    if (!banks.ok) { await c.text(C.bankUnavailable); return { kind: 'done' }; }
    const found = code ? banks.value.filter(b => b.code === code) : findBanks(banks.value, text);
    if (found.length === 1) {
      await c.text(C.accountNumber);
      return { kind: 'ask', step: 'account_number', data: { bank_code: found[0].code, bank_name: found[0].name.slice(0, 80) } };
    }
    if (found.length >= 2 && found.length <= 3) {
      await c.buttons(C.bankPick, found.map(b => ({ id: `${BTN}bank:${b.code}`, title: b.name.slice(0, 20) })));
      return { kind: 'ask', step: 'bank_pick', data: {} };
    }
    await c.text(C.bankUnknown);
    return { kind: 'ask', step: 'bank_name', data: {} };
  }
  const checked = await checkBankAccount(idName, String(data.bank_code ?? ''), text);
  if (!checked.ok) {
    await c.text(checked.reason === 'invalid_number' ? C.accountInvalid : checked.reason === 'not_found' ? C.accountNotFound : C.bankUnavailable);
    return { kind: 'ask', step: 'account_number', data };
  }
  return { kind: 'account', bankName: String(data.bank_name ?? ''), account: checked.account };
}

/** WD-F56 for an approved (or paused) member: BANK → bank name → account → W-D69 YES/NO. */
async function bankChangeStep(c: Conversation, m: RiderMessage, state: State, text: string): Promise<void> {
  const ms = state.member_step!;
  const picked = await bankStep(c, ms.step, text, ms.data ?? {}, state.member_name ?? '');
  if (picked.kind === 'ask') { await c.rpc('svc_wdr_member_step', { p_phone: m.from, p_step: picked.step, p_step_data: picked.data }); return; }
  if (picked.kind === 'done') return;
  await c.rpc('svc_wdr_member_step', { p_phone: m.from, p_step: null, p_step_data: {} });
  const r = await c.rpc('svc_wdr_bank_change_start', { p_phone: m.from, p_bank_code: picked.account.bank_code,
    p_bank_name: picked.bankName, p_last4: picked.account.last4, p_hmac: picked.account.hmac,
    p_resolved_name: picked.account.resolved_name, p_name_match: picked.account.name_match,
    p_recipient_code: picked.account.recipient_code });
  if (r?.refused) {
    await c.text(r.refused === 'phone_change_lock' ? C.bankChangeLocked : r.refused === 'name_mismatch' ? C.bankChangeMismatch
      : r.refused === 'same_account' ? C.bankChangeSame : C.error);
    return;
  }
  await c.text(C.bankConfirm(picked.bankName, picked.account.last4));
}

export const _test = { nextStep };
