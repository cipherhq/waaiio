import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { reportFailure } from '@/lib/observability/report-failure';

/**
 * The repeat-guard record for the two reminder crons (#1573).
 *
 * One module owns both halves on purpose. The defect this fixes was drift: the
 * payout job wrote type 'payout_nudge' and read type 'payout_nudge' back, and
 * neither is a notification_type value (001_initial_schema.sql:23), so every
 * insert was refused, the unchecked error was discarded, and the read that was
 * meant to stop a second reminder never found anything. A shop with money
 * waiting could be reminded on every daily run instead of weekly.
 *
 * The kind now lives in metadata, where no enum constrains it, and the write
 * and the read spell it exactly once each, here.
 *
 * type/channel are pinned to 'system'/'email' and typed to those single values
 * rather than to the enums. 'email' is load-bearing: type='system' with
 * channel='whatsapp' is the de-facto marker for per-recipient broadcast rows
 * (app/dashboard/broadcasts/page.tsx:171-178), and a reminder written on that
 * pair would show up in the merchant's Broadcast history as a WhatsApp
 * broadcast they sent.
 *
 * Never throws: a missing record must not take down a cron run.
 */

export type ReminderKind = 'payout_nudge' | 'subscription_reminder';

/** The two cron jobs that own reminder records; used for the failure report. */
export type ReminderJob = 'payout-nudge' | 'subscription-expiry';

export interface RecordReminderOptions {
  businessId: string;
  kind: ReminderKind;
  /** Rendered on the merchant Notifications page as the row's title. */
  subject: string;
  body: string;
  recipientEmail?: string | null;
  /** Merged under the pinned `kind`; `kind` always wins. */
  metadata?: Record<string, unknown>;
  job: ReminderJob;
  /**
   * Only for a record written *after* its send has already succeeded. The
   * payout job stores before sending (S4), so it leaves this unset and takes
   * the table's 'queued' default — the only truthful value at that point.
   */
  delivered?: boolean;
}

/**
 * Stores one reminder record. Returns the insert error instead of throwing, so
 * the caller decides what a storage failure means for that shop.
 */
export async function recordReminder(
  supabase: SupabaseClient,
  opts: RecordReminderOptions,
): Promise<{ error: PostgrestError | Error | null }> {
  const report = (err: unknown) => {
    logger
      .withContext({
        op: 'reminder_record.insert',
        job: opts.job,
        business_id: opts.businessId,
        kind: opts.kind,
        ...safeLogErrorContext(err),
      })
      .error('[REMINDER-RECORD] Could not store the reminder record');
    reportFailure(err, {
      area: 'cron',
      op: 'reminder_record.insert',
      job: opts.job,
      businessId: opts.businessId,
    });
  };

  try {
    const { error } = await supabase.from('notifications').insert({
      business_id: opts.businessId,
      type: 'system' as const,
      channel: 'email' as const,
      subject: opts.subject,
      body: opts.body,
      recipient_email: opts.recipientEmail ?? null,
      metadata: { ...(opts.metadata ?? {}), kind: opts.kind },
      ...(opts.delivered
        ? { status: 'delivered' as const, delivered_at: new Date().toISOString() }
        : {}),
    });
    if (error) {
      report(error);
      return { error };
    }
    return { error: null };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    report(error);
    return { error };
  }
}

/**
 * The newest reminder record of this kind per business since `since`.
 *
 * Found by `.contains('metadata', { kind })` — the jsonb containment operator,
 * the same spelling the write uses, so the two cannot drift apart again. A read
 * on `metadata->>kind` is deliberately not used: it behaves differently when the
 * key is absent and it would reintroduce two spellings of one marker.
 *
 * Returns an empty map on a read error, which leaves the caller in the
 * pre-existing "no record found" state rather than silently skipping shops.
 */
export async function remindersSince(
  supabase: SupabaseClient,
  opts: { kind: ReminderKind; since: Date; businessIds?: string[] },
): Promise<Map<string, Date>> {
  const latest = new Map<string, Date>();
  try {
    let query = supabase
      .from('notifications')
      .select('business_id, created_at')
      .contains('metadata', { kind: opts.kind })
      .gte('created_at', opts.since.toISOString());
    if (opts.businessIds) query = query.in('business_id', opts.businessIds);

    const { data, error } = await query;
    if (error) {
      logger
        .withContext({ op: 'reminder_record.read', kind: opts.kind, ...safeLogErrorContext(error) })
        .error('[REMINDER-RECORD] Could not read reminder records');
      return latest;
    }
    for (const row of (data ?? []) as Array<{ business_id: string; created_at: string }>) {
      const at = new Date(row.created_at);
      const seen = latest.get(row.business_id);
      if (!seen || at > seen) latest.set(row.business_id, at);
    }
  } catch (err) {
    logger
      .withContext({ op: 'reminder_record.read', kind: opts.kind, ...safeLogErrorContext(err) })
      .error('[REMINDER-RECORD] Could not read reminder records');
  }
  return latest;
}
