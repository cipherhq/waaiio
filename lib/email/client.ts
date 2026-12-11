import { Resend } from 'resend';
import { logger } from '@/lib/logger';
import { PLATFORM_EMAIL_MARKER } from './sender-marker';

const resend = process.env.RESEND_API_KEY
  ? new Resend(process.env.RESEND_API_KEY)
  : null;

const DEFAULT_FROM = process.env.EMAIL_FROM || 'Waaiio <noreply@waaiio.com>';
/** Owner decision 2026-12-10: replies to Waaiio's own emails go to support. Only platform emails get it (see replyToFor). */
export const DEFAULT_REPLY_TO = 'support@waaiio.com';

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ', copy: '©', middot: '·', mdash: '—', ndash: '–', hellip: '…' };
/** "#65" or "#x41" to its character; null when not numeric or out of Unicode's range (never throws). */
function decodeNumericEntity(name: string): string | null {
  const m = /^#(?:x([0-9a-f]{1,6})|(\d{1,7}))$/i.exec(name);
  if (!m) return null;
  const code = m[1] ? parseInt(m[1], 16) : Number(m[2]);
  return code <= 0x10ffff ? String.fromCodePoint(code) : null;
}

/** Our largest template is far below this; a bigger input is cut so the text part stays cheap. */
const HTML_TO_TEXT_MAX = 200_000;

/**
 * Plain-text copy of an email's HTML, sent with every email (spam filters trust mail that has
 * one). Links keep their address: "View order (https://…)". Not a general HTML parser: it only
 * has to read our own templates.
 */
export function htmlToText(html: string): string {
  return html
    .slice(0, HTML_TO_TEXT_MAX)
    .replace(/<(head|style|script|title)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    // Attributes are captured once and searched separately: no nested open-ended scans (slow input).
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_m, attrs: string, label: string) => {
      const quoted = /\bhref=(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
      const href = quoted?.[1] || quoted?.[2];
      const text = label.replace(/<[^>]+>/g, '').trim();
      if (!href) return text;
      const url = href.replace(/^mailto:/i, '');
      return !text || text === url ? url : `${text} (${url})`;
    })
    .replace(/<img\b([^>]*)>/gi, (_m, attrs: string) => /\balt=["']([^"']*)["']/i.exec(attrs)?.[1] ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|tr|table|li)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '• ')
    .replace(/<\/td>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#?\w+);/g, (m, name: string) => ENTITIES[name.toLowerCase()] ?? decodeNumericEntity(name) ?? m)
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface SendEmailOptions {
  to: string | string[];
  subject: string;
  html: string;
  from?: string;
  replyTo?: string;
  /** Plain-text part; made from `html` when omitted. */
  text?: string;
  /** Extra mail headers (e.g. List-Unsubscribe for non-essential mail). */
  headers?: Record<string, string>;
  /** Disable application retries for durably claimed delivery attempts. */
  noRetry?: boolean;
  /**
   * Resend's Idempotency-Key: an email with this key already sent in the last 24
   * hours is not sent again. A 409 invalid_idempotent_request means one was sent
   * under this very key (callers make the key per attempt): reported as already sent.
   */
  idempotencyKey?: string;
}

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 500;

/** A plain address only (no name, quotes, angle brackets, commas or spaces), ≤254 characters. */
const PLAIN_ADDRESS = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/;
export function safeReplyTo(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 254 && PLAIN_ADDRESS.test(value) ? value : undefined;
}

/**
 * True only for wrap()'s own document: it starts with the doctype and the marker sits in its
 * <head>. The marker anywhere else (text a shop typed into a raw-HTML email) does not count.
 */
function isPlatformLayout(html: string): boolean {
  if (!html.startsWith('<!DOCTYPE html>')) return false;
  const at = html.indexOf(PLATFORM_EMAIL_MARKER);
  const headEnd = html.indexOf('</head>');
  return at !== -1 && headEnd !== -1 && at < headEnd;
}

/**
 * Reply-To, Owner decision 2026-12-10: a caller's address when it is a plain valid one (a bad
 * visitor address is dropped, so the email still goes); else support@ only for Waaiio's own
 * platform emails (wrap() with no business name marks them, default sender); else none, so a
 * shop's email (branded layout, raw HTML or `businessFrom`) never sends replies to Waaiio support.
 */
function replyToFor(from: string | undefined, replyTo: string | undefined, html: string): string | undefined {
  if (replyTo !== undefined) return safeReplyTo(replyTo);
  return !from && isPlatformLayout(html) ? DEFAULT_REPLY_TO : undefined;
}

export async function sendEmail({ to, subject, html, from, replyTo, text, headers, noRetry = false, idempotencyKey }: SendEmailOptions) {
  if (!resend) {
    logger.debug(`[EMAIL-DEV] To: ${to} | Subject: ${subject}`);
    return { success: true, dev: true };
  }

  let lastError: unknown = null;
  const maxAttempts = noRetry ? 1 : MAX_RETRIES;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      // The SDK reads camelCase (replyTo); a `reply_to` key was silently dropped before.
      const reply = replyToFor(from, replyTo, html);
      const { data, error } = await resend.emails.send({
        from: from || DEFAULT_FROM,
        to: Array.isArray(to) ? to : [to],
        subject,
        html,
        text: text ?? htmlToText(html),
        ...(reply ? { replyTo: reply } : {}),
        ...(headers ? { headers } : {}),
      }, idempotencyKey ? { idempotencyKey } : undefined);

      if (error) {
        lastError = error;
        if (idempotencyKey && (error as { name?: string }).name === 'invalid_idempotent_request') {
          return { success: true, alreadySent: true };
        }
        // Don't retry on 4xx client errors (bad request, unauthorized, etc.)
        const status = (error as { statusCode?: number }).statusCode;
        if (status && status >= 400 && status < 500) {
          logger.error('[EMAIL] Client error (no retry):', error);
          return { success: false, error };
        }
        logger.warn(`[EMAIL] Attempt ${attempt + 1}/${maxAttempts} failed:`, error);
      } else {
        return { success: true, id: data?.id };
      }
    } catch (err) {
      lastError = err;
      logger.warn(`[EMAIL] Attempt ${attempt + 1}/${maxAttempts} exception:`, (err as Error).message);
    }

    // Exponential backoff before retry
    if (attempt < maxAttempts - 1) {
      await new Promise(resolve => setTimeout(resolve, BASE_DELAY_MS * Math.pow(2, attempt)));
    }
  }

  logger.error('[EMAIL] All retries exhausted:', lastError);
  return { success: false, error: lastError instanceof Error ? lastError.message : lastError };
}

const BATCH_SIZE = 100; // Resend batch API limit per request

export interface SendToEachResult {
  accepted: number;
  failed: number;
}

/**
 * Send the same message as a separate email to each recipient, so no
 * recipient ever sees another's address (#1108). Uses the provider batch API,
 * up to 100 emails per request. A batch is never retried, so an unclear
 * provider failure cannot send anyone the message twice; its recipients are
 * counted as failed.
 */
export async function sendEmailToEach(
  { to, subject, html, from, replyTo, text }: { to: string[]; subject: string; html: string; from?: string; replyTo?: string; text?: string },
): Promise<SendToEachResult> {
  if (!resend) {
    logger.debug(`[EMAIL-DEV] ${to.length} separate emails | Subject: ${subject}`);
    return { accepted: to.length, failed: 0 };
  }
  let accepted = 0;
  let failed = 0;
  const plain = text ?? htmlToText(html);
  const reply = replyToFor(from, replyTo, html);
  for (let i = 0; i < to.length; i += BATCH_SIZE) {
    const chunk = to.slice(i, i + BATCH_SIZE);
    try {
      const { data, error } = await resend.batch.send(
        chunk.map(address => ({
          from: from || DEFAULT_FROM, to: [address], subject, html, text: plain,
          ...(reply ? { replyTo: reply } : {}),
        })),
        { batchValidation: 'permissive' },
      );
      if (error || !data) {
        logger.error('[EMAIL] Batch send failed:', error);
        failed += chunk.length;
        continue;
      }
      const sent = Array.isArray(data.data) ? data.data.length : 0;
      accepted += sent;
      failed += chunk.length - sent;
    } catch (err) {
      logger.error('[EMAIL] Batch send exception:', (err as Error).message);
      failed += chunk.length;
    }
  }
  return { accepted, failed };
}
