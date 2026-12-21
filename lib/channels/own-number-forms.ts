/**
 * #1336: WhatsApp forms after a Reconnect moved a shop's own number to a new Meta Messaging Account. Server only.
 *
 * - `missingForms` is the one "missing form" rule (S10a), worked out when read. The banner (S14), support's
 *   Finish tool (S13) and the scheduled retry (S12) all use it. It never reads moves.
 * - `afterOwnNumberMove` is the work after the Reconnect's reply (S11): forms first (S10), then templates (F8),
 *   then the catalog (F10), each within the callback's time. It sends no notice.
 * - `retryMovedForms` is the scheduled pass (S12): one automatic retry where a retry cannot make a duplicate,
 *   then one owner email and one support alert per move while forms are still missing.
 *
 * Every read is filtered by the business id the caller has already checked (B9-1).
 */
import { createServiceClient } from '@/lib/supabase/service';
import { compilePublication } from '@/lib/whatsapp-forms/publication';
import { nativeFormsEnabled } from '@/lib/whatsapp-forms/release-gate';
import { finishKnownNativeForm, formEventState, publishNativeForm, type PublishableForm } from '@/lib/whatsapp-forms/publish-native-form';
import { ownChannel } from '@/lib/channels/own-number-connect';
import { digitsOf } from '@/lib/channels/own-number-attempt';
import { recordNoticeDue, sendNotice } from '@/lib/channels/own-number-notify';
import { syncShopCatalog } from '@/lib/channels/catalog-sync';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';

type Db = ReturnType<typeof createServiceClient>;

/** A row on the current account that a run claimed this recently is still being worked on (S12 in-flight rule). */
export const IN_FLIGHT_MS = 6 * 60_000;
const MINUTE = 60_000;

export interface PublicationRow {
  id: string; form_id: string; revision: string; waba_id: string; phone_number_id: string; status: string;
  meta_flow_id: string | null; auto_retried_at: string | null; claimed_at: string;
}
export interface MissingForm {
  form: PublishableForm;
  revision: string;
  /** The name the publish used at Meta, for support's manual check (S13 case 2). */
  metaName: string;
  /** The other accounts this revision is published on (on this channel). */
  publishedOn: string[];
  /** The row on the current account, when there is one. Never 'published'. */
  current: PublicationRow | null;
  /** 1: Meta form id known. 2: outcome unknown (support only). 3: not attempted. */
  case: 1 | 2 | 3;
  retryUsed: boolean;
  inFlight: boolean;
  /** No event, or its event is upcoming and published: a publish can be finished now. */
  eventReady: boolean;
}
export interface MissingForms { channel: { id: string; waba_id: string; phone_number_id: string; phone_number: string | null } | null; forms: MissingForm[] }

/** S10a, read now: an active form whose current version is published on this channel under another account,
 * not on the current one, and whose event (if any) has not passed. No own number → none. */
export async function missingForms(db: Db, businessId: string): Promise<MissingForms> {
  const own = await ownChannel(db, businessId);
  if (!own?.waba_id || !own.phone_number_id) return { channel: null, forms: [] };
  const channel = { id: own.id, waba_id: own.waba_id, phone_number_id: own.phone_number_id, phone_number: own.phone_number };
  const { data: rows, error } = await db.from('native_form_publications')
    .select('id,form_id,revision,waba_id,phone_number_id,status,meta_flow_id,auto_retried_at,claimed_at')
    .eq('business_id', businessId).eq('channel_id', channel.id);
  if (error) throw new Error('Publications could not be read.');
  const publications = (rows ?? []) as PublicationRow[];
  const formIds = [...new Set(publications.filter(row => row.status === 'published' && row.waba_id !== channel.waba_id).map(row => row.form_id))];
  if (!formIds.length) return { channel, forms: [] };
  const { data: found, error: formError } = await db.from('forms').select('id,title,description,fields,settings,is_active')
    .eq('business_id', businessId).eq('is_active', true).in('id', formIds);
  if (formError) throw new Error('Forms could not be read.');

  const forms: MissingForm[] = [];
  for (const form of (found ?? []) as PublishableForm[]) {
    let revision: string;
    let eventId: unknown;
    try { const compiled = compilePublication(form); revision = compiled.revision; eventId = compiled.config.settings?.registration_event_id; } catch { continue; }
    const same = publications.filter(row => row.form_id === form.id && row.revision === revision);
    const here = same.find(row => row.waba_id === channel.waba_id && row.phone_number_id === channel.phone_number_id) ?? null;
    const publishedOn = [...new Set(same.filter(row => row.status === 'published' && row.waba_id !== channel.waba_id).map(row => row.waba_id))];
    if (!publishedOn.length || here?.status === 'published') continue;
    // A past event can never be used again (S10): not missing. An upcoming unpublished one may be published again.
    const event = await formEventState(db, businessId, eventId);
    if (event === 'passed') continue;
    const kind = !here ? 3 : here.meta_flow_id && ['needs_review', 'draft'].includes(here.status) ? 1 : 2;
    forms.push({
      form, revision, metaName: `Waaiio ${form.title} ${revision.slice(0, 12)}`, publishedOn, current: here, case: kind,
      retryUsed: !!here?.auto_retried_at, inFlight: !!here && Date.now() - Date.parse(here.claimed_at) < IN_FLIGHT_MS,
      eventReady: event === 'none' || event === 'upcoming',
    });
  }
  return { channel, forms };
}

/** Races work against a deadline; on time-out it stops waiting (the work is not undone). */
async function until<T>(deadline: number, work: Promise<T>): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - Date.now())); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

export interface Move { businessId: string; fromWabaId: string; toWabaId: string; token: string; ownerId: string; channelId: string; phoneId: string }
/** S11 limits, from the callback's start. */
export const FORMS_START_BY_MS = 200_000;
export const AFTER_WORK_UNTIL_MS = 280_000;
const FORMS_PER_MOVE = 10;

/**
 * S11, inside after(): never throws. S10 republishes up to 10 forms published on the old account, starting none
 * after 200 s; then F8 templates and F10 catalog are raced to 280 s. Anything not done is found later by S12.
 */
export async function afterOwnNumberMove(db: Db, move: Move, startedAt: number): Promise<void> {
  try {
    if (nativeFormsEnabled()) {
      const { forms } = await missingForms(db, move.businessId);
      let started = 0;
      for (const item of forms) {
        // Only rows never attempted on the new account: any other row is never repeated here (S10).
        if (item.case !== 3 || !item.publishedOn.includes(move.fromWabaId)) continue;
        if (started >= FORMS_PER_MOVE || Date.now() - startedAt >= FORMS_START_BY_MS) break;
        started++;
        await publishNativeForm(db, move.businessId, item.form);
      }
    }
  } catch {
    logger.error('[OWN-NUMBER] form republish after a move failed');
  }
  const deadline = startedAt + AFTER_WORK_UNTIL_MS;
  try {
    const { provisionTemplates } = await import('@/lib/channels/provision-templates');
    await until(deadline, provisionTemplates(move.toWabaId, move.token, { kind: 'dedicated', scope: {
      db, businessId: move.businessId, ownerId: move.ownerId, channelId: move.channelId, wabaId: move.toWabaId,
      phoneId: move.phoneId, token: move.token, deadline: startedAt + 260_000,
    } }));
  } catch {
    logger.error('[OWN-NUMBER] template provisioning after a move failed');
  }
  try {
    const { data: shop, error } = await db.from('businesses').select('id,name,country_code,whatsapp_catalog_id').eq('id', move.businessId).maybeSingle();
    if (error) throw new Error('shop could not be read');
    // Only a shop that already had a catalog (Q3 B): none is created for the others.
    if (shop?.whatsapp_catalog_id) await until(deadline, syncShopCatalog(db, shop));
  } catch {
    logger.error('[OWN-NUMBER] catalog sync after a move failed');
  }
}

interface MoveRow { audit_id: string; business_id: string; channel_id: string; from_waba_id: string; to_waba_id: string; moved_at: string }
/** S12 limits. */
const SETTLED_MS = 6 * MINUTE;
/** Retries look at moves up to 24 h old (S12). */
const LOOK_BACK_MS = 24 * 60 * MINUTE;
/** The notice looks 2 h further back, so a move that reaches its 23 h 50 m last call still gets its notice when
 * the next few 10-minute runs are late or fail (#1336 S12 clarification, reviewer B P2-1). */
const NOTICE_LOOK_BACK_MS = 26 * 60 * MINUTE;
/** svc_own_number_moves returns at most this many rows; a pass reads at most MOVE_PAGES pages. */
const MOVES_PER_PAGE = 200;
const MOVE_PAGES = 5;
const LAST_CALL_MS = (23 * 60 + 50) * MINUTE;
const RETRY_START_BY_MS = 200_000;
const RETRIES_PER_RUN = 25;

/** An unused automatic retry: case 1 (known Meta form) or case 3 (not attempted). */
const retryWaiting = (item: MissingForm) => (item.case === 1 && !item.retryUsed) || item.case === 3;

/**
 * S12 case 1 guard: one conditional UPDATE claims the row's one retry. Only the caller that gets the row back
 * continues. `claimed_at` older than 6 minutes, so no run still working on it is overtaken.
 */
async function claimRetry(db: Db, row: PublicationRow): Promise<boolean> {
  const now = new Date();
  const { data, error } = await db.from('native_form_publications')
    .update({ status: 'draft', auto_retried_at: now.toISOString(), claimed_at: now.toISOString() })
    .eq('id', row.id).not('meta_flow_id', 'is', null).is('auto_retried_at', null).in('status', ['needs_review', 'draft'])
    .lt('claimed_at', new Date(now.getTime() - IN_FLIGHT_MS).toISOString()).select('id');
  return !error && (data?.length ?? 0) === 1;
}

/** The scheduled pass (S12). Never throws; returns counts only. */
export async function retryMovedForms(startedAt = Date.now()): Promise<{ moves: number; retried: number; notices: number; failed: number }> {
  const out = { moves: 0, retried: 0, notices: 0, failed: 0 };
  const db = createServiceClient();
  let moves: MoveRow[];
  try {
    // The read returns at most 200 moves, oldest first: read on from the last one seen, for a few pages.
    const seen = new Map<string, MoveRow>();
    let since = new Date(Date.now() - NOTICE_LOOK_BACK_MS).toISOString();
    for (let page = 0; page < MOVE_PAGES; page++) {
      const { data, error } = await db.rpc('svc_own_number_moves', { p_since: since });
      if (error) throw new Error('moves could not be read');
      const rows = (data ?? []) as MoveRow[];
      for (const row of rows) seen.set(row.audit_id, row);
      if (rows.length < MOVES_PER_PAGE || rows[rows.length - 1].moved_at === since) break;
      since = rows[rows.length - 1].moved_at;
    }
    // Moves younger than 6 minutes belong to their own after() run.
    moves = [...seen.values()].filter(move => Date.now() - Date.parse(move.moved_at) >= SETTLED_MS);
  } catch (err) {
    reportFailure(err, { area: 'cron', op: 'own_number_form_retry', job: 'own-number-form-retry' });
    return { ...out, failed: 1 };
  }
  out.moves = moves.length;

  // While native forms are switched off nothing is retried or announced (missing forms are not usable anyway).
  if (!nativeFormsEnabled()) return out;

  // One retry per form, at most 25 per run, nothing new after 200 s; only for moves up to 24 h old.
  let budget = RETRIES_PER_RUN;
  {
    const retryMoves = moves.filter(move => Date.now() - Date.parse(move.moved_at) < LOOK_BACK_MS);
    for (const businessId of new Set(retryMoves.map(move => move.business_id))) {
      if (budget <= 0 || Date.now() - startedAt >= RETRY_START_BY_MS) break;
      try {
        for (const item of (await missingForms(db, businessId)).forms) {
          if (budget <= 0 || Date.now() - startedAt >= RETRY_START_BY_MS) break;
          // An event form waits for its event to be published; its retry is kept for then.
          if (!item.eventReady) continue;
          if (item.case === 1 && !item.retryUsed && !item.inFlight) {
            if (!await claimRetry(db, item.current!)) continue;
            budget--;
            out.retried++;
            await finishKnownNativeForm(db, businessId, item.current!.id);
          } else if (item.case === 3) {
            // The insert carries auto_retried_at: a parallel run gets the unique-key error and stops.
            budget--;
            const done = await publishNativeForm(db, businessId, item.form, { autoRetry: true });
            if (done.ok || done.reason === 'provider') out.retried++;
          }
        }
      } catch {
        out.failed++;
      }
    }
  }

  // One notice per move, once no retry is waiting, or at 23 h 50 m.
  const missing = new Map<string, MissingForms>();
  for (const move of moves) {
    try {
      const found = missing.get(move.business_id) ?? await missingForms(db, move.business_id);
      missing.set(move.business_id, found);
      if (!found.forms.length) continue;
      if (found.forms.some(retryWaiting) && Date.now() - Date.parse(move.moved_at) < LAST_CALL_MS) continue;
      const claim = await takeNoticeClaim(db, move.audit_id);
      if (!claim) continue;
      await notifyMissing(db, move, found, claim);
      out.notices++;
    } catch {
      out.failed++;
    }
  }
  if (out.failed) reportFailure(new Error('some own number form retries failed'), { area: 'cron', op: 'own_number_form_retry', job: 'own-number-form-retry' });
  return out;
}

const NOTICE_WINDOW = '31 days';
type NoticeClaim = { key: string; hit: string };
/** One claim per move (M600 take-hit), so two passes never both send; null when already claimed. */
async function takeNoticeClaim(db: Db, auditId: string): Promise<NoticeClaim | null> {
  const key = `own_number:forms_notice:${auditId}`;
  const { data, error } = await db.rpc('own_number_take_hit', { p_key: key, p_limit: 1, p_window: NOTICE_WINDOW });
  if (error) throw new Error('own number limit could not be read');
  return typeof data === 'string' ? { key, hit: data } : null;
}

/**
 * The owner email (F9 words) and the support alert, under the caller's claim. Until the notice is recorded as
 * due, a failure gives the claim back so a later pass tries again; once it is recorded, the daily notice job
 * owns any retry.
 */
async function notifyMissing(db: Db, move: MoveRow, found: MissingForms, claim: NoticeClaim): Promise<void> {
  let notice;
  try {
    const { data: shop, error } = await db.from('businesses').select('owner_id,name').eq('id', move.business_id).maybeSingle();
    if (error || !shop) throw new Error('shop could not be read');
    notice = await recordNoticeDue({ ownerId: shop.owner_id, businessId: move.business_id, digits: digitsOf(found.channel?.phone_number ?? '') },
      { kind: 'forms_missing', audit_id: move.audit_id });
    if (!notice) throw new Error('notice could not be recorded');
    reportFailure(new Error('own number forms are missing after a Reconnect'), { area: 'own_number_forms', op: 'forms_missing', businessId: move.business_id });
    const owner = await db.auth.admin.getUserById(shop.owner_id);
    await sendNotice(db, notice, shop.name, owner.data.user?.email);
  } catch (err) {
    if (!notice) {
      const { error } = await db.rpc('own_number_give_back', { p_key: claim.key, p_hit: claim.hit, p_window: NOTICE_WINDOW });
      if (error) reportFailure(new Error('own number forms notice claim could not be given back'), { area: 'own_number_forms', op: 'forms_missing', businessId: move.business_id });
    }
    throw err;
  }
}
