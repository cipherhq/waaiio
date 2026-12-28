/**
 * Telling shops before a country opens the payment fee (fee pass-on F57, S31). Server only.
 *
 * One email and one dashboard alert per active shop in the country, at least 30 days before it
 * opens. Each shop's record is two rows in the existing `notifications` table: a "started" row
 * (`queued`) saved before anything is sent, then a result row (`sent` or `failed`). Our own rows,
 * not the mail provider's 24-hour repeat guard, decide who has been told:
 * - a shop with a `sent` result is never sent anything again;
 * - a shop whose latest attempt `failed` is retried, and only what failed is redone (an alert
 *   already added is not added again);
 * - a shop with a start but no result is listed for staff, never sent again by itself;
 * - if a "started" row cannot be saved, nothing is sent and the run stops;
 * - two runs at once never both tell a shop: a "started" row's id is fixed by the shop, country,
 *   opening date and attempt number, so the second run's insert of the same attempt is refused by
 *   the table's own primary key, and that run leaves the shop to the first.
 * A shop with no email gets the alert only. Shops in other countries are never read.
 *
 * The email and alert words are the Owner-approved text in requirements r6 (2.9, F57).
 */
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAlert } from '@/lib/alerts/create-alert';
import { sendEmail } from '@/lib/email/client';
import { escText } from '@/lib/email/escape';
import { wrap } from '@/lib/email/layout';
import { customerFeeDateMs, customerFeeTodayUtc } from '@/shared/customer-fee-config';

/** Marks our rows in `notifications.metadata`, so no other notice is ever counted. */
export const CUSTOMER_FEE_NOTICE_KIND = 'customer_fee_notice';
/** F57: shops are told at least this many days before the country opens. */
export const CUSTOMER_FEE_NOTICE_MIN_DAYS = 30;
/** Shops handled in one run, so a run ends well inside the route's time limit. Run again for more. */
export const CUSTOMER_FEE_NOTICE_BATCH = 100;

export const CUSTOMER_FEE_NOTICE_TITLE = 'New: you can ask customers to pay the payment fee';

/** "1 March 2027" for `2027-03-01`. */
export function customerFeeNoticeDate(opensOn: string): string {
  return new Date(`${opensOn}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
}

/** The approved text, with the opening date filled in. */
export function customerFeeNoticeText(opensOn: string): string {
  return `From ${customerFeeNoticeDate(opensOn)}, you can choose to add the payment fee to your customer's total. `
    + 'It is off, and nothing changes unless you turn it on. '
    + 'We have updated our terms and refund policy to explain it.';
}

function noticeHtml(opensOn: string, appUrl: string): string {
  const terms = `<a href="${appUrl}/terms" style="color:#6C2BD9">terms</a>`;
  const refund = `<a href="${appUrl}/refund-policy" style="color:#6C2BD9">refund policy</a>`;
  const text = escText(customerFeeNoticeText(opensOn))
    .replace('our terms and refund policy', `our ${terms} and ${refund}`);
  return wrap(`<div style="font-family:system-ui,sans-serif;max-width:500px;margin:0 auto">
    <h2 style="color:#6C2BD9">${escText(CUSTOMER_FEE_NOTICE_TITLE)}</h2>
    <p style="color:#374151;line-height:1.6">${text}</p>
  </div>`);
}

/** Longest reason a full admin may give for opening without the 30 days' notice. */
export const CUSTOMER_FEE_NOTICE_WAIVER_REASON_MAX = 500;

/**
 * Why a country and date cannot be announced, or null. `today` is a UTC `YYYY-MM-DD`.
 * The default is at least 30 days' notice. `withoutNotice` is the recorded exception a full admin
 * can choose (Owner decision 2026-12-28, "open at release"): the date may then be today or later,
 * never in the past. The route binds that choice and its reason to the security check.
 */
export function customerFeeNoticeProblem(
  country: unknown, opensOn: unknown, today: string = customerFeeTodayUtc(), opts: { withoutNotice?: boolean } = {},
): string | null {
  if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country)) return 'Choose a country.';
  const opens = customerFeeDateMs(opensOn);
  const now = customerFeeDateMs(today);
  if (opens === null || now === null) return 'Give the opening date as YYYY-MM-DD.';
  if (opts.withoutNotice) {
    if (opens < now) return 'The opening date cannot be in the past.';
    return null;
  }
  if (opens - now < CUSTOMER_FEE_NOTICE_MIN_DAYS * 86_400_000) {
    return `The opening date must be at least ${CUSTOMER_FEE_NOTICE_MIN_DAYS} days from today.`;
  }
  return null;
}

/** What is wrong with the reason given for opening without 30 days' notice, or null. */
export function customerFeeNoticeWaiverReasonProblem(reason: unknown): string | null {
  if (typeof reason !== 'string' || reason.trim().length < 10) {
    return 'Say why the shops are not given 30 days\' notice (at least 10 characters).';
  }
  if (reason.trim().length > CUSTOMER_FEE_NOTICE_WAIVER_REASON_MAX) {
    return `Keep the reason under ${CUSTOMER_FEE_NOTICE_WAIVER_REASON_MAX} characters.`;
  }
  return null;
}

interface NoticeRow {
  business_id: string;
  status: 'queued' | 'sent' | 'failed' | 'delivered';
  created_at: string;
  failed_reason: string | null;
  metadata: { kind?: string; country?: string; attempt?: string; alert?: string } | null;
}

interface Shop { id: string; name: string; owner_id: string | null }

export type ShopState = 'told' | 'to_send' | 'retry' | 'started_no_result';

export interface ShopStatus {
  businessId: string;
  name: string;
  state: ShopState;
  /** An alert was already added on an earlier attempt, so a retry sends the email only. */
  alertAdded: boolean;
  /** The latest failure, for a retry. */
  failedReason?: string;
  /** Attempts already made for this shop and country; the next one is numbered this plus one. */
  attempts: number;
}

/** Each shop's state from its rows for this country. Rows are grouped by attempt. */
function stateOf(rows: NoticeRow[]): { state: ShopState; alertAdded: boolean; failedReason?: string; attempts: number } {
  if (rows.length === 0) return { state: 'to_send', alertAdded: false, attempts: 0 };
  const alertAdded = rows.some(r => r.metadata?.alert === 'added');
  const attempts = new Map<string, NoticeRow[]>();
  for (const r of rows) {
    const key = r.metadata?.attempt ?? '';
    attempts.set(key, [...(attempts.get(key) ?? []), r]);
  }
  if (rows.some(r => r.status === 'sent' || r.status === 'delivered')) return { state: 'told', alertAdded, attempts: attempts.size };
  // Any attempt with a start and no result: staff decide. Never resent by itself.
  for (const group of attempts.values()) {
    if (!group.some(r => r.status === 'failed')) return { state: 'started_no_result', alertAdded, attempts: attempts.size };
  }
  const latest = [...rows].filter(r => r.status === 'failed').sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  return { state: 'retry', alertAdded, failedReason: latest?.failed_reason ?? undefined, attempts: attempts.size };
}

/**
 * The id of a shop's "started" row for one attempt: the same for every run that would make that
 * attempt, so the primary key lets only one of them save it. Shaped as a UUID (version 8).
 */
export function customerFeeNoticeAttemptId(businessId: string, country: string, opensOn: string, attemptNo: number): string {
  const h = createHash('sha256').update(`${CUSTOMER_FEE_NOTICE_KIND}|${businessId}|${country}|${opensOn}|${attemptNo}`).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** PostgreSQL's unique-violation code, as PostgREST passes it on. */
const UNIQUE_VIOLATION = '23505';

/** Every active shop in the country with its state. Reads nothing outside the country. */
export async function customerFeeNoticeStatus(db: SupabaseClient, country: string): Promise<ShopStatus[]> {
  const { data: shops, error } = await db.from('businesses')
    .select('id, name, owner_id').eq('country_code', country).eq('status', 'active');
  if (error) throw new Error(`Could not read the shops: ${error.message}`);
  const list = (shops ?? []) as Shop[];
  if (list.length === 0) return [];

  const { data: rows, error: rowsError } = await db.from('notifications')
    .select('business_id, status, created_at, failed_reason, metadata')
    .in('business_id', list.map(s => s.id))
    .eq('type', 'system')
    .eq('metadata->>kind', CUSTOMER_FEE_NOTICE_KIND)
    .eq('metadata->>country', country);
  if (rowsError) throw new Error(`Could not read who has been told: ${rowsError.message}`);
  const byShop = new Map<string, NoticeRow[]>();
  for (const r of (rows ?? []) as NoticeRow[]) byShop.set(r.business_id, [...(byShop.get(r.business_id) ?? []), r]);

  return list
    .map(s => ({ businessId: s.id, name: s.name, ...stateOf(byShop.get(s.id) ?? []) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface NoticeRunResult {
  sent: number;
  failed: Array<{ businessId: string; name: string; reason: string }>;
  /** Started earlier with no result: listed for staff, not sent. */
  startedNoResult: Array<{ businessId: string; name: string }>;
  alreadyTold: number;
  /** Left for the next run (more shops than one batch). */
  remaining: number;
  /** Set when the run stopped early because a "started" row could not be saved. */
  stoppedReason?: string;
}

/**
 * Sends to every shop that has not been told and retries known failures, at most one batch.
 * `opensOn` must already have passed `customerFeeNoticeProblem`.
 */
export async function runCustomerFeeNotice(
  db: SupabaseClient,
  input: { country: string; opensOn: string; appUrl: string; batch?: number },
): Promise<NoticeRunResult> {
  const { country, opensOn, appUrl } = input;
  const statuses = await customerFeeNoticeStatus(db, country);
  const result: NoticeRunResult = {
    sent: 0, failed: [], startedNoResult: [], alreadyTold: 0, remaining: 0,
  };
  const work: ShopStatus[] = [];
  for (const s of statuses) {
    if (s.state === 'told') result.alreadyTold += 1;
    else if (s.state === 'started_no_result') result.startedNoResult.push({ businessId: s.businessId, name: s.name });
    else work.push(s);
  }
  const batch = work.slice(0, input.batch ?? CUSTOMER_FEE_NOTICE_BATCH);
  result.remaining = work.length - batch.length;
  if (batch.length === 0) return result;

  const owners = await ownerEmails(db, batch.map(s => s.businessId));
  const subject = CUSTOMER_FEE_NOTICE_TITLE;
  const body = customerFeeNoticeText(opensOn);

  for (const shop of batch) {
    const email = owners.get(shop.businessId) ?? null;
    const attempt = customerFeeNoticeAttemptId(shop.businessId, country, opensOn, shop.attempts + 1);
    const meta = { kind: CUSTOMER_FEE_NOTICE_KIND, country, opens_on: opensOn, attempt };

    // 1. The "started" row, before anything is sent. Its id is the claim: if another run has
    //    already saved this attempt, that run is telling this shop, so leave it and go on. Any
    //    other failure to save it stops the whole run.
    const { error: startError } = await db.from('notifications').insert({
      id: attempt, business_id: shop.businessId, type: 'system', channel: 'email', status: 'queued',
      recipient_email: email, subject, body, metadata: meta,
    });
    if (startError && (startError as { code?: string }).code === UNIQUE_VIOLATION) {
      result.startedNoResult.push({ businessId: shop.businessId, name: shop.name });
      continue;
    }
    if (startError) {
      result.stoppedReason = `Could not save the record for ${shop.name}, so nothing more was sent: ${startError.message}`;
      result.remaining += batch.length - batch.indexOf(shop);
      return result;
    }

    // 2. The alert, unless an earlier attempt added it.
    let alert: 'added' | 'failed' | 'already' = 'already';
    let reason: string | null = null;
    // What the row keeps: never the provider's or the database's own words. The shop's owner can
    // read their own notification rows, so the full text goes only to staff, in this run's answer.
    let rowReason: string | null = null;
    if (!shop.alertAdded) {
      const { error: alertError } = await createAlert(db, {
        businessId: shop.businessId, type: CUSTOMER_FEE_NOTICE_KIND, severity: 'info',
        title: subject, message: body, metadata: { country, opens_on: opensOn },
      });
      alert = alertError ? 'failed' : 'added';
      if (alertError) { reason = `alert: ${alertError.message}`; rowReason = 'alert: not saved'; }
    }

    // 3. The email: only when the alert is there (so a retry never doubles it), and the shop has one.
    let emailOutcome: 'sent' | 'none' | 'failed' | 'not_tried' = 'not_tried';
    if (alert !== 'failed') {
      if (!email) {
        emailOutcome = 'none';
      } else {
        try {
          const mail = await sendEmail({
            to: email, subject, html: noticeHtml(opensOn, appUrl), text: body,
            idempotencyKey: `customer-fee-notice-${attempt}`, noRetry: true,
          });
          emailOutcome = mail?.success ? 'sent' : 'failed';
          if (!mail?.success) { reason = `email: ${String((mail as { error?: unknown })?.error ?? 'refused')}`; rowReason = 'email: not sent'; }
        } catch (err) {
          emailOutcome = 'failed';
          reason = `email: ${err instanceof Error ? err.message : String(err)}`;
          rowReason = 'email: not sent';
        }
      }
    }

    // 4. The result row. If it cannot be saved the shop shows as started with no result: staff decide.
    const ok = reason === null;
    const { error: resultError } = await db.from('notifications').insert({
      business_id: shop.businessId, type: 'system', channel: 'email', status: ok ? 'sent' : 'failed',
      recipient_email: email, subject, body,
      metadata: { ...meta, alert, email: emailOutcome },
      sent_at: ok ? new Date().toISOString() : null,
      failed_reason: rowReason,
    });
    if (resultError) result.startedNoResult.push({ businessId: shop.businessId, name: shop.name });
    else if (ok) result.sent += 1;
    else result.failed.push({ businessId: shop.businessId, name: shop.name, reason: reason! });
  }
  return result;
}

/** The owner's sign-in email for each shop; a shop without one is left out. */
async function ownerEmails(db: SupabaseClient, businessIds: string[]): Promise<Map<string, string>> {
  const { data: shops, error } = await db.from('businesses').select('id, owner_id').in('id', businessIds);
  if (error) throw new Error(`Could not read the shop owners: ${error.message}`);
  const ownerIds = [...new Set(((shops ?? []) as Shop[]).map(s => s.owner_id).filter((v): v is string => !!v))];
  const emails = new Map<string, string>();
  if (ownerIds.length === 0) return emails;
  const { data: profiles, error: profileError } = await db.from('profiles').select('id, email').in('id', ownerIds);
  if (profileError) throw new Error(`Could not read the owners' emails: ${profileError.message}`);
  const byOwner = new Map(((profiles ?? []) as Array<{ id: string; email: string | null }>).map(p => [p.id, p.email]));
  for (const s of (shops ?? []) as Shop[]) {
    const e = s.owner_id ? byOwner.get(s.owner_id) : null;
    if (e) emails.set(s.id, e);
  }
  return emails;
}
