/**
 * Staging-only WhatsApp capture switch (#1665 r7 S2, S3; CTO Q6 option a, conditions 1–4, 7).
 *
 * Lives at the `MetaCloudService` messages boundary (`callApi`). A `/messages` send is captured
 * (stored, never posted to Meta) only when ALL THREE hold, checked in this order:
 *   1. the recipient, after normalisation, exactly matches +1 202 555 0100–0199 (reserved fiction);
 *   2. `WHATSAPP_CAPTURE_STAGING` is exactly `on`;
 *   3. this server's own Supabase project ref, derived from its Supabase URL, is the hard-coded
 *      staging ref. An unknown or production ref never captures and logs an error.
 * Anything else, and every non-message call (media upload, templates, profile), goes to Meta
 * exactly as before. With the flag unset, `captureSend` is never entered (S3 e).
 *
 * Tripwire (S3 d, runtime part): a production-ref server that sees the flag variable set at all
 * logs an error and raises one Sentry alert per process. The deploy-time check on the variable
 * name is #1667 (release lane).
 */
import * as Sentry from '@sentry/nextjs';
import { logger } from '@/lib/logger';
import { PRODUCTION_SUPABASE_REF, STAGING_SUPABASE_REF, supabaseRefFromUrl } from '@/lib/supabase/project-refs';
import { inCaptureRange, normalisePhone } from './reserved-range';
import { currentCaptureLabels } from './capture-context';

export const CAPTURE_FLAG = 'WHATSAPP_CAPTURE_STAGING';
export const CAPTURED_ID_PREFIX = 'captured.';

/** True for a synthetic id returned by a captured send; real Meta ids start with `wamid.`. */
export function isCapturedMessageId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(CAPTURED_ID_PREFIX);
}

const serverRef = () => supabaseRefFromUrl(process.env.NEXT_PUBLIC_SUPABASE_URL);

/** The S2 hard-coded staging check: this server's own Supabase ref is the staging ref. Also gates the S5 read-back. */
export function isStagingServer(): boolean {
  return serverRef() === STAGING_SUPABASE_REF;
}

let tripwireFired = false;

/** S3(d): once per process, production ref + flag variable present → error log + Sentry. */
export function captureTripwire(): void {
  if (tripwireFired || process.env[CAPTURE_FLAG] === undefined) return;
  if (serverRef() !== PRODUCTION_SUPABASE_REF) return;
  tripwireFired = true;
  logger.error(`[BOT-CAPTURE] ${CAPTURE_FLAG} is set on a production server; it is ignored there`);
  try {
    Sentry.captureMessage(`${CAPTURE_FLAG} set on production`, { level: 'error', tags: { area: 'bot_capture' } });
  } catch { /* alerting must never break a send */ }
}

/** Test seam: lets each test see the tripwire fire once. */
export function resetCaptureTripwireForTests(): void {
  tripwireFired = false;
}

/** S2: capture or send. Order is fixed: range, then flag, then the server's own ref. */
export function shouldCapture(endpoint: string, body: Record<string, unknown>): boolean {
  if (!/\/messages$/.test(endpoint)) return false;
  if (!inCaptureRange(body.to)) return false;
  if (process.env[CAPTURE_FLAG] !== 'on') return false;
  const ref = serverRef();
  if (ref !== STAGING_SUPABASE_REF) {
    logger.error('[BOT-CAPTURE] capture refused: this server is not the staging project', { ref: ref === PRODUCTION_SUPABASE_REF ? 'production' : 'unknown' });
    return false;
  }
  return true;
}

export interface CapturedRow {
  recipient: string;
  phone_number_id: string;
  message_type: 'text' | 'buttons' | 'list' | 'image' | 'document' | 'audio' | 'template' | 'other';
  text: string | null;
  header: string | null;
  footer: string | null;
  buttons: Array<{ id: string; title: string }> | null;
  rows: Array<{ id: string; title: string; description?: string }> | null;
  media_url: string | null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** A template parameter's readable value: text, quick-reply payload, or the fallback of a currency/date. */
function paramValue(p: unknown): string | null {
  const o = obj(p);
  return str(o.text) ?? str(o.payload) ?? str(obj(o.currency).fallback_value) ?? str(obj(o.date_time).fallback_value);
}

const joined = (values: Array<string | null>): string | null => {
  const kept = values.filter((v): v is string => v !== null);
  return kept.length > 0 ? kept.join('\n') : null;
};

/**
 * A template send keeps what the customer would read (S5), in the existing columns:
 *  - `header`: the template name;
 *  - `text`: the body parameter values, one per line (an OTP template's code is here);
 *  - `footer`: the header component's text parameter values, one per line (a template's footer
 *    is fixed, so the column is otherwise unused for templates);
 *  - `buttons`: one entry per button parameter, `id` = `<sub_type>:<index>`, `title` = its value
 *    (a COPY_CODE / URL suffix or a quick-reply payload).
 */
function templateFields(t: Record<string, unknown>): Pick<CapturedRow, 'message_type' | 'text' | 'header' | 'footer' | 'buttons'> {
  const components = (Array.isArray(t.components) ? t.components : []).map(obj);
  const params = (c: Record<string, unknown>) => (Array.isArray(c.parameters) ? c.parameters : []);
  const ofType = (type: string) => components.filter(c => c.type === type);
  const buttons = ofType('button').flatMap(c => params(c).map(p => ({ id: `${String(c.sub_type ?? 'button')}:${String(c.index ?? '')}`, title: paramValue(p) ?? '' })));
  return {
    message_type: 'template',
    header: str(t.name),
    text: joined(ofType('body').flatMap(params).map(paramValue)),
    footer: joined(ofType('header').flatMap(params).map(paramValue)),
    buttons: buttons.length > 0 ? buttons : null,
  };
}

/** Turns a Cloud API `/messages` body into the stored reply shape (ids kept, S5). */
export function toCapturedRow(phoneNumberId: string, body: Record<string, unknown>): CapturedRow {
  const recipient = normalisePhone(body.to)!;
  const base: CapturedRow = { recipient, phone_number_id: phoneNumberId, message_type: 'other', text: null, header: null, footer: null, buttons: null, rows: null, media_url: null };
  switch (body.type) {
    case 'text':
      return { ...base, message_type: 'text', text: str(obj(body.text).body) };
    case 'interactive': {
      const i = obj(body.interactive);
      const action = obj(i.action);
      const common = { ...base, text: str(obj(i.body).text), header: str(obj(i.header).text), footer: str(obj(i.footer).text) };
      if (i.type === 'button') {
        const buttons = (Array.isArray(action.buttons) ? action.buttons : []).map(b => ({ id: String(obj(obj(b).reply).id ?? ''), title: String(obj(obj(b).reply).title ?? '') }));
        return { ...common, message_type: 'buttons', buttons };
      }
      if (i.type === 'list') {
        const rows = (Array.isArray(action.sections) ? action.sections : []).flatMap(s => (Array.isArray(obj(s).rows) ? (obj(s).rows as unknown[]) : []))
          .map(r => ({ id: String(obj(r).id ?? ''), title: String(obj(r).title ?? ''), ...(str(obj(r).description) ? { description: String(obj(r).description) } : {}) }));
        return { ...common, message_type: 'list', rows };
      }
      return { ...common, message_type: 'other', media_url: str(obj(action.parameters).url) };
    }
    case 'image':
    case 'document':
    case 'audio': {
      const m = obj(body[body.type as string]);
      return { ...base, message_type: body.type, text: str(m.caption), media_url: str(m.link) ?? (str(m.id) ? `media:${m.id}` : null) };
    }
    case 'template':
      return { ...base, ...templateFields(obj(body.template)) };
    default:
      return base;
  }
}

export interface CapturedResponse {
  messaging_product: string;
  contacts: Array<{ input: string; wa_id: string }>;
  messages: Array<{ id: string }>;
}

/**
 * Stores one captured send and returns a Meta-shaped response with a `captured.` id. A store
 * failure throws: a captured send never falls back to Meta.
 */
export async function captureSend(phoneNumberId: string, body: Record<string, unknown>): Promise<CapturedResponse> {
  const row = toCapturedRow(phoneNumberId, body);
  const labels = currentCaptureLabels();
  const { createServiceClient } = await import('@/lib/supabase/service');
  const { error } = await createServiceClient().rpc('record_bot_capture', {
    p_recipient: row.recipient,
    p_phone_number_id: row.phone_number_id,
    p_message_type: row.message_type,
    p_text: row.text,
    p_header: row.header,
    p_footer: row.footer,
    p_buttons: row.buttons,
    p_rows: row.rows,
    p_media_url: row.media_url,
    p_run_id: labels.runId,
    p_business_id: labels.businessId,
  });
  if (error) {
    logger.error('[BOT-CAPTURE] capture not stored; nothing sent', { code: error.code });
    throw new Error('Captured send could not be stored');
  }
  return { messaging_product: 'whatsapp', contacts: [{ input: String(body.to), wa_id: row.recipient.slice(1) }], messages: [{ id: `${CAPTURED_ID_PREFIX}${globalThis.crypto.randomUUID()}` }] };
}
